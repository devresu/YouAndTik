import crypto from 'node:crypto';
import http from 'node:http';
import { getOAuthConfig } from './config.js';
import {
  decryptTokens,
  getAccountById,
  logEvent,
  patchAccount,
  updateAccountTokens,
  upsertAccount,
} from './store.js';
import type { Platform, PublicAccount, StoredTokenSet } from './types.js';

export const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
];

export function getTikTokScopes(includeDirectPost: boolean): string[] {
  return includeDirectPost
    ? ['user.info.basic', 'video.upload', 'video.publish']
    : ['user.info.basic', 'video.upload'];
}

export interface PendingOAuthFlow {
  flowId: string;
  platform: Platform;
  authUrl: string;
  redirectUri: string;
  state: string;
  codeVerifier: string;
  scopes: string[];
  status: 'pending' | 'exchanging' | 'succeeded' | 'failed' | 'cancelled';
  error?: string;
  account?: PublicAccount;
  createdAt: number;
  server?: http.Server;
  timeout?: NodeJS.Timeout;
}

const pendingFlows = new Map<string, PendingOAuthFlow>();

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function generatePkce(): { verifier: string; challenge: string } {
  const verifier = base64Url(crypto.randomBytes(48));
  const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function renderCallbackHtml(title: string, subtitle: string, ok: boolean): string {
  const accent = ok ? '#ffffff' : '#a1a1aa';
  const badge = ok ? 'CONNECTED' : 'ERROR';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>YouAndTik — ${title}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #09090b; color: #fafafa;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    padding: 24px;
  }
  .card {
    width: 100%; max-width: 440px; padding: 36px;
    background: #111113; border: 1px solid #27272a; border-radius: 16px;
  }
  .badge {
    display: inline-block; font-size: 11px; letter-spacing: 0.14em; font-weight: 600;
    color: #09090b; background: ${accent}; padding: 4px 10px; border-radius: 999px;
    margin-bottom: 18px;
  }
  h1 { font-size: 22px; font-weight: 600; letter-spacing: -0.02em; margin-bottom: 10px; }
  p { font-size: 14px; line-height: 1.55; color: #a1a1aa; }
  .hint { margin-top: 22px; padding-top: 18px; border-top: 1px solid #27272a; font-size: 12px; color: #71717a; }
</style>
</head>
<body>
  <div class="card">
    <span class="badge">${badge}</span>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(subtitle)}</p>
    <div class="hint">You can close this browser tab and return to YouAndTik.</div>
  </div>
</body>
</html>`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function cleanupFlowServer(flow: PendingOAuthFlow): void {
  if (flow.timeout) {
    clearTimeout(flow.timeout);
    flow.timeout = undefined;
  }
  if (flow.server) {
    try {
      flow.server.close();
    } catch {
      // ignore
    }
    flow.server = undefined;
  }
}

export function getOAuthFlowStatus(flowId: string) {
  const flow = pendingFlows.get(flowId);
  if (!flow) return undefined;
  return {
    flowId: flow.flowId,
    platform: flow.platform,
    status: flow.status,
    error: flow.error,
    account: flow.account,
    authUrl: flow.authUrl,
    redirectUri: flow.redirectUri,
  };
}

export function cancelOAuthFlow(flowId: string): boolean {
  const flow = pendingFlows.get(flowId);
  if (!flow) return false;
  flow.status = 'cancelled';
  cleanupFlowServer(flow);
  logEvent('info', 'oauth', 'oauth_cancelled', `Cancelled ${flow.platform} sign-in flow.`, {
    flowId,
    platform: flow.platform,
  });
  return true;
}

export async function startOAuthFlow(
  platform: Platform,
  options?: { tiktokDirectPost?: boolean }
): Promise<{ flowId: string; authUrl: string; redirectUri: string; scopes: string[] }> {
  const cfg = getOAuthConfig();
  const redirectUri = platform === 'youtube' ? cfg.youtubeRedirectUri : cfg.tiktokRedirectUri;

  if (platform === 'youtube' && !cfg.youtubeClientId) {
    throw new Error(
      'YouTube OAuth Client ID is not configured. Open OAuth App Credentials in Management (or set YOUTUBE_CLIENT_ID in .env) first.'
    );
  }
  if (platform === 'tiktok' && !cfg.tiktokClientKey) {
    throw new Error(
      'TikTok Client Key is not configured. Open OAuth App Credentials in Management (or set TIKTOK_CLIENT_KEY in .env) first.'
    );
  }

  let parsedRedirect: URL;
  try {
    parsedRedirect = new URL(redirectUri);
  } catch {
    throw new Error(`Invalid redirect URI configured for ${platform}: "${redirectUri}"`);
  }

  if (parsedRedirect.hostname !== '127.0.0.1' && parsedRedirect.hostname !== 'localhost') {
    throw new Error(
      `Desktop loopback redirect URI must use 127.0.0.1 or localhost (got "${parsedRedirect.hostname}").`
    );
  }

  const port = Number(parsedRedirect.port || (parsedRedirect.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Redirect URI must specify a valid port (got "${redirectUri}").`);
  }

  // Cancel any older pending flow on the same platform so ports don't collide.
  for (const existing of pendingFlows.values()) {
    if (existing.platform === platform && (existing.status === 'pending' || existing.status === 'exchanging')) {
      existing.status = 'cancelled';
      cleanupFlowServer(existing);
    }
  }

  const flowId = crypto.randomUUID();
  const state = base64Url(crypto.randomBytes(24));
  const { verifier, challenge } = generatePkce();
  const scopes =
    platform === 'youtube'
      ? [...YOUTUBE_SCOPES]
      : getTikTokScopes(options?.tiktokDirectPost ?? true);

  let authUrl: string;
  if (platform === 'youtube') {
    const params = new URLSearchParams({
      client_id: cfg.youtubeClientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: scopes.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      include_granted_scopes: 'true',
    });
    authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  } else {
    const params = new URLSearchParams({
      client_key: cfg.tiktokClientKey,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: scopes.join(','),
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    authUrl = `https://www.tiktok.com/v2/auth/authorize/?${params.toString()}`;
  }

  const flow: PendingOAuthFlow = {
    flowId,
    platform,
    authUrl,
    redirectUri,
    state,
    codeVerifier: verifier,
    scopes,
    status: 'pending',
    createdAt: Date.now(),
  };

  await new Promise<void>((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url ?? '/', `http://${parsedRedirect.host}`);
        const normalizePath = (p: string) => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p);
        if (normalizePath(reqUrl.pathname) !== normalizePath(parsedRedirect.pathname)) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not found');
          return;
        }

        const errorParam = reqUrl.searchParams.get('error');
        const errorDesc = reqUrl.searchParams.get('error_description') || reqUrl.searchParams.get('error_message');
        if (errorParam) {
          flow.status = 'failed';
          flow.error = `${errorParam}${errorDesc ? `: ${errorDesc}` : ''}`;
          logEvent('error', 'oauth', 'oauth_error', `${platform} authorization failed: ${flow.error}`, {
            platform,
            flowId,
          });
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderCallbackHtml('Authorization failed', flow.error, false));
          cleanupFlowServer(flow);
          return;
        }

        const code = reqUrl.searchParams.get('code');
        const returnedState = reqUrl.searchParams.get('state');
        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderCallbackHtml('Missing code', 'No authorization code was returned by the provider.', false));
          return;
        }

        if (returnedState !== flow.state) {
          flow.status = 'failed';
          flow.error = 'OAuth state mismatch (possible CSRF or stale browser tab).';
          logEvent('error', 'oauth', 'oauth_state_mismatch', flow.error, { platform, flowId });
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderCallbackHtml('Security check failed', flow.error, false));
          cleanupFlowServer(flow);
          return;
        }

        flow.status = 'exchanging';
        const account = await exchangeCodeAndSaveAccount(flow, code);
        flow.status = 'succeeded';
        flow.account = account;

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderCallbackHtml(
            `${platform === 'youtube' ? 'YouTube' : 'TikTok'} connected`,
            `Linked "${account.displayName}". YouAndTik and your connected AI agents can now see this account.`,
            true
          )
        );
        cleanupFlowServer(flow);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        flow.status = 'failed';
        flow.error = msg;
        logEvent('error', 'oauth', 'oauth_exchange_failed', msg, { platform, flowId });
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderCallbackHtml('Connection failed', msg, false));
        cleanupFlowServer(flow);
      }
    });

    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        reject(
          new Error(
            `Port ${port} is already in use for the ${platform} OAuth callback. Close whatever is using port ${port} or change the redirect URI.`
          )
        );
      } else {
        reject(new Error(`Failed to start local OAuth callback server: ${err.message}`));
      }
    });

    server.listen(port, '127.0.0.1', () => {
      flow.server = server;
      resolve();
    });
  });

  flow.timeout = setTimeout(() => {
    if (flow.status === 'pending') {
      flow.status = 'failed';
      flow.error = 'OAuth sign-in timed out after 5 minutes.';
      cleanupFlowServer(flow);
      logEvent('warn', 'oauth', 'oauth_timeout', flow.error, { platform, flowId });
    }
  }, 5 * 60 * 1000);

  pendingFlows.set(flowId, flow);

  logEvent('info', 'oauth', 'oauth_started', `Started ${platform} OAuth sign-in flow.`, {
    platform,
    flowId,
    redirectUri,
    scopes,
  });

  return { flowId, authUrl, redirectUri, scopes };
}

export async function completeOAuthWithCallbackUrl(
  flowId: string,
  callbackUrl: string
): Promise<PublicAccount> {
  const flow = pendingFlows.get(flowId);
  if (!flow) throw new Error('OAuth flow not found or expired. Start a new connection first.');
  if (flow.status === 'succeeded' && flow.account) return flow.account;

  let parsed: URL;
  try {
    parsed = new URL(callbackUrl.trim());
  } catch {
    throw new Error('Paste the full redirect URL (starting with http://127.0.0.1:...).');
  }

  const errorParam = parsed.searchParams.get('error');
  if (errorParam) {
    const desc = parsed.searchParams.get('error_description') || '';
    throw new Error(`Provider returned error: ${errorParam}${desc ? ` — ${desc}` : ''}`);
  }
  const code = parsed.searchParams.get('code');
  const state = parsed.searchParams.get('state');
  if (!code) throw new Error('No authorization code found in callback URL.');
  if (state !== flow.state) throw new Error('State parameter does not match the active OAuth session.');

  flow.status = 'exchanging';
  cleanupFlowServer(flow);
  try {
    const account = await exchangeCodeAndSaveAccount(flow, code);
    flow.status = 'succeeded';
    flow.account = account;
    return account;
  } catch (err: unknown) {
    flow.status = 'failed';
    flow.error = err instanceof Error ? err.message : String(err);
    throw err;
  }
}

async function exchangeCodeAndSaveAccount(
  flow: PendingOAuthFlow,
  code: string
): Promise<PublicAccount> {
  const cfg = getOAuthConfig();

  if (flow.platform === 'youtube') {
    const body = new URLSearchParams({
      client_id: cfg.youtubeClientId,
      code,
      code_verifier: flow.codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: flow.redirectUri,
    });
    if (cfg.youtubeClientSecret) {
      body.set('client_secret', cfg.youtubeClientSecret);
    }

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      token_type?: string;
      error?: string;
      error_description?: string;
    };
    if (!tokenRes.ok || !tokenJson.access_token) {
      throw new Error(
        `Google token exchange failed (${tokenRes.status}): ${tokenJson.error_description || tokenJson.error || 'Unknown error'}`
      );
    }

    const tokens: StoredTokenSet = {
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token,
      expiresAt: Date.now() + (tokenJson.expires_in ?? 3600) * 1000,
      scope: tokenJson.scope || flow.scopes.join(' '),
      tokenType: tokenJson.token_type || 'Bearer',
    };

    const channel = await fetchYouTubeChannelInfo(tokens.accessToken);
    const saved = await upsertAccount({
      platform: 'youtube',
      platformAccountId: channel.id,
      displayName: channel.title,
      handle: channel.customUrl,
      avatarUrl: channel.avatarUrl,
      profileUrl: channel.customUrl
        ? `https://www.youtube.com/${channel.customUrl}`
        : `https://www.youtube.com/channel/${channel.id}`,
      stats: {
        followersOrSubscribers: channel.subscriberCount,
        videoCount: channel.videoCount,
        viewCount: channel.viewCount,
      },
      scopes: tokens.scope.split(/[\s,]+/).filter(Boolean),
      tokens,
    });

    logEvent('success', 'oauth', 'youtube_connected', `Connected YouTube channel "${saved.displayName}".`, {
      accountId: saved.id,
      channelId: channel.id,
    });
    return saved;
  }

  // TikTok OAuth v2 token exchange
  const body = new URLSearchParams({
    client_key: cfg.tiktokClientKey,
    code,
    grant_type: 'authorization_code',
    redirect_uri: flow.redirectUri,
    code_verifier: flow.codeVerifier,
  });
  if (cfg.tiktokClientSecret) {
    body.set('client_secret', cfg.tiktokClientSecret);
  }

  const tokenRes = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const tokenJson = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    refresh_expires_in?: number;
    open_id?: string;
    scope?: string;
    token_type?: string;
    error?: string;
    error_description?: string;
  };
  if (!tokenRes.ok || !tokenJson.access_token || !tokenJson.open_id) {
    throw new Error(
      `TikTok token exchange failed (${tokenRes.status}): ${tokenJson.error_description || tokenJson.error || 'Unknown error'}`
    );
  }

  const tokens: StoredTokenSet = {
    accessToken: tokenJson.access_token,
    refreshToken: tokenJson.refresh_token,
    expiresAt: Date.now() + (tokenJson.expires_in ?? 86400) * 1000,
    scope: tokenJson.scope || flow.scopes.join(','),
    tokenType: tokenJson.token_type || 'Bearer',
  };

  const profile = await fetchTikTokUserProfile(tokens.accessToken, tokenJson.open_id);
  const saved = await upsertAccount({
    platform: 'tiktok',
    platformAccountId: profile.openId,
    displayName: profile.displayName,
    handle: profile.username ? `@${profile.username.replace(/^@/, '')}` : undefined,
    avatarUrl: profile.avatarUrl,
    profileUrl: profile.username
      ? `https://www.tiktok.com/@${profile.username.replace(/^@/, '')}`
      : undefined,
    scopes: tokens.scope.split(/[\s,]+/).filter(Boolean),
    tokens,
  });

  logEvent('success', 'oauth', 'tiktok_connected', `Connected TikTok account "${saved.displayName}".`, {
    accountId: saved.id,
    openId: profile.openId,
  });
  return saved;
}

export async function fetchYouTubeChannelInfo(accessToken: string): Promise<{
  id: string;
  title: string;
  customUrl?: string;
  avatarUrl?: string;
  subscriberCount?: number;
  videoCount?: number;
  viewCount?: number;
}> {
  const res = await fetch(
    'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true',
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const json = (await res.json()) as {
    items?: Array<{
      id: string;
      snippet?: {
        title?: string;
        customUrl?: string;
        thumbnails?: {
          medium?: { url?: string };
          default?: { url?: string };
        };
      };
      statistics?: {
        subscriberCount?: string;
        videoCount?: string;
        viewCount?: string;
      };
    }>;
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(`YouTube channel lookup failed (${res.status}): ${json.error?.message || 'Unknown error'}`);
  }
  const ch = json.items?.[0];
  if (!ch) {
    throw new Error(
      'This Google account does not have a YouTube channel yet. Create a channel on YouTube first, then reconnect.'
    );
  }
  return {
    id: ch.id,
    title: ch.snippet?.title || 'YouTube Channel',
    customUrl: ch.snippet?.customUrl,
    avatarUrl: ch.snippet?.thumbnails?.medium?.url || ch.snippet?.thumbnails?.default?.url,
    subscriberCount: ch.statistics?.subscriberCount ? Number(ch.statistics.subscriberCount) : undefined,
    videoCount: ch.statistics?.videoCount ? Number(ch.statistics.videoCount) : undefined,
    viewCount: ch.statistics?.viewCount ? Number(ch.statistics.viewCount) : undefined,
  };
}

export async function fetchTikTokUserProfile(
  accessToken: string,
  fallbackOpenId?: string
): Promise<{
  openId: string;
  displayName: string;
  username?: string;
  avatarUrl?: string;
}> {
  const res = await fetch(
    'https://open.tiktokapis.com/v2/user/info/?fields=open_id,union_id,avatar_url,display_name',
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const json = (await res.json()) as {
    data?: {
      user?: {
        open_id?: string;
        display_name?: string;
        avatar_url?: string;
        username?: string;
      };
    };
    error?: { code?: string; message?: string };
  };
  if (!res.ok || (json.error?.code && json.error.code !== 'ok')) {
    throw new Error(
      `TikTok user info lookup failed (${res.status}): ${json.error?.message || json.error?.code || 'Unknown error'}`
    );
  }
  const user = json.data?.user;
  const openId = user?.open_id || fallbackOpenId;
  if (!openId) {
    throw new Error('TikTok API returned no open_id for this user.');
  }
  return {
    openId,
    displayName: user?.display_name || 'TikTok Account',
    username: user?.username,
    avatarUrl: user?.avatar_url,
  };
}

export async function refreshAccountToken(accountId: string): Promise<PublicAccount> {
  const account = getAccountById(accountId);
  if (!account) throw new Error(`Account "${accountId}" not found.`);
  if ((account.authType ?? 'oauth') === 'browser_session' || !account.tokensEnc) {
    throw new Error(`"${account.displayName}" uses a saved browser sign-in session (no OAuth token to refresh). Click Verify or Sign in again.`);
  }
  const tokens = decryptTokens(account.tokensEnc);
  if (!tokens.refreshToken) {
    throw new Error(
      `Account "${account.displayName}" has no refresh token. Disconnect and reconnect it to re-authorize.`
    );
  }

  const cfg = getOAuthConfig();

  if (account.platform === 'youtube') {
    const body = new URLSearchParams({
      client_id: cfg.youtubeClientId,
      grant_type: 'refresh_token',
      refresh_token: tokens.refreshToken,
    });
    if (cfg.youtubeClientSecret) body.set('client_secret', cfg.youtubeClientSecret);
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const json = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !json.access_token) {
      const msg = `YouTube token refresh failed: ${json.error_description || json.error || res.status}`;
      await patchAccount(accountId, { lastError: msg, lastCheckedAt: new Date().toISOString() });
      throw new Error(msg);
    }
    await updateAccountTokens(accountId, {
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? tokens.refreshToken,
      expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
      scope: json.scope || tokens.scope,
      tokenType: 'Bearer',
    });
    logEvent('success', 'oauth', 'token_refreshed', `Refreshed YouTube token for "${account.displayName}".`, {
      accountId,
    });
  } else {
    const body = new URLSearchParams({
      client_key: cfg.tiktokClientKey,
      grant_type: 'refresh_token',
      refresh_token: tokens.refreshToken,
    });
    if (cfg.tiktokClientSecret) body.set('client_secret', cfg.tiktokClientSecret);
    const res = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const json = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !json.access_token) {
      const msg = `TikTok token refresh failed: ${json.error_description || json.error || res.status}`;
      await patchAccount(accountId, { lastError: msg, lastCheckedAt: new Date().toISOString() });
      throw new Error(msg);
    }
    await updateAccountTokens(accountId, {
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? tokens.refreshToken,
      expiresAt: Date.now() + (json.expires_in ?? 86400) * 1000,
      scope: json.scope || tokens.scope,
      tokenType: 'Bearer',
    });
    logEvent('success', 'oauth', 'token_refreshed', `Refreshed TikTok token for "${account.displayName}".`, {
      accountId,
    });
  }

  return testAccountConnection(accountId);
}

export async function ensureValidAccessToken(accountId: string): Promise<string> {
  const account = getAccountById(accountId);
  if (!account) throw new Error(`Account "${accountId}" not found.`);
  if ((account.authType ?? 'oauth') === 'browser_session' || !account.tokensEnc) {
    throw new Error(`"${account.displayName}" uses a saved browser sign-in session, not an OAuth API token.`);
  }
  const tokens = decryptTokens(account.tokensEnc);
  const bufferMs = 2 * 60 * 1000;
  if (tokens.expiresAt - bufferMs > Date.now()) {
    return tokens.accessToken;
  }
  if (!tokens.refreshToken) {
    throw new Error(
      `Access token for "${account.displayName}" has expired and no refresh token is stored. Reconnect the account in Management.`
    );
  }
  await refreshAccountToken(accountId);
  const refreshed = getAccountById(accountId);
  if (!refreshed || !refreshed.tokensEnc) throw new Error(`Account "${accountId}" disappeared after refresh.`);
  return decryptTokens(refreshed.tokensEnc).accessToken;
}

export async function testAccountConnection(accountId: string): Promise<PublicAccount> {
  const account = getAccountById(accountId);
  if (!account) throw new Error(`Account "${accountId}" not found.`);
  if ((account.authType ?? 'oauth') === 'browser_session' || !account.tokensEnc) {
    throw new Error('Browser session verification must run through verifyBrowserAccount.');
  }
  try {
    const tokens = decryptTokens(account.tokensEnc);
    let accessToken = tokens.accessToken;
    if (tokens.expiresAt <= Date.now() && tokens.refreshToken) {
      await refreshAccountToken(accountId);
      const updated = getAccountById(accountId)!;
      accessToken = decryptTokens(updated.tokensEnc!).accessToken;
    }

    if (account.platform === 'youtube') {
      const ch = await fetchYouTubeChannelInfo(accessToken);
      const patched = await patchAccount(accountId, {
        displayName: ch.title,
        handle: ch.customUrl,
        avatarUrl: ch.avatarUrl,
        stats: {
          followersOrSubscribers: ch.subscriberCount,
          videoCount: ch.videoCount,
          viewCount: ch.viewCount,
        },
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
      });
      logEvent('success', 'oauth', 'account_verified', `Verified YouTube channel "${ch.title}".`, {
        accountId,
      });
      return patched;
    } else {
      const user = await fetchTikTokUserProfile(accessToken, account.platformAccountId);
      const patched = await patchAccount(accountId, {
        displayName: user.displayName,
        handle: user.username ? `@${user.username.replace(/^@/, '')}` : account.handle,
        avatarUrl: user.avatarUrl,
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
      });
      logEvent('success', 'oauth', 'account_verified', `Verified TikTok account "${user.displayName}".`, {
        accountId,
      });
      return patched;
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    await patchAccount(accountId, { lastError: msg, lastCheckedAt: new Date().toISOString() });
    logEvent('error', 'oauth', 'account_verify_failed', msg, { accountId });
    throw err;
  }
}
