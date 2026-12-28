import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  getBridgePort,
  getDataDir,
  getMcpEntryPath,
  getOAuthConfigStatus,
  loadEnvFiles,
  updateEnvValues,
} from './core/config.js';
import {
  cancelBrowserLogin,
  detectChromiumBrowser,
  finishBrowserLogin,
  getBrowserLoginStatus,
  startBrowserLogin,
  verifyBrowserAccount,
} from './core/browser.js';
import {
  cancelOAuthFlow,
  completeOAuthWithCallbackUrl,
  getOAuthFlowStatus,
  refreshAccountToken,
  startOAuthFlow,
  testAccountConnection,
} from './core/oauth.js';
import {
  clearEvents,
  getAccountById,
  getEventsFilePath,
  getSettings,
  listPublicAccounts,
  logEvent,
  patchAccount,
  readRecentEvents,
  removeAccount,
  updateSettings,
} from './core/store.js';
import { getRecordingStatus } from './core/recorder.js';
import {
  checkForUpdates,
  getCurrentAppVersion,
  getUpdateDownloadState,
  startUpdateInstall,
} from './core/updater.js';
import { checkAllDependencies, installMissingDependencies } from './core/deps.js';
import { resolvePython, runCommand } from './core/media-bin.js';
import { checkVideoTools, type VideoToolsStatus } from './core/video.js';
import type { ActivityEvent, AppSettings, Platform } from './core/types.js';

loadEnvFiles();

let cachedTools: { data: VideoToolsStatus; voiceEngineReady: boolean; at: number } | null = null;
async function getCachedStudioChecks(force = false): Promise<{ videoTools: VideoToolsStatus; voiceEngineReady: boolean }> {
  if (!force && cachedTools && Date.now() - cachedTools.at < 30_000) {
    return { videoTools: cachedTools.data, voiceEngineReady: cachedTools.voiceEngineReady };
  }
  const videoTools = await checkVideoTools();
  let voiceEngineReady = false;
  try {
    const py = await resolvePython();
    if (py) {
      const r = await runCommand(py, ['-c', 'import edge_tts; print("ok")'], 5000);
      voiceEngineReady = r.code === 0 && r.stdout.includes('ok');
    }
  } catch {
    voiceEngineReady = false;
  }
  cachedTools = { data: videoTools, voiceEngineReady, at: Date.now() };
  return { videoTools, voiceEngineReady };
}

const PORT = Number(process.env.YOUANDTIK_BRIDGE_PORT || getBridgePort());
const TOKEN = (process.env.YOUANDTIK_BRIDGE_TOKEN || '').trim();
const startedAt = Date.now();

function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('Request payload too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({} as T);
      try {
        resolve(JSON.parse(raw) as T);
      } catch {
        reject(new Error('Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function setCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
  const origin = req.headers.origin;
  if (
    !origin ||
    origin.startsWith('http://127.0.0.1') ||
    origin.startsWith('http://localhost') ||
    origin === 'http://tauri.localhost' ||
    origin === 'https://tauri.localhost' ||
    origin === 'tauri://localhost'
  ) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-YouAndTik-Token');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  }
}

function isAuthorized(req: http.IncomingMessage, url: URL): boolean {
  if (!TOKEN) return true;
  const auth = req.headers.authorization;
  if (auth && auth === `Bearer ${TOKEN}`) return true;
  if (req.headers['x-youandtik-token'] === TOKEN) return true;
  if (url.pathname === '/api/events/stream' && url.searchParams.get('token') === TOKEN) return true;
  return false;
}

// Live SSE broadcaster watching events.jsonl so events from external MCP agents stream instantly.
const sseClients = new Set<http.ServerResponse>();
let lastEventsOffset = 0;

function initializeEventsTail() {
  const filePath = getEventsFilePath();
  if (fs.existsSync(filePath)) {
    lastEventsOffset = fs.statSync(filePath).size;
  } else {
    fs.writeFileSync(filePath, '', 'utf8');
    lastEventsOffset = 0;
  }
}

function broadcastEvent(event: ActivityEvent) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(data);
    } catch {
      sseClients.delete(client);
    }
  }
}

function pollEventsFile() {
  const filePath = getEventsFilePath();
  if (!fs.existsSync(filePath)) {
    lastEventsOffset = 0;
    return;
  }
  const stat = fs.statSync(filePath);
  if (stat.size < lastEventsOffset) {
    lastEventsOffset = 0;
  }
  if (stat.size === lastEventsOffset) return;

  const length = stat.size - lastEventsOffset;
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    fs.readSync(fd, buf, 0, length, lastEventsOffset);
    lastEventsOffset = stat.size;
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const evt = JSON.parse(line) as ActivityEvent;
        broadcastEvent(evt);
      } catch {
        // ignore partial line
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

initializeEventsTail();
const watcherInterval = setInterval(pollEventsFile, 500);
try {
  fs.watch(getEventsFilePath(), () => pollEventsFile());
} catch {
  // polling interval covers platforms where watch fails
}

function buildAgentConfigs() {
  const mcpEntry = getMcpEntryPath();
  const nodeBin = process.execPath;
  const serverEntry = {
    command: nodeBin,
    args: [mcpEntry],
  };

  const jsonSnippet = JSON.stringify({ mcpServers: { youandtik: serverEntry } }, null, 2);
  const claudeCodeCommand = `claude mcp add --scope user youandtik -- "${nodeBin}" "${mcpEntry}"`;

  return {
    nodeExecutable: nodeBin,
    mcpEntryPath: mcpEntry,
    antigravity: {
      name: 'Antigravity',
      configPath: '~/.gemini/antigravity/mcp_config.json',
      json: jsonSnippet,
    },
    claudeDesktop: {
      name: 'Claude Desktop',
      configPath:
        process.platform === 'win32'
          ? '%APPDATA%\\Claude\\claude_desktop_config.json'
          : '~/Library/Application Support/Claude/claude_desktop_config.json',
      json: jsonSnippet,
    },
    claudeCode: {
      name: 'Claude Code',
      command: claudeCodeCommand,
      json: jsonSnippet,
    },
  };
}

const server = http.createServer(async (req, res) => {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);
  const pathname = url.pathname;

  if (pathname === '/api/health' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, uptimeMs: Date.now() - startedAt, pid: process.pid });
    return;
  }

  if (!isAuthorized(req, url)) {
    sendJson(res, 401, { error: 'Unauthorized bridge request.' });
    return;
  }

  try {
    if (pathname === '/api/status' && req.method === 'GET') {
      const force = url.searchParams.get('refresh') === '1';
      const { videoTools, voiceEngineReady } = await getCachedStudioChecks(force);
      sendJson(res, 200, {
        bridgeOnline: true,
        appVersion: getCurrentAppVersion(),
        uptimeMs: Date.now() - startedAt,
        pid: process.pid,
        port: PORT,
        dataDir: getDataDir(),
        mcpEntryPath: getMcpEntryPath(),
        detectedBrowser: detectChromiumBrowser(),
        voiceEngineReady,
        activeRecordings: getRecordingStatus(),
        oauthConfig: getOAuthConfigStatus(),
        settings: getSettings(),
        videoTools,
        accounts: listPublicAccounts(),
        agentConfigs: buildAgentConfigs(),
      });
      return;
    }

    if (pathname === '/api/accounts' && req.method === 'GET') {
      const platform = url.searchParams.get('platform') as Platform | null;
      sendJson(res, 200, { accounts: listPublicAccounts(platform || undefined) });
      return;
    }

    const accountMatch = pathname.match(/^\/api\/accounts\/([^/]+)$/);
    if (accountMatch && req.method === 'PATCH') {
      const id = decodeURIComponent(accountMatch[1]);
      const body = await readJsonBody<{ aiPostingEnabled?: boolean; isDefault?: boolean }>(req);
      const updated = await patchAccount(id, body);
      logEvent(
        'info',
        'bridge',
        'account_updated',
        `Updated "${updated.displayName}" (${Object.keys(body).join(', ')}).`,
        { accountId: id, ...body }
      );
      sendJson(res, 200, { account: updated });
      return;
    }

    if (accountMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(accountMatch[1]);
      const existing = listPublicAccounts().find((a) => a.id === id);
      const removed = await removeAccount(id);
      if (!removed) {
        sendJson(res, 404, { error: 'Account not found.' });
        return;
      }
      logEvent('info', 'bridge', 'account_disconnected', `Disconnected ${existing?.displayName || id}.`, {
        accountId: id,
      });
      sendJson(res, 200, { ok: true });
      return;
    }

    const testMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/test$/);
    if (testMatch && req.method === 'POST') {
      const id = decodeURIComponent(testMatch[1]);
      const raw = getAccountById(id);
      const account =
        raw && (raw.authType ?? 'oauth') === 'browser_session'
          ? await verifyBrowserAccount(id)
          : await testAccountConnection(id);
      sendJson(res, 200, { account });
      return;
    }

    if (pathname === '/api/browser/login/start' && req.method === 'POST') {
      const body = await readJsonBody<{ platform: Platform; accountId?: string }>(req);
      if (body.platform !== 'youtube' && body.platform !== 'tiktok') {
        sendJson(res, 400, { error: 'Platform must be "youtube" or "tiktok".' });
        return;
      }
      const started = await startBrowserLogin(body.platform, body.accountId);
      sendJson(res, 200, started);
      return;
    }

    const bLoginMatch = pathname.match(/^\/api\/browser\/login\/([^/]+)$/);
    if (bLoginMatch && req.method === 'GET') {
      const status = getBrowserLoginStatus(decodeURIComponent(bLoginMatch[1]));
      if (!status) {
        sendJson(res, 404, { error: 'Browser sign-in session not found.' });
        return;
      }
      sendJson(res, 200, status);
      return;
    }

    if (bLoginMatch && req.method === 'DELETE') {
      const ok = await cancelBrowserLogin(decodeURIComponent(bLoginMatch[1]));
      sendJson(res, 200, { ok });
      return;
    }

    const bFinishMatch = pathname.match(/^\/api\/browser\/login\/([^/]+)\/finish$/);
    if (bFinishMatch && req.method === 'POST') {
      const account = await finishBrowserLogin(decodeURIComponent(bFinishMatch[1]));
      sendJson(res, 200, { account });
      return;
    }

    const refreshMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/refresh$/);
    if (refreshMatch && req.method === 'POST') {
      const id = decodeURIComponent(refreshMatch[1]);
      const account = await refreshAccountToken(id);
      sendJson(res, 200, { account });
      return;
    }

    if (pathname === '/api/oauth/config' && req.method === 'GET') {
      sendJson(res, 200, getOAuthConfigStatus());
      return;
    }

    if (pathname === '/api/oauth/config' && req.method === 'PUT') {
      const body = await readJsonBody<{
        youtubeClientId?: string;
        youtubeClientSecret?: string;
        youtubeRedirectUri?: string;
        tiktokClientKey?: string;
        tiktokClientSecret?: string;
        tiktokRedirectUri?: string;
      }>(req);

      const updates: Record<string, string | undefined> = {};
      if (body.youtubeClientId !== undefined) updates.YOUTUBE_CLIENT_ID = body.youtubeClientId;
      if (body.youtubeClientSecret !== undefined && body.youtubeClientSecret !== '') {
        updates.YOUTUBE_CLIENT_SECRET = body.youtubeClientSecret;
      }
      if (body.youtubeRedirectUri !== undefined) updates.YOUTUBE_REDIRECT_URI = body.youtubeRedirectUri;
      if (body.tiktokClientKey !== undefined) updates.TIKTOK_CLIENT_KEY = body.tiktokClientKey;
      if (body.tiktokClientSecret !== undefined && body.tiktokClientSecret !== '') {
        updates.TIKTOK_CLIENT_SECRET = body.tiktokClientSecret;
      }
      if (body.tiktokRedirectUri !== undefined) updates.TIKTOK_REDIRECT_URI = body.tiktokRedirectUri;

      const status = updateEnvValues(updates);
      logEvent('success', 'oauth', 'config_saved', `Saved OAuth app credentials to ${status.envFilePath}.`);
      sendJson(res, 200, status);
      return;
    }

    if (pathname === '/api/oauth/start' && req.method === 'POST') {
      const body = await readJsonBody<{ platform: Platform; tiktokDirectPost?: boolean }>(req);
      if (body.platform !== 'youtube' && body.platform !== 'tiktok') {
        sendJson(res, 400, { error: 'Platform must be "youtube" or "tiktok".' });
        return;
      }
      const flow = await startOAuthFlow(body.platform, { tiktokDirectPost: body.tiktokDirectPost });
      sendJson(res, 200, flow);
      return;
    }

    const flowMatch = pathname.match(/^\/api\/oauth\/flow\/([^/]+)$/);
    if (flowMatch && req.method === 'GET') {
      const status = getOAuthFlowStatus(decodeURIComponent(flowMatch[1]));
      if (!status) {
        sendJson(res, 404, { error: 'OAuth flow not found.' });
        return;
      }
      sendJson(res, 200, status);
      return;
    }

    if (flowMatch && req.method === 'DELETE') {
      const ok = cancelOAuthFlow(decodeURIComponent(flowMatch[1]));
      sendJson(res, 200, { ok });
      return;
    }

    const completeMatch = pathname.match(/^\/api\/oauth\/flow\/([^/]+)\/complete$/);
    if (completeMatch && req.method === 'POST') {
      const body = await readJsonBody<{ callbackUrl: string }>(req);
      const account = await completeOAuthWithCallbackUrl(decodeURIComponent(completeMatch[1]), body.callbackUrl);
      sendJson(res, 200, { account });
      return;
    }

    if (pathname === '/api/settings' && req.method === 'PATCH') {
      const body = await readJsonBody<Partial<AppSettings>>(req);
      const next = await updateSettings(body);
      logEvent('info', 'bridge', 'settings_updated', 'Updated posting defaults and safety settings.');
      sendJson(res, 200, { settings: next });
      return;
    }

    if (pathname === '/api/events' && req.method === 'GET') {
      const limit = Number(url.searchParams.get('limit') || '150');
      sendJson(res, 200, { events: readRecentEvents(limit) });
      return;
    }

    if (pathname === '/api/events' && req.method === 'DELETE') {
      clearEvents();
      lastEventsOffset = 0;
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/api/events/stream' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (pathname === '/api/update/check' && req.method === 'GET') {
      const force = url.searchParams.get('force') === '1';
      const result = await checkForUpdates({ force });
      sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/update/status' && req.method === 'GET') {
      sendJson(res, 200, getUpdateDownloadState());
      return;
    }

    if (pathname === '/api/update/install' && req.method === 'POST') {
      const state = await startUpdateInstall();
      sendJson(res, 200, state);
      return;
    }

    if (pathname === '/api/deps/status' && req.method === 'GET') {
      sendJson(res, 200, await checkAllDependencies());
      return;
    }

    if (pathname === '/api/deps/install' && req.method === 'POST') {
      sendJson(res, 200, await installMissingDependencies());
      return;
    }

    if (pathname === '/api/mcp/selftest' && req.method === 'POST') {
      const { spawn } = await import('node:child_process');
      const entry = getMcpEntryPath();
      const result = await new Promise<{ ok: boolean; serverInfo?: unknown; tools: string[]; error?: string }>((resolve) => {
        const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        let buf = '';
        let stderr = '';
        let settled = false;
        const finish = (out: { ok: boolean; serverInfo?: unknown; tools: string[]; error?: string }) => {
          if (settled) return;
          settled = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          resolve(out);
        };
        const timer = setTimeout(() => finish({ ok: false, tools: [], error: `Timed out waiting for MCP handshake. ${stderr}` }), 8000);

        let serverInfo: unknown;
        child.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const msg = JSON.parse(line);
              if (msg.id === 1 && msg.result) {
                serverInfo = msg.result.serverInfo;
                child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
                child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
              } else if (msg.id === 2 && msg.result) {
                clearTimeout(timer);
                const tools = Array.isArray(msg.result.tools)
                  ? msg.result.tools.map((t: { name: string }) => t.name)
                  : [];
                finish({ ok: true, serverInfo, tools });
              }
            } catch {
              // ignore non-json
            }
          }
        });
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf8');
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          finish({ ok: false, tools: [], error: err.message });
        });
        child.stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2024-11-05',
              capabilities: {},
              clientInfo: { name: 'youandtik-selftest', version: '1.0.0' },
            },
          }) + '\n'
        );
      });

      logEvent(
        result.ok ? 'success' : 'error',
        'mcp',
        'selftest',
        result.ok
          ? `MCP stdio self-test passed — ${result.tools.length} tool(s) registered.`
          : `MCP stdio self-test failed: ${result.error}`,
        result.ok ? { tools: result.tools } : undefined
      );
      sendJson(res, result.ok ? 200 : 500, result);
      return;
    }

    sendJson(res, 404, { error: `Unknown route: ${req.method} ${pathname}` });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent('error', 'bridge', 'request_error', msg, { method: req.method, path: pathname });
    sendJson(res, 500, { error: msg });
  }
});

server.on('error', (err: NodeJS.ErrnoException) => {
  process.stderr.write(`[youandtik-bridge] Server error: ${err.message}\n`);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  const ready = {
    bridgeReady: true,
    port: PORT,
    pid: process.pid,
    tokenSet: Boolean(TOKEN),
    instanceId: crypto.randomUUID().slice(0, 8),
  };
  process.stdout.write(`${JSON.stringify(ready)}\n`);
  logEvent('info', 'bridge', 'bridge_started', `YouAndTik local bridge listening on http://127.0.0.1:${PORT}`);
});

function shutdown() {
  clearInterval(watcherInterval);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
