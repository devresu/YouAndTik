import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { chromium, type Browser, type Frame, type Locator, type Page } from 'playwright-core';
import { getDataDir } from './config.js';
import { getStudioSubdir } from './media-bin.js';
import {
  getAccountById,
  getSettings,
  logEvent,
  patchAccount,
  resolveAccount,
  upsertBrowserAccount,
} from './store.js';
import type { Platform, PublicAccount } from './types.js';
import { preflightUploadMedia, prepareUploadThumbnail, sanitizeYouTubeTags } from './upload-preflight.js';

export interface BrowserBinaryInfo {
  name: string;
  path: string;
  isDefault: boolean;
}

function friendlyBrowserName(exePath: string, progId = ''): string {
  const haystack = `${progId} ${exePath}`.toLowerCase();
  if (haystack.includes('helium')) return 'Helium';
  if (haystack.includes('zen')) return 'Zen';
  if (haystack.includes('arc')) return 'Arc';
  if (haystack.includes('brave')) return 'Brave';
  if (haystack.includes('vivaldi')) return 'Vivaldi';
  if (haystack.includes('opera')) return 'Opera';
  if (haystack.includes('thorium')) return 'Thorium';
  if (haystack.includes('ungoogled')) return 'Ungoogled Chromium';
  if (haystack.includes('msedge') || haystack.includes('edge')) return 'Edge';
  if (haystack.includes('chromium')) return 'Chromium';
  if (haystack.includes('chrome')) return 'Chrome';
  if (haystack.includes('firefox')) return 'Firefox';
  const base = path.basename(exePath, path.extname(exePath));
  return base.charAt(0).toUpperCase() + base.slice(1);
}

function isNonChromiumBrowser(exePath: string, progId = ''): boolean {
  const haystack = `${progId} ${exePath}`.toLowerCase();
  return (
    haystack.includes('firefox') ||
    haystack.includes('waterfox') ||
    haystack.includes('librewolf') ||
    haystack.includes('zen browser') ||
    haystack.includes('safari') ||
    haystack.includes('iexplore')
  );
}

function parseExecutableFromCommand(cmd: string): string | null {
  const trimmed = cmd.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    if (end > 1) return trimmed.slice(1, end);
  }
  const match = trimmed.match(/^(\S+\.exe)/i);
  if (match) return match[1];
  return trimmed.split(/\s+/)[0] || null;
}

function detectWindowsDefaultBrowser(): BrowserBinaryInfo | null {
  if (process.platform !== 'win32') return null;
  const regBin = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  const regExe = fs.existsSync(regBin) ? regBin : 'reg';

  const choiceKeys = [
    // Windows 11 24H2/25H2+
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoiceLatest\\ProgId',
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice',
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoiceLatest\\ProgId',
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice',
  ];

  for (const key of choiceKeys) {
    try {
      const choiceOut = execFileSync(regExe, ['query', key, '/v', 'ProgId'], {
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 4000,
      });
      const progMatch = choiceOut.match(/ProgId\s+REG_SZ\s+(.+)/i);
      const progId = progMatch?.[1]?.trim();
      if (!progId) continue;

      const commandKeys = [
        `HKCU\\Software\\Classes\\${progId}\\shell\\open\\command`,
        `HKEY_CLASSES_ROOT\\${progId}\\shell\\open\\command`,
        `HKLM\\SOFTWARE\\Classes\\${progId}\\shell\\open\\command`,
      ];

      for (const cmdKey of commandKeys) {
        try {
          const cmdOut = execFileSync(regExe, ['query', cmdKey, '/ve'], {
            encoding: 'utf8',
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 4000,
          });
          const cmdMatch = cmdOut.match(/REG_SZ\s+(.+)/i);
          const rawCmd = cmdMatch?.[1]?.trim();
          if (!rawCmd) continue;
          const exePath = parseExecutableFromCommand(rawCmd);
          if (!exePath || !fs.existsSync(exePath)) continue;
          if (isNonChromiumBrowser(exePath, progId)) continue;
          return {
            name: friendlyBrowserName(exePath, progId),
            path: exePath,
            isDefault: true,
          };
        } catch {
          // try next command hive
        }
      }
    } catch {
      // try next UserChoice key
    }
  }
  return null;
}

export function detectChromiumBrowser(): BrowserBinaryInfo | null {
  // 1. Always prefer the user's real OS default browser when Chromium-based (e.g. Helium, Chrome, Brave, Vivaldi, Edge).
  const defaultWin = detectWindowsDefaultBrowser();
  if (defaultWin) return defaultWin;

  // 2. Fallback to installed Chromium browsers.
  const candidates: Array<{ name: string; path: string }> =
    process.platform === 'win32'
      ? [
          {
            name: 'Helium',
            path: path.join(process.env.LOCALAPPDATA ?? '', 'imput\\Helium\\Application\\chrome.exe'),
          },
          { name: 'Chrome', path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
          { name: 'Chrome', path: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe' },
          {
            name: 'Chrome',
            path: path.join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
          },
          { name: 'Brave', path: 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe' },
          {
            name: 'Vivaldi',
            path: path.join(process.env.LOCALAPPDATA ?? '', 'Vivaldi\\Application\\vivaldi.exe'),
          },
          { name: 'Edge', path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' },
          { name: 'Edge', path: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe' },
        ]
      : process.platform === 'darwin'
      ? [
          { name: 'Helium', path: '/Applications/Helium.app/Contents/MacOS/Helium' },
          { name: 'Chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
          { name: 'Brave', path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' },
          { name: 'Edge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
        ]
      : [
          { name: 'Chrome', path: '/usr/bin/google-chrome' },
          { name: 'Chromium', path: '/usr/bin/chromium' },
          { name: 'Chromium', path: '/usr/bin/chromium-browser' },
          { name: 'Brave', path: '/usr/bin/brave-browser' },
          { name: 'Edge', path: '/usr/bin/microsoft-edge' },
        ];

  const found = candidates.find((c) => c.path && fs.existsSync(c.path));
  return found ? { ...found, isDefault: false } : null;
}

export function getProfilesRoot(): string {
  const dir = path.join(getDataDir(), 'profiles');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('Could not allocate free debug port.')));
      }
    });
    srv.on('error', reject);
  });
}

function prepareProfileDir(profileDir: string): void {
  fs.mkdirSync(profileDir, { recursive: true });
  // Remove stale crash/lock markers so Chromium never hangs or shows "Restore pages?" bubbles
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    const p = path.join(profileDir, name);
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // ignore if held by an active OS handle
    }
  }
  const prefsPath = path.join(profileDir, 'Default', 'Preferences');
  if (fs.existsSync(prefsPath)) {
    try {
      const raw = fs.readFileSync(prefsPath, 'utf8');
      if (raw.includes('"Crashed"') || raw.includes('"exited_cleanly":false')) {
        const cleaned = raw
          .replace(/"exit_type"\s*:\s*"Crashed"/g, '"exit_type":"Normal"')
          .replace(/"exited_cleanly"\s*:\s*false/g, '"exited_cleanly":true');
        fs.writeFileSync(prefsPath, cleaned, 'utf8');
      }
    } catch {
      // non-fatal
    }
  }
}

async function waitForCdp(port: number, proc: ChildProcess, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `Browser exited immediately (code ${proc.exitCode}) before debugging connected. Close any open YouAndTik sign-in/upload browser window using this account and retry.`
      );
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for browser window to respond on port ${port}.`);
}

interface LaunchedBrowser {
  proc: ChildProcess;
  browser: Browser;
  page: Page;
  close: () => Promise<void>;
}

async function launchProfileBrowser(
  profileDir: string,
  startUrl: string,
  options?: { windowSize?: string }
): Promise<LaunchedBrowser> {
  const binary = detectChromiumBrowser();
  if (!binary) {
    throw new Error(
      'No compatible Chromium browser (Google Chrome, Microsoft Edge, Brave, or Helium) was found on this computer.'
    );
  }
  prepareProfileDir(profileDir);
  const port = await getFreePort();

  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-session-crashed-bubble',
    '--disable-infobars',
    '--new-window',
    `--window-size=${options?.windowSize ?? '1280,860'}`,
    startUrl,
  ];

  const proc = spawn(binary.path, args, {
    stdio: 'ignore',
    windowsHide: false,
  });

  await waitForCdp(port, proc, 20_000);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const existingPages = context.pages();
  const page = existingPages[0] ?? (await context.newPage());

  const close = async () => {
    // CRITICAL: Ask Chromium to shut down GRACEFULLY via CDP Browser.close FIRST!
    // Hard-killing via taskkill /F prevents Chrome from flushing Cookies/IndexedDB to disk
    // (which broke saved login sessions and killed mid-flight YouTube/TikTok publish RPCs!).
    try {
      const cdp = await browser.newBrowserCDPSession();
      await cdp.send('Browser.close').catch(() => {});
    } catch {
      // ignore if already disconnected
    }

    // Wait up to 4.5s for Chromium to flush its profile and exit cleanly
    if (proc.exitCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 4500);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    try {
      await browser.close();
    } catch {
      // ignore
    }

    // Only force-terminate as a last resort if Chromium hung after Browser.close
    try {
      if (proc.pid && !proc.killed && proc.exitCode === null) {
        if (process.platform === 'win32') {
          execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 4000,
          });
        } else {
          proc.kill('SIGTERM');
        }
      }
    } catch {
      // process may already have exited
    }
  };

  return { proc, browser, page, close };
}

export interface BrowserLoginSession {
  sessionId: string;
  accountId: string;
  platform: Platform;
  profileDir: string;
  browserName: string;
  status: 'waiting' | 'saving' | 'succeeded' | 'failed' | 'cancelled';
  hint: string;
  error?: string;
  account?: PublicAccount;
  launched?: LaunchedBrowser;
  pollTimer?: NodeJS.Timeout;
  createdAt: number;
  keepProfileOnClose: boolean;
}

const loginSessions = new Map<string, BrowserLoginSession>();

export function getBrowserLoginStatus(sessionId: string) {
  const s = loginSessions.get(sessionId);
  if (!s) return undefined;
  return {
    sessionId: s.sessionId,
    platform: s.platform,
    browserName: s.browserName,
    status: s.status,
    hint: s.hint,
    error: s.error,
    account: s.account,
  };
}

async function cleanupSession(s: BrowserLoginSession): Promise<void> {
  if (s.pollTimer) {
    clearInterval(s.pollTimer);
    s.pollTimer = undefined;
  }
  if (s.launched) {
    const launched = s.launched;
    s.launched = undefined;
    await launched.close();
  }
  if (!s.keepProfileOnClose && fs.existsSync(s.profileDir)) {
    setTimeout(() => {
      try {
        fs.rmSync(s.profileDir, { recursive: true, force: true });
      } catch {
        // ignore if still releasing lock
      }
    }, 800);
  }
}

export async function cancelBrowserLogin(sessionId: string): Promise<boolean> {
  const s = loginSessions.get(sessionId);
  if (!s) return false;
  s.status = 'cancelled';
  s.keepProfileOnClose = false;
  await cleanupSession(s);
  logEvent('info', 'browser', 'login_cancelled', `Cancelled ${s.platform} browser sign-in.`, {
    sessionId,
    platform: s.platform,
  });
  return true;
}

async function extractYouTubeIdentity(page: Page): Promise<{
  signedIn: boolean;
  channelId?: string;
  displayName?: string;
  handle?: string;
  avatarUrl?: string;
  profileUrl?: string;
}> {
  let url = page.url();
  const cookies = await page
    .context()
    .cookies(['https://www.youtube.com', 'https://studio.youtube.com', 'https://accounts.google.com']);
  const hasAuthCookie = cookies.some(
    (c) => c.name === 'SID' || c.name === 'SAPISID' || c.name === '__Secure-3PAPISID' || c.name === '__Secure-1PAPISID'
  );
  const onLogin = url.includes('accounts.google.com') || url.includes('/ServiceLogin');
  const onSwitcher = url.includes('channel_switcher') || url.includes('SelectSession');

  if (!hasAuthCookie || onLogin || onSwitcher) {
    return { signedIn: false };
  }

  // Some Google accounts redirect to www.youtube.com first after sign-in — guide straight to Studio
  if (!url.startsWith('https://studio.youtube.com') && url.includes('youtube.com')) {
    try {
      await page.goto('https://studio.youtube.com', { waitUntil: 'domcontentloaded', timeout: 15_000 });
      url = page.url();
    } catch {
      return { signedIn: false };
    }
  }

  if (!url.startsWith('https://studio.youtube.com')) {
    return { signedIn: false };
  }

  const channelMatch = url.match(/studio\.youtube\.com\/channel\/([^/?#]+)/);
  let channelId = channelMatch?.[1];
  let displayName: string | undefined;
  let avatarUrl: string | undefined;

  try {
    const info = await page.evaluate(() => {
      const entityName =
        document.querySelector('#entity-name')?.textContent?.trim() ||
        document.querySelector('ytcp-navigation-drawer #entity-name')?.textContent?.trim() ||
        document.querySelector('.entity-name')?.textContent?.trim();
      const avatar =
        (document.querySelector('ytcp-navigation-drawer img#avatar') as HTMLImageElement | null)?.src ||
        (document.querySelector('button#avatar-btn img') as HTMLImageElement | null)?.src ||
        (document.querySelector('#img.style-scope.yt-img-shadow') as HTMLImageElement | null)?.src;
      const channelLink = document.querySelector('a[href*="/channel/"]') as HTMLAnchorElement | null;
      return {
        entityName,
        avatar,
        href: channelLink?.getAttribute('href') || '',
      };
    });
    if (info.entityName) displayName = info.entityName;
    if (info.avatar && /^https?:\/\//.test(info.avatar)) avatarUrl = info.avatar;
    if (!channelId && info.href) {
      const m = info.href.match(/\/channel\/([^/?#]+)/);
      if (m) channelId = m[1];
    }
  } catch {
    // page may still be hydrating
  }

  return {
    signedIn: true,
    channelId: channelId || undefined,
    displayName: displayName || undefined,
    avatarUrl,
    profileUrl: channelId ? `https://www.youtube.com/channel/${channelId}` : 'https://studio.youtube.com',
  };
}

async function extractTikTokIdentity(page: Page): Promise<{
  signedIn: boolean;
  uniqueId?: string;
  displayName?: string;
  avatarUrl?: string;
  profileUrl?: string;
}> {
  const url = page.url();
  const cookies = await page.context().cookies(['https://www.tiktok.com', 'https://tiktok.com']);
  const hasSession = cookies.some(
    (c) => c.name === 'sessionid' || c.name === 'sessionid_ss' || c.name === 'sid_tt' || c.name === 'uid_tt'
  );
  const onLogin = url.includes('/login');

  if (!hasSession || onLogin) {
    return { signedIn: false };
  }

  let uniqueId: string | undefined;
  let displayName: string | undefined;
  let avatarUrl: string | undefined;

  try {
    const info = await page.evaluate(() => {
      const profileLink = document.querySelector('a[href^="/@"]') as HTMLAnchorElement | null;
      const href = profileLink?.getAttribute('href') || '';
      const handleMatch = href.match(/^\/@([^/?#]+)/);
      const img =
        (document.querySelector('[data-e2e="profile-icon"] img') as HTMLImageElement | null)?.src ||
        (document.querySelector('header img') as HTMLImageElement | null)?.src;
      const nameEl =
        document.querySelector('[data-e2e="user-title"]')?.textContent?.trim() ||
        document.querySelector('[data-e2e="nav-profile"]')?.textContent?.trim();

      let jsonHandle: string | undefined;
      let jsonName: string | undefined;
      let jsonAvatar: string | undefined;
      try {
        const rehyd = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__')?.textContent;
        if (rehyd) {
          const mU = rehyd.match(/"uniqueId"\s*:\s*"([^"]+)"/);
          const mN = rehyd.match(/"nickName"\s*:\s*"([^"]+)"/);
          const mA = rehyd.match(/"avatarThumb"\s*:\s*"([^"]+)"/);
          if (mU) jsonHandle = mU[1];
          if (mN) jsonName = mN[1];
          if (mA) jsonAvatar = mA[1].replace(/\\u002F/g, '/');
        }
      } catch {
        // ignore
      }
      return {
        handle: handleMatch?.[1] || jsonHandle,
        img: img || jsonAvatar,
        nameEl: nameEl || jsonName,
      };
    });
    if (info.handle) uniqueId = info.handle;
    if (info.nameEl) displayName = info.nameEl;
    if (info.img && /^https?:\/\//.test(info.img)) avatarUrl = info.img;
  } catch {
    // page may still be hydrating
  }

  return {
    signedIn: true,
    uniqueId,
    displayName: displayName || (uniqueId ? `@${uniqueId}` : undefined),
    avatarUrl,
    profileUrl: uniqueId ? `https://www.tiktok.com/@${uniqueId}` : 'https://www.tiktok.com/tiktokstudio/upload',
  };
}

async function saveSignedInSession(s: BrowserLoginSession, force = false): Promise<PublicAccount | null> {
  if (!s.launched) return null;
  const page = s.launched.page;

  if (s.platform === 'youtube') {
    const id = await extractYouTubeIdentity(page);
    if (!id.signedIn && !force) return null;
    if (!id.signedIn) {
      throw new Error('You do not appear to be signed into YouTube Studio yet. Finish signing in inside the browser window first.');
    }
    const account = await upsertBrowserAccount({
      id: s.accountId,
      platform: 'youtube',
      profileDir: s.profileDir,
      platformAccountId: id.channelId || s.accountId,
      displayName: id.displayName || 'YouTube Account',
      handle: id.handle,
      avatarUrl: id.avatarUrl,
      profileUrl: id.profileUrl,
    });
    return account;
  }

  const id = await extractTikTokIdentity(page);
  if (!id.signedIn && !force) return null;
  if (!id.signedIn) {
    throw new Error('You do not appear to be signed into TikTok yet. Finish signing in inside the browser window first.');
  }
  const account = await upsertBrowserAccount({
    id: s.accountId,
    platform: 'tiktok',
    profileDir: s.profileDir,
    platformAccountId: id.uniqueId || s.accountId,
    displayName: id.displayName || 'TikTok Account',
    handle: id.uniqueId ? `@${id.uniqueId.replace(/^@/, '')}` : undefined,
    avatarUrl: id.avatarUrl,
    profileUrl: id.profileUrl,
  });
  return account;
}

export async function startBrowserLogin(
  platform: Platform,
  existingAccountId?: string
): Promise<{ sessionId: string; browserName: string; status: string; hint: string }> {
  const binary = detectChromiumBrowser();
  if (!binary) {
    throw new Error(
      'No compatible browser found. Install Google Chrome, Microsoft Edge, or Brave to sign in directly.'
    );
  }

  // Cancel any older active login session on the same platform.
  for (const prev of loginSessions.values()) {
    if (prev.platform === platform && prev.status === 'waiting') {
      prev.status = 'cancelled';
      prev.keepProfileOnClose = false;
      await cleanupSession(prev);
    }
  }

  const existing = existingAccountId ? getAccountById(existingAccountId) : undefined;
  const accountId = existing?.id || `${platform}_${crypto.randomUUID().slice(0, 8)}`;
  const profileDir = existing?.profileDir || path.join(getProfilesRoot(), accountId);
  const sessionId = crypto.randomUUID();

  const loginUrl =
    platform === 'youtube'
      ? 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fstudio.youtube.com'
      : 'https://www.tiktok.com/login?redirect_url=https%3A%2F%2Fwww.tiktok.com%2Ftiktokstudio%2Fupload';

  logEvent(
    'info',
    'browser',
    'login_started',
    `Opening ${binary.name} to sign in to ${platform === 'youtube' ? 'YouTube (Google)' : 'TikTok'}...`,
    { sessionId, platform, browser: binary.name }
  );

  const launched = await launchProfileBrowser(profileDir, loginUrl);

  const session: BrowserLoginSession = {
    sessionId,
    accountId,
    platform,
    profileDir,
    browserName: binary.name,
    status: 'waiting',
    hint:
      platform === 'youtube'
        ? `Sign in with your Google account in the ${binary.name} window. YouAndTik will detect YouTube Studio automatically.`
        : `Sign in to your TikTok account in the ${binary.name} window. YouAndTik will save the session automatically.`,
    launched,
    createdAt: Date.now(),
    keepProfileOnClose: Boolean(existing),
  };

  loginSessions.set(sessionId, session);

  // Detect browser closed manually by user
  launched.proc.on('exit', () => {
    if (session.status === 'waiting') {
      session.status = 'cancelled';
      if (session.pollTimer) {
        clearInterval(session.pollTimer);
        session.pollTimer = undefined;
      }
      session.launched = undefined;
      logEvent('info', 'browser', 'login_window_closed', `${binary.name} sign-in window was closed before finishing.`, {
        sessionId,
        platform,
      });
    }
  });

  // Gently detect login completion every 2 seconds
  attachLoginPoller(session);

  return {
    sessionId,
    browserName: binary.name,
    status: session.status,
    hint: session.hint,
  };
}

function attachLoginPoller(session: BrowserLoginSession): void {
  if (session.pollTimer) {
    clearInterval(session.pollTimer);
    session.pollTimer = undefined;
  }
  let detectedAt: number | null = null;
  session.pollTimer = setInterval(async () => {
    if (session.status !== 'waiting' || !session.launched) return;
    try {
      const page = session.launched.page;
      const url = page.url();
      const ready =
        session.platform === 'youtube'
          ? (await extractYouTubeIdentity(page)).signedIn
          : (await extractTikTokIdentity(page)).signedIn;

      if (!ready) {
        detectedAt = null;
        return;
      }

      if (detectedAt === null) {
        detectedAt = Date.now();
        session.hint = `Detected sign-in (${new URL(url).hostname}). Loading your profile...`;
        return;
      }
      if (Date.now() - detectedAt < 2500) return;

      session.status = 'saving';
      if (session.pollTimer) {
        clearInterval(session.pollTimer);
        session.pollTimer = undefined;
      }
      const account = await saveSignedInSession(session, true);
      if (account) {
        session.account = account;
        session.status = 'succeeded';
        session.keepProfileOnClose = true;
        await cleanupSession(session);
        logEvent(
          'success',
          'browser',
          `${session.platform}_connected`,
          `Signed in to ${session.platform === 'youtube' ? 'YouTube' : 'TikTok'} as "${account.displayName}".`,
          { accountId: account.id, platform: session.platform }
        );
      }
    } catch (err) {
      session.status = 'failed';
      session.error = err instanceof Error ? err.message : String(err);
      await cleanupSession(session);
    }
  }, 2000);
}

export async function finishBrowserLogin(sessionId: string): Promise<PublicAccount> {
  const s = loginSessions.get(sessionId);
  if (!s) throw new Error('Sign-in session not found or already closed.');
  if (s.status === 'succeeded' && s.account) return s.account;
  if (s.pollTimer) {
    clearInterval(s.pollTimer);
    s.pollTimer = undefined;
  }
  s.status = 'saving';
  try {
    const account = await saveSignedInSession(s, true);
    if (!account) throw new Error('Could not read account profile yet.');
    s.account = account;
    s.status = 'succeeded';
    s.keepProfileOnClose = true;
    await cleanupSession(s);
    logEvent('success', 'browser', `${s.platform}_connected`, `Connected "${account.displayName}".`, {
      accountId: account.id,
      platform: s.platform,
    });
    return account;
  } catch (err) {
    s.status = 'waiting';
    // Restart auto-detection poller so a premature click doesn't permanently disable it.
    attachLoginPoller(s);
    throw err;
  }
}

export async function verifyBrowserAccount(accountId: string): Promise<PublicAccount> {
  const account = getAccountById(accountId);
  if (!account || !account.profileDir) {
    throw new Error('Browser session profile is missing. Sign in again to reconnect.');
  }
  const url =
    account.platform === 'youtube'
      ? 'https://studio.youtube.com'
      : 'https://www.tiktok.com/tiktokstudio/upload';

  const launched = await launchProfileBrowser(account.profileDir, url, { windowSize: '1080,760' });
  try {
    await launched.page.waitForLoadState('domcontentloaded', { timeout: 20_000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 3500));

    if (account.platform === 'youtube') {
      const id = await extractYouTubeIdentity(launched.page);
      if (!id.signedIn) {
        const msg = 'Google/YouTube session expired. Click "Sign in again" to reconnect.';
        await patchAccount(accountId, { lastError: msg, lastCheckedAt: new Date().toISOString() });
        throw new Error(msg);
      }
      const patched = await patchAccount(accountId, {
        displayName: id.displayName || account.displayName,
        avatarUrl: id.avatarUrl || account.avatarUrl,
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
      });
      logEvent('success', 'browser', 'account_verified', `Verified YouTube session for "${patched.displayName}".`, {
        accountId,
      });
      return patched;
    }

    const id = await extractTikTokIdentity(launched.page);
    if (!id.signedIn) {
      const msg = 'TikTok session expired. Click "Sign in again" to reconnect.';
      await patchAccount(accountId, { lastError: msg, lastCheckedAt: new Date().toISOString() });
      throw new Error(msg);
    }
    const patched = await patchAccount(accountId, {
      displayName: id.displayName || account.displayName,
      handle: id.uniqueId ? `@${id.uniqueId.replace(/^@/, '')}` : account.handle,
      avatarUrl: id.avatarUrl || account.avatarUrl,
      lastCheckedAt: new Date().toISOString(),
      lastError: null,
    });
    logEvent('success', 'browser', 'account_verified', `Verified TikTok session for "${patched.displayName}".`, {
      accountId,
    });
    return patched;
  } finally {
    await launched.close();
  }
}

type TargetSurface = Page | Frame;

async function captureUploadDiagnostic(
  page: Page,
  platform: Platform,
  stage: string
): Promise<{ screenshotPath?: string; pageUrl: string; detectedBlocker?: string }> {
  const pageUrl = page.url();
  let screenshotPath: string | undefined;
  try {
    const dir = getStudioSubdir('frames');
    screenshotPath = path.join(dir, `upload-debug-${platform}-${stage}-${Date.now()}.png`);
    await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {
      screenshotPath = undefined;
    });
  } catch {
    screenshotPath = undefined;
  }

  let detectedBlocker: string | undefined;
  try {
    const bodyText = (await page.evaluate(() => document.body?.innerText?.slice(0, 2500) || '')).toLowerCase();
    if (pageUrl.includes('accounts.google.com') || pageUrl.includes('/ServiceLogin') || pageUrl.includes('/login')) {
      detectedBlocker = 'Session expired or requires sign-in again. Open YouAndTik Management -> click "Sign in again".';
    } else if (/verify it.?s you|2-step verification|confirm it.?s you|unusual activity/i.test(bodyText)) {
      detectedBlocker = 'Google requested extra identity/2FA verification. Open YouAndTik Management -> click "Sign in again" and complete verification.';
    } else if (/captcha|drag the slider|verify to continue|security check|puzzle/i.test(bodyText)) {
      detectedBlocker = `${platform === 'tiktok' ? 'TikTok' : 'YouTube'} displayed a human verification / CAPTCHA check. Sign in interactively via Management -> "Sign in again" and retry.`;
    } else if (/daily upload limit|reached the maximum number of uploads|too many uploads/i.test(bodyText)) {
      detectedBlocker = 'Daily upload limit reached on this account.';
    } else if (/create a channel|no channel/i.test(bodyText) && platform === 'youtube') {
      detectedBlocker = 'This Google account does not have a YouTube channel yet. Create a channel on YouTube first.';
    }
  } catch {
    // ignore evaluation error
  }

  return { screenshotPath, pageUrl, detectedBlocker };
}

/**
 * Properly checks BOTH native HTML `disabled` AND custom Web Component / Polymer / React
 * disabled states (`disabled` attr on host/inner button, `aria-disabled="true"`, `data-loading="true"`).
 */
async function isCustomControlDisabled(locator: Locator): Promise<boolean> {
  try {
    return await locator.evaluate((el) => {
      const h = el as HTMLElement;
      if (h.hasAttribute('disabled')) return true;
      if (h.getAttribute('aria-disabled') === 'true') return true;
      if (h.getAttribute('data-loading') === 'true') return true;
      if (/\bdisabled\b/i.test(h.className || '')) return true;
      const innerBtn = h.querySelector('button') || h.shadowRoot?.querySelector('button');
      if (innerBtn) {
        if (innerBtn.disabled || innerBtn.hasAttribute('disabled')) return true;
        if (innerBtn.getAttribute('aria-disabled') === 'true') return true;
      }
      return false;
    });
  } catch {
    return true;
  }
}

async function dismissStudioPopups(target: TargetSurface, platform: Platform): Promise<void> {
  const selectors =
    platform === 'youtube'
      ? [
          'ytcp-button#dismiss-button',
          'ytcp-button:has-text("Got it")',
          'ytcp-button:has-text("Dismiss")',
          'button[aria-label="Got it"]',
          'tp-yt-paper-dialog:has-text("Welcome to YouTube Studio") ytcp-button:has-text("Continue")',
        ]
      : [
          'button:has-text("Accept all")',
          'button:has-text("Allow all")',
          'button:text-is("Got it")',
          'button:text-is("Skip")',
          'button:text-is("Not now")',
          '[data-e2e="modal-close-inner-button"]',
        ];

  for (const sel of selectors) {
    try {
      const btn = target.locator(sel).first();
      if (await btn.isVisible({ timeout: 450 }).catch(() => false)) {
        await btn.click({ timeout: 2000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 350));
      }
    } catch {
      // ignore non-critical popup dismissals
    }
  }
}

async function fillContentEditable(page: Page, locator: Locator, value: string): Promise<void> {
  await locator.scrollIntoViewIfNeeded().catch(() => {});
  await locator.click({ timeout: 8000 });
  await new Promise((r) => setTimeout(r, 150));

  // Select all ONLY inside the focused contenteditable element (never the whole document)
  await locator.evaluate((el) => {
    (el as HTMLElement).focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel?.removeAllRanges();
    sel?.addRange(range);
  }).catch(() => {});
  await page.keyboard.press('Backspace');
  await new Promise((r) => setTimeout(r, 100));
  await page.keyboard.insertText(value);
  await new Promise((r) => setTimeout(r, 200));

  // Verify text landed (handles Draft.js / Polymer quirks where selection didn't clear)
  const current = ((await locator.innerText().catch(() => '')) || '').trim();
  if (!current || (value.trim().length > 0 && !current.includes(value.trim().slice(0, Math.min(18, value.trim().length))))) {
    await locator.click({ clickCount: 3 }).catch(() => {});
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
    await page.keyboard.type(value, { delay: 6 });
  }
}

async function findTikTokUploadSurface(page: Page): Promise<{ surface: TargetSurface; fileInput: Locator }> {
  const fileSel = 'input[type="file"][accept*="video"], input[type="file"]';
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const mainInput = page.locator(fileSel).first();
    if ((await mainInput.count().catch(() => 0)) > 0) {
      return { surface: page, fileInput: mainInput };
    }
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      const frameInput = frame.locator(fileSel).first();
      if ((await frameInput.count().catch(() => 0)) > 0) {
        return { surface: frame, fileInput: frameInput };
      }
    }
    await dismissStudioPopups(page, 'tiktok');
    await new Promise((r) => setTimeout(r, 600));
  }
  throw new Error('Could not find TikTok Studio video upload input on page or iframe.');
}

export async function uploadYouTubeViaBrowser(input: {
  accountId?: string;
  filePath: string;
  title: string;
  description?: string;
  tags?: string[];
  thumbnailPath?: string;
  privacyStatus?: 'private' | 'unlisted' | 'public';
  madeForKids?: boolean;
  publishAt?: string;
}): Promise<{
  accountId: string;
  channelTitle: string;
  videoId?: string;
  url?: string;
  studioUrl?: string;
  privacyStatus: string;
  thumbnailUploaded: boolean;
  thumbnailWarning?: string;
  warnings?: string[];
  verifiedConfirmed: boolean;
  method: 'browser_session';
}> {
  const account = resolveAccount('youtube', input.accountId);
  if (!account.aiPostingEnabled) {
    throw new Error(
      `AI posting is disabled for "${account.displayName}". Enable "AI posting" in the Management tab.`
    );
  }
  if (!account.profileDir || !fs.existsSync(account.profileDir)) {
    throw new Error(`Saved browser session missing for "${account.displayName}". Sign in again in Management.`);
  }

  const preflight = await preflightUploadMedia(input.filePath, 'youtube');
  const filePath = preflight.resolvedPath;
  const warnings = [...preflight.warnings];

  const settings = getSettings();
  let privacy = input.privacyStatus ?? settings.youtubeDefaultPrivacy;
  if (input.publishAt && privacy !== 'private') {
    warnings.push(
      `Browser-session YouTube uploads default scheduled videos to "private" for safety unless scheduled via OAuth API; set visibility to private so you can confirm schedule time (${input.publishAt}) in Studio.`
    );
    privacy = 'private';
  }

  const directUploadUrl =
    account.platformAccountId && /^UC[A-Za-z0-9_-]{10,}$/.test(account.platformAccountId)
      ? `https://studio.youtube.com/channel/${account.platformAccountId}/videos/upload?d=ud`
      : 'https://studio.youtube.com';

  logEvent('info', 'youtube', 'upload_start', `Opening YouTube Studio to upload "${input.title}" to ${account.displayName}...`, {
    accountId: account.id,
    privacy,
    filePath,
  });

  const launched = await launchProfileBrowser(account.profileDir, directUploadUrl);
  let stage = 'open_studio';
  let cleanupThumb = () => {};
  try {
    const page = launched.page;
    await page.waitForLoadState('domcontentloaded', { timeout: 30_000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 2800));

    if (page.url().includes('accounts.google.com') || page.url().includes('/ServiceLogin')) {
      throw new Error(
        `Your Google session for "${account.displayName}" needs sign-in again. Click "Sign in again" in YouAndTik Management.`
      );
    }

    await dismissStudioPopups(page, 'youtube');

    // 1. Check if ?d=ud already opened the Upload dialog; otherwise click Create -> Upload videos
    stage = 'open_upload_dialog';
    const videoFileInput = page.locator('ytcp-uploads-file-picker input[type="file"], input[type="file"][name="Filedata"], input[type="file"]').first();
    let pickerReady = (await videoFileInput.count().catch(() => 0)) > 0;

    if (!pickerReady) {
      const triggerSelectors = [
        '#upload-icon',
        'ytcp-icon-button#upload-icon',
        'ytcp-button#create-icon',
        '#create-icon',
        'button[aria-label="Create" i]',
        'button[aria-label*="Upload video" i]',
      ];
      let clickedTrigger = false;
      for (const sel of triggerSelectors) {
        const loc = page.locator(sel).first();
        if (await loc.isVisible({ timeout: 2500 }).catch(() => false)) {
          await loc.click();
          clickedTrigger = true;
          break;
        }
      }
      if (!clickedTrigger) {
        throw new Error('Could not find YouTube Studio Create / Upload button.');
      }

      await new Promise((r) => setTimeout(r, 500));
      pickerReady = (await videoFileInput.count().catch(() => 0)) > 0;
      if (!pickerReady) {
        const menuItem = page
          .locator(
            'tp-yt-paper-item:has-text("Upload videos"), tp-yt-paper-item:has-text("Upload video"), [test-id="upload-beta"], #text-item-0'
          )
          .first();
        if (await menuItem.isVisible({ timeout: 5000 }).catch(() => false)) {
          await menuItem.click();
        }
      }
    }

    stage = 'attach_file';
    await videoFileInput.waitFor({ state: 'attached', timeout: 20_000 });
    await videoFileInput.setInputFiles(filePath);
    logEvent('info', 'youtube', 'upload_file_selected', `Attached ${path.basename(filePath)} in YouTube Studio.`);

    // 2. Wait for Details metadata dialog & fill Title + Description
    stage = 'fill_details';
    const titleBox = page
      .locator('#title-textarea #textbox, ytcp-video-title #textbox, div#textbox[aria-label*="title" i]')
      .first();
    await titleBox.waitFor({ state: 'visible', timeout: 45_000 });
    await fillContentEditable(page, titleBox, input.title.trim().slice(0, 100));

    if (input.description) {
      const descBox = page
        .locator('#description-textarea #textbox, ytcp-video-description #textbox, div#textbox[aria-label*="Tell viewers" i], div#textbox[aria-label*="description" i]')
        .first();
      if (await descBox.isVisible({ timeout: 5000 }).catch(() => false)) {
        await fillContentEditable(page, descBox, input.description.slice(0, 5000));
      }
    }

    // 3. Optional custom thumbnail (auto-compressed if >1.95 MB)
    let thumbnailUploaded = false;
    let thumbnailWarning: string | undefined;
    if (input.thumbnailPath) {
      try {
        const prepared = await prepareUploadThumbnail(input.thumbnailPath);
        cleanupThumb = prepared.cleanup;
        const thumbInput = page
          .locator('ytcp-thumbnail-uploader input[type="file"], ytcp-still-cell input[type="file"], #file-loader, input[type="file"][accept*="image"]')
          .first();
        await thumbInput.waitFor({ state: 'attached', timeout: 10_000 });
        await thumbInput.setInputFiles(prepared.path);
        await new Promise((r) => setTimeout(r, 1500));
        const verifyPrompt = await page
          .locator('ytcp-dialog:has-text("Verify"), div:has-text("gain access to use custom thumbnails")')
          .first()
          .isVisible({ timeout: 1000 })
          .catch(() => false);
        if (verifyPrompt) {
          thumbnailWarning = 'YouTube requires phone verification on this channel to attach custom thumbnails.';
          logEvent('warn', 'youtube', 'thumbnail_verify_needed', thumbnailWarning, { accountId: account.id });
          // Dismiss verification modal so it doesn't block Next
          const closeVerify = page.locator('ytcp-dialog:has-text("Verify") #close-button, ytcp-dialog:has-text("Verify") ytcp-button:has-text("Cancel")').first();
          if (await closeVerify.isVisible({ timeout: 1500 }).catch(() => false)) {
            await closeVerify.click().catch(() => {});
          }
        } else {
          thumbnailUploaded = true;
          logEvent('info', 'youtube', 'thumbnail_attached', `Attached thumbnail ${path.basename(input.thumbnailPath)} in YouTube Studio.`);
        }
      } catch (err) {
        thumbnailWarning = `Could not attach thumbnail automatically in YouTube Studio: ${err instanceof Error ? err.message : String(err)}`;
        logEvent('warn', 'youtube', 'thumbnail_failed', thumbnailWarning, { accountId: account.id });
      }
    }

    // 4. Audience (Made for kids) — scroll into view inside dialog so it's NEVER skipped below the fold!
    stage = 'select_audience';
    const kidsName = input.madeForKids ? 'VIDEO_MADE_FOR_KIDS_MFK' : 'VIDEO_MADE_FOR_KIDS_NOT_MFK';
    const selectAudience = async () => {
      const kidsRadio = page.locator(`tp-yt-paper-radio-button[name="${kidsName}"]`).first();
      if ((await kidsRadio.count().catch(() => 0)) > 0) {
        await kidsRadio.scrollIntoViewIfNeeded().catch(() => {});
        await kidsRadio.click({ timeout: 5000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 250));
      }
    };
    await selectAudience();

    // 5. Optional sanitized tags under "Show more"
    const cleanTags = sanitizeYouTubeTags(input.tags);
    if (cleanTags && cleanTags.length > 0) {
      const showMore = page.locator('#toggle-button:has-text("Show more"), ytcp-button:has-text("Show more")').first();
      if ((await showMore.count().catch(() => 0)) > 0) {
        await showMore.scrollIntoViewIfNeeded().catch(() => {});
        if (await showMore.isVisible({ timeout: 2500 }).catch(() => false)) {
          await showMore.click();
          await new Promise((r) => setTimeout(r, 400));
          const tagInput = page.locator('#tags-container input#text-input, input[aria-label="Tags" i]').first();
          if ((await tagInput.count().catch(() => 0)) > 0) {
            await tagInput.scrollIntoViewIfNeeded().catch(() => {});
            await tagInput.click().catch(() => {});
            await page.keyboard.insertText(cleanTags.slice(0, 20).join(', '));
            await page.keyboard.press('Enter');
          }
        }
      }
    }

    const readVideoUrl = async (): Promise<string | undefined> => {
      const linkEl = page
        .locator('a[href*="youtu.be/"], a[href*="youtube.com/watch"], a[href*="youtube.com/shorts/"], span.video-url-fadeable a')
        .first();
      const href = await linkEl.getAttribute('href').catch(() => null);
      return href || undefined;
    };
    let videoUrl = await readVideoUrl();

    // 6. Adaptive Next loop (handles 3-step standard, 4-step monetized channels, AND Shorts cleanly!)
    stage = 'advance_steps';
    const visName = privacy.toUpperCase(); // PRIVATE, UNLISTED, PUBLIC
    const visRadio = page.locator(`tp-yt-paper-radio-button[name="${visName}"]`).first();
    const nextBtn = page.locator('#next-button').first();

    let reachedVisibility = false;
    for (let step = 0; step < 6; step++) {
      if (await visRadio.isVisible({ timeout: 1200 }).catch(() => false)) {
        reachedVisibility = true;
        break;
      }
      // If still on Details step (Made for kids unselected), ensure Audience is checked before clicking Next
      if (step <= 1) await selectAudience();

      await nextBtn.waitFor({ state: 'visible', timeout: 10_000 });
      // Wait briefly if #next-button is transiently disabled during monetization/check hydration
      const nextWaitEnd = Date.now() + 12_000;
      while (Date.now() < nextWaitEnd && (await isCustomControlDisabled(nextBtn))) {
        await new Promise((r) => setTimeout(r, 400));
      }
      await nextBtn.click();
      await new Promise((r) => setTimeout(r, 900));

      if (await visRadio.isVisible({ timeout: 1200 }).catch(() => false)) {
        reachedVisibility = true;
        break;
      }
    }

    if (!reachedVisibility) {
      throw new Error('Could not reach the YouTube Studio Visibility step (check Details/Monetization validation in diagnostic screenshot).');
    }

    // 7. Select Visibility
    stage = 'select_visibility';
    await visRadio.scrollIntoViewIfNeeded().catch(() => {});
    await visRadio.click();
    await new Promise((r) => setTimeout(r, 400));
    if (!videoUrl) videoUrl = await readVideoUrl();

    // 8. Wait until video upload finishes AND Polymer #done-button is genuinely enabled!
    stage = 'wait_upload_and_publish';
    const doneBtn = page.locator('#done-button').first();
    await doneBtn.waitFor({ state: 'visible', timeout: 15_000 });

    const waitDeadline = Date.now() + 300_000;
    let lastProgressMsg = '';
    while (Date.now() < waitDeadline) {
      const statusText = (
        (await page.locator('.progress-label, ytcp-video-upload-progress').first().textContent().catch(() => '')) || ''
      ).trim();
      const stillUploading = /uploading\s+\d+%|starting upload/i.test(statusText);
      if (statusText && statusText !== lastProgressMsg && /\d+%/.test(statusText)) {
        lastProgressMsg = statusText;
        logEvent('info', 'youtube', 'upload_progress', `YouTube Studio: ${statusText.slice(0, 120)}`);
      }
      const disabled = await isCustomControlDisabled(doneBtn);
      if (!stillUploading && !disabled) break;
      await new Promise((r) => setTimeout(r, 2000));
    }

    if (await isCustomControlDisabled(doneBtn)) {
      throw new Error('YouTube Studio Save/Publish button stayed disabled after waiting for upload transfer to complete.');
    }

    if (!videoUrl) videoUrl = await readVideoUrl();
    await doneBtn.scrollIntoViewIfNeeded().catch(() => {});
    await doneBtn.click();

    // 9. Handle optional "Still checking / Publish anyway" dialog + wait for REAL publish confirmation!
    stage = 'confirm_publish';
    let verifiedConfirmed = false;
    const confirmDeadline = Date.now() + 45_000;
    while (Date.now() < confirmDeadline) {
      // Handle "Checks still running — Publish anyway?" confirmation modal if shown
      const publishAnyway = page
        .locator('ytcp-confirmation-dialog #confirm-button, ytcp-button#publish-button, button:has-text("Publish anyway")')
        .first();
      if (await publishAnyway.isVisible({ timeout: 500 }).catch(() => false)) {
        await publishAnyway.click().catch(() => {});
        await new Promise((r) => setTimeout(r, 1200));
      }

      // Check for real YouTube Studio publish/save confirmation modal
      const shareDialog = page
        .locator(
          'ytcp-video-share-dialog, #dialog-title:has-text("Video published"), #dialog-title:has-text("Video saved"), #dialog-title:has-text("Video scheduled"), #dialog-title:has-text("Video uploaded"), #dialog-title:has-text("Video processing")'
        )
        .first();
      if (await shareDialog.isVisible({ timeout: 800 }).catch(() => false)) {
        verifiedConfirmed = true;
        if (!videoUrl) videoUrl = await readVideoUrl();
        break;
      }

      // Or the upload wizard dialog itself closed cleanly after saving
      const wizardVisible = await doneBtn.isVisible({ timeout: 500 }).catch(() => false);
      if (!wizardVisible) {
        verifiedConfirmed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }

    if (!verifiedConfirmed) {
      throw new Error('Clicked Save/Publish in YouTube Studio, but confirmation dialog did not appear within 45s.');
    }

    // Give YouTube Studio 1.5s to finish background telemetry/save before graceful CDP close
    await new Promise((r) => setTimeout(r, 1500));

    const idMatch = videoUrl?.match(/(?:youtu\.be\/|v=|shorts\/)([A-Za-z0-9_-]{6,})/);
    const videoId = idMatch?.[1];
    const studioUrl = videoId ? `https://studio.youtube.com/video/${videoId}/edit` : undefined;

    logEvent(
      'success',
      'youtube',
      'upload_complete',
      `Published "${input.title}" via YouTube Studio (${privacy})${thumbnailUploaded ? ' + thumbnail' : ''}${videoUrl ? `: ${videoUrl}` : ''}.`,
      {
        accountId: account.id,
        videoId,
        url: videoUrl,
        privacy,
        thumbnailUploaded,
        verifiedConfirmed,
      }
    );

    return {
      accountId: account.id,
      channelTitle: account.displayName,
      videoId,
      url: videoUrl,
      studioUrl,
      privacyStatus: privacy,
      thumbnailUploaded,
      thumbnailWarning,
      warnings: warnings.length > 0 ? warnings : undefined,
      verifiedConfirmed,
      method: 'browser_session',
    };
  } catch (err) {
    const diag = await captureUploadDiagnostic(launched.page, 'youtube', stage);
    const baseMsg = err instanceof Error ? err.message : String(err);
    const parts = [diag.detectedBlocker || baseMsg];
    if (diag.detectedBlocker && diag.detectedBlocker !== baseMsg) parts.push(`Detail (${stage}): ${baseMsg}`);
    parts.push(`URL: ${diag.pageUrl}`);
    if (diag.screenshotPath) parts.push(`Diagnostic screenshot: ${diag.screenshotPath}`);
    const fullMsg = parts.join(' | ');
    logEvent('error', 'youtube', 'upload_failed', fullMsg, { accountId: account.id, stage, screenshotPath: diag.screenshotPath });
    throw new Error(fullMsg);
  } finally {
    cleanupThumb();
    await launched.close();
  }
}

export async function uploadTikTokViaBrowser(input: {
  accountId?: string;
  filePath: string;
  mode?: 'inbox_draft' | 'direct_post';
  title?: string;
  privacyLevel?: string;
  disableComment?: boolean;
  disableDuet?: boolean;
  disableStitch?: boolean;
  thumbnailPath?: string;
}): Promise<{
  accountId: string;
  accountName: string;
  mode: 'inbox_draft' | 'direct_post';
  status: string;
  coverUploaded: boolean;
  coverWarning?: string;
  warnings?: string[];
  verifiedConfirmed: boolean;
  method: 'browser_session';
}> {
  const account = resolveAccount('tiktok', input.accountId);
  if (!account.aiPostingEnabled) {
    throw new Error(
      `AI posting is disabled for "${account.displayName}". Enable "AI posting" in the Management tab.`
    );
  }
  if (!account.profileDir || !fs.existsSync(account.profileDir)) {
    throw new Error(`Saved browser session missing for "${account.displayName}". Sign in again in Management.`);
  }

  const preflight = await preflightUploadMedia(input.filePath, 'tiktok');
  const filePath = preflight.resolvedPath;
  const warnings = [...preflight.warnings];

  const settings = getSettings();
  const mode = input.mode ?? settings.tiktokDefaultMode;

  logEvent('info', 'tiktok', 'upload_start', `Opening TikTok Studio to upload (${mode === 'direct_post' ? 'post' : 'draft'}) to ${account.displayName}...`, {
    accountId: account.id,
    mode,
    filePath,
  });

  const launched = await launchProfileBrowser(account.profileDir, 'https://www.tiktok.com/tiktokstudio/upload');
  let stage = 'open_studio';
  let cleanupCover = () => {};
  try {
    const page = launched.page;
    await page.waitForLoadState('domcontentloaded', { timeout: 30_000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 3000));

    if (page.url().includes('/login')) {
      throw new Error(
        `Your TikTok session for "${account.displayName}" needs sign-in again. Click "Sign in again" in YouAndTik Management.`
      );
    }

    await dismissStudioPopups(page, 'tiktok');

    // 1. Locate upload input (supports both direct TikTok Studio page AND embedded iframe)
    stage = 'attach_file';
    const { surface, fileInput } = await findTikTokUploadSurface(page);
    await fileInput.setInputFiles(filePath);
    logEvent('info', 'tiktok', 'upload_file_selected', `Attached ${path.basename(filePath)} in TikTok Studio.`);

    // 2. Wait for caption editor & fill caption cleanly
    stage = 'fill_caption';
    const captionBox = surface
      .locator(
        'div.public-DraftEditor-content, div[contenteditable="true"][role="textbox"], .caption-editor [contenteditable="true"], div[contenteditable="true"]'
      )
      .first();
    await captionBox.waitFor({ state: 'visible', timeout: 60_000 });
    await dismissStudioPopups(surface, 'tiktok');

    if (input.title) {
      await fillContentEditable(page, captionBox, input.title.slice(0, 2200));
    }

    // 3. Optional custom cover image upload inside TikTok Studio
    stage = 'upload_cover';
    let coverUploaded = false;
    let coverWarning: string | undefined;
    if (input.thumbnailPath) {
      try {
        const prepared = await prepareUploadThumbnail(input.thumbnailPath, 5_000_000);
        cleanupCover = prepared.cleanup;
        const editCoverBtn = surface
          .locator('div:text-is("Edit cover"), button:has-text("Edit cover"), [data-e2e="edit_cover_button"]')
          .first();
        if (await editCoverBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
          await editCoverBtn.click();
          await new Promise((r) => setTimeout(r, 900));
          const uploadTab = surface
            .locator('div:text-is("Upload cover"), button:has-text("Upload cover"), [role="tab"]:has-text("Upload cover")')
            .first();
          if (await uploadTab.isVisible({ timeout: 3500 }).catch(() => false)) {
            await uploadTab.click();
            await new Promise((r) => setTimeout(r, 500));
          }
          const imgInput = surface.locator('input[type="file"][accept*="image"]').first();
          await imgInput.waitFor({ state: 'attached', timeout: 6000 });
          await imgInput.setInputFiles(prepared.path);
          await new Promise((r) => setTimeout(r, 1500));
          const confirmBtn = surface.locator('button:text-is("Confirm"), button:text-is("Save")').first();
          if (await confirmBtn.isVisible({ timeout: 4000 }).catch(() => false)) {
            await confirmBtn.click();
            await new Promise((r) => setTimeout(r, 900));
          }
          coverUploaded = true;
          logEvent('info', 'tiktok', 'thumbnail_attached', `Uploaded custom cover ${path.basename(input.thumbnailPath)} in TikTok Studio.`);
        } else {
          coverWarning = 'TikTok Studio "Edit cover" button was not found on this page version.';
        }
      } catch (err) {
        coverWarning = `Could not upload custom cover: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    // 4. Select privacy dropdown option when direct posting with explicit privacyLevel
    stage = 'select_privacy';
    if (mode === 'direct_post' && input.privacyLevel) {
      const labelMap: Record<string, string> = {
        SELF_ONLY: 'Only you',
        MUTUAL_FOLLOW_FRIENDS: 'Friends',
        FOLLOWER_OF_CREATOR: 'Followers',
        PUBLIC_TO_EVERYONE: 'Everyone',
      };
      const targetLabel = labelMap[input.privacyLevel];
      if (targetLabel) {
        const dropdown = surface
          .locator('[data-e2e="video_visibility_container"] button, [data-e2e="video_visibility_container"] [role="combobox"], .select-trigger, [role="combobox"]')
          .first();
        if (await dropdown.isVisible({ timeout: 4000 }).catch(() => false)) {
          await dropdown.scrollIntoViewIfNeeded().catch(() => {});
          await dropdown.click();
          await new Promise((r) => setTimeout(r, 400));
          const opt = surface
            .locator(`[role="option"]:has-text("${targetLabel}"), li:has-text("${targetLabel}"), div[role="menuitem"]:has-text("${targetLabel}")`)
            .first();
          if (await opt.isVisible({ timeout: 3000 }).catch(() => false)) {
            await opt.click();
          }
        }
      }
    }

    // 5. Optional comment/duet/stitch toggles
    const togglePairs: Array<[boolean | undefined, string]> = [
      [input.disableComment, 'Comment'],
      [input.disableDuet, 'Duet'],
      [input.disableStitch, 'Stitch'],
    ];
    for (const [shouldDisable, label] of togglePairs) {
      if (!shouldDisable) continue;
      try {
        const cb = surface.locator(`label:has-text("${label}") input[type="checkbox"]`).first();
        if ((await cb.count().catch(() => 0)) > 0 && (await cb.isChecked().catch(() => false))) {
          await cb.uncheck().catch(async () => {
            await surface.locator(`label:has-text("${label}")`).first().click();
          });
        }
      } catch {
        // non-fatal
      }
    }

    // 6. Wait for upload completion AND Post / Save draft button to be genuinely enabled!
    stage = 'wait_upload_and_submit';
    const actionBtn =
      mode === 'inbox_draft'
        ? surface.locator('button[data-e2e="save_draft_button"], button:text-is("Save draft"), div[role="button"]:text-is("Save draft")').first()
        : surface.locator('button[data-e2e="post_video_button"], .btn-post button, button:text-is("Post"), div[role="button"]:text-is("Post")').first();

    await actionBtn.waitFor({ state: 'visible', timeout: 45_000 });
    await actionBtn.scrollIntoViewIfNeeded().catch(() => {});

    const enableDeadline = Date.now() + 240_000;
    while (Date.now() < enableDeadline) {
      const disabled = await isCustomControlDisabled(actionBtn);
      const uploadingText = await surface
        .locator('text=/Uploading\\s+\\d+%/i')
        .first()
        .isVisible({ timeout: 300 })
        .catch(() => false);
      if (!disabled && !uploadingText) break;
      await new Promise((r) => setTimeout(r, 2000));
    }

    if (await isCustomControlDisabled(actionBtn)) {
      throw new Error(`TikTok Studio "${mode === 'inbox_draft' ? 'Save draft' : 'Post'}" button stayed disabled after upload wait.`);
    }

    await actionBtn.click();

    // 7. Handle TikTok Studio's 2025/2026 "Continue to post?" / "Post now" confirmation modal AND verify completion!
    stage = 'confirm_publish';
    let verifiedConfirmed = false;
    const confirmDeadline = Date.now() + 45_000;
    while (Date.now() < confirmDeadline) {
      const confirmModalBtn = surface
        .locator(
          'button:text-is("Post now"), button:text-is("Continue to post"), button:text-is("Confirm"), button:text-is("Publish"), [data-e2e="confirm_post_button"]'
        )
        .first();
      if (await confirmModalBtn.isVisible({ timeout: 600 }).catch(() => false)) {
        await confirmModalBtn.click().catch(() => {});
        await new Promise((r) => setTimeout(r, 1200));
      }

      const curUrl = page.url();
      if (!curUrl.includes('/upload') && (curUrl.includes('/content') || curUrl.includes('/manage') || curUrl.includes('/tiktokstudio'))) {
        verifiedConfirmed = true;
        break;
      }

      const successBanner = surface
        .locator(
          'div:has-text("Your video has been uploaded"), div:has-text("Your video is being uploaded"), div:has-text("Manage your posts"), div:has-text("saved to drafts"), div:has-text("Draft saved"), button:has-text("Manage your posts")'
        )
        .first();
      if (await successBanner.isVisible({ timeout: 700 }).catch(() => false)) {
        verifiedConfirmed = true;
        break;
      }

      await new Promise((r) => setTimeout(r, 1000));
    }

    if (!verifiedConfirmed) {
      throw new Error(
        `Clicked "${mode === 'inbox_draft' ? 'Save draft' : 'Post'}" in TikTok Studio, but no publish/draft confirmation appeared within 45s (TikTok may have shown a CAPTCHA or content-check dialog).`
      );
    }

    // Wait 1.5s for request commit before graceful CDP close
    await new Promise((r) => setTimeout(r, 1500));

    const status = mode === 'inbox_draft' ? 'SAVED_AS_DRAFT' : 'POSTED';
    logEvent('success', 'tiktok', 'upload_complete', `Uploaded video to TikTok Studio (${status}).`, {
      accountId: account.id,
      mode,
      status,
      verifiedConfirmed,
    });

    return {
      accountId: account.id,
      accountName: account.displayName,
      mode,
      status,
      coverUploaded,
      coverWarning,
      warnings: warnings.length > 0 ? warnings : undefined,
      verifiedConfirmed,
      method: 'browser_session',
    };
  } catch (err) {
    const diag = await captureUploadDiagnostic(launched.page, 'tiktok', stage);
    const baseMsg = err instanceof Error ? err.message : String(err);
    const parts = [diag.detectedBlocker || baseMsg];
    if (diag.detectedBlocker && diag.detectedBlocker !== baseMsg) parts.push(`Detail (${stage}): ${baseMsg}`);
    parts.push(`URL: ${diag.pageUrl}`);
    if (diag.screenshotPath) parts.push(`Diagnostic screenshot: ${diag.screenshotPath}`);
    const fullMsg = parts.join(' | ');
    logEvent('error', 'tiktok', 'upload_failed', fullMsg, { accountId: account.id, stage, screenshotPath: diag.screenshotPath });
    throw new Error(fullMsg);
  } finally {
    cleanupCover();
    await launched.close();
  }
}
