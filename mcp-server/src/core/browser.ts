import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { getDataDir } from './config.js';
import {
  getAccountById,
  getSettings,
  logEvent,
  patchAccount,
  resolveAccount,
  upsertBrowserAccount,
} from './store.js';
import type { Platform, PublicAccount } from './types.js';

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

async function waitForCdp(port: number, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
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
      'No compatible Chromium browser (Google Chrome, Microsoft Edge, or Brave) was found on this computer.'
    );
  }
  fs.mkdirSync(profileDir, { recursive: true });
  const port = await getFreePort();

  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    `--window-size=${options?.windowSize ?? '1180,820'}`,
    startUrl,
  ];

  const proc = spawn(binary.path, args, {
    stdio: 'ignore',
    windowsHide: false,
  });

  await waitForCdp(port, 20_000);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const existingPages = context.pages();
  const page = existingPages[0] ?? (await context.newPage());

  const close = async () => {
    try {
      await browser.close();
    } catch {
      // ignore
    }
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
  const url = page.url();
  const cookies = await page.context().cookies(['https://www.youtube.com', 'https://studio.youtube.com', 'https://accounts.google.com']);
  const hasAuthCookie = cookies.some((c) => c.name === 'SID' || c.name === 'SAPISID' || c.name === '__Secure-3PAPISID');
  const onStudio = url.startsWith('https://studio.youtube.com');
  const onLogin = url.includes('accounts.google.com') || url.includes('/ServiceLogin');

  if (!hasAuthCookie || onLogin || !onStudio) {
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
  const cookies = await page.context().cookies(['https://www.tiktok.com']);
  const hasSession = cookies.some((c) => c.name === 'sessionid' || c.name === 'sessionid_ss' || c.name === 'sid_tt');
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
      return {
        handle: handleMatch?.[1],
        img,
        nameEl,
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

export async function uploadYouTubeViaBrowser(input: {
  accountId?: string;
  filePath: string;
  title: string;
  description?: string;
  tags?: string[];
  thumbnailPath?: string;
  privacyStatus?: 'private' | 'unlisted' | 'public';
  madeForKids?: boolean;
}): Promise<{
  accountId: string;
  channelTitle: string;
  videoId?: string;
  url?: string;
  privacyStatus: string;
  thumbnailUploaded: boolean;
  thumbnailWarning?: string;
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

  const filePath = path.resolve(input.filePath);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Video file not found: ${filePath}`);
  }

  const settings = getSettings();
  const privacy = input.privacyStatus ?? settings.youtubeDefaultPrivacy;

  logEvent('info', 'youtube', 'upload_start', `Opening YouTube Studio to upload "${input.title}" to ${account.displayName}...`, {
    accountId: account.id,
    privacy,
    filePath,
  });

  const launched = await launchProfileBrowser(account.profileDir, 'https://studio.youtube.com');
  try {
    const page = launched.page;
    await page.waitForLoadState('domcontentloaded', { timeout: 30_000 });
    await new Promise((r) => setTimeout(r, 2500));

    if (page.url().includes('accounts.google.com')) {
      throw new Error(
        `Your Google session for "${account.displayName}" needs sign-in again. Click "Sign in again" in YouAndTik Management.`
      );
    }

    // Open Create -> Upload videos if file input isn't visible yet
    const uploadIcon = page.locator('#upload-icon, ytcp-button#create-icon, button[aria-label="Create"]').first();
    await uploadIcon.waitFor({ state: 'visible', timeout: 25_000 });
    await uploadIcon.click();

    const uploadMenuItem = page.locator('tp-yt-paper-item:has-text("Upload videos"), #text-item-0').first();
    if (await uploadMenuItem.isVisible({ timeout: 4000 }).catch(() => false)) {
      await uploadMenuItem.click();
    }

    // Attach video file
    const fileInput = page.locator('input[type="file"]').first();
    await fileInput.waitFor({ state: 'attached', timeout: 15_000 });
    await fileInput.setInputFiles(filePath);
    logEvent('info', 'youtube', 'upload_file_selected', `Attached ${path.basename(filePath)} in YouTube Studio.`);

    // Wait for metadata dialog title box
    const titleBox = page.locator('#title-textarea #textbox, div#textbox[aria-label*="title" i]').first();
    await titleBox.waitFor({ state: 'visible', timeout: 35_000 });
    await titleBox.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
    await page.keyboard.insertText(input.title.slice(0, 100));

    if (input.description) {
      const descBox = page.locator('#description-textarea #textbox, div#textbox[aria-label*="Tell viewers" i]').first();
      if (await descBox.isVisible({ timeout: 5000 }).catch(() => false)) {
        await descBox.click();
        await page.keyboard.insertText(input.description.slice(0, 5000));
      }
    }

    // Optional custom thumbnail upload right inside YouTube Studio
    let thumbnailUploaded = false;
    let thumbnailWarning: string | undefined;
    if (input.thumbnailPath) {
      const thumbPath = path.resolve(input.thumbnailPath);
      if (!fs.existsSync(thumbPath)) {
        thumbnailWarning = `Thumbnail file not found: ${thumbPath}`;
      } else if (!/\.(png|jpe?g|webp)$/i.test(thumbPath)) {
        thumbnailWarning = 'Thumbnail must be a .png, .jpg, .jpeg, or .webp image.';
      } else {
        try {
          const thumbInput = page
            .locator('ytcp-thumbnail-uploader input[type="file"], #file-loader, input[type="file"][accept*="image"]')
            .first();
          await thumbInput.waitFor({ state: 'attached', timeout: 8000 });
          await thumbInput.setInputFiles(thumbPath);
          await new Promise((r) => setTimeout(r, 1500));
          // Verify whether YouTube Studio showed a verification/error banner
          const verifyPrompt = await page
            .locator('ytcp-dialog:has-text("Verify"), div:has-text("gain access to use custom thumbnails")')
            .first()
            .isVisible({ timeout: 1000 })
            .catch(() => false);
          if (verifyPrompt) {
            thumbnailWarning =
              'YouTube requires phone verification on this channel to attach custom thumbnails.';
            logEvent('warn', 'youtube', 'thumbnail_verify_needed', thumbnailWarning, { accountId: account.id });
          } else {
            thumbnailUploaded = true;
            logEvent('info', 'youtube', 'thumbnail_attached', `Attached thumbnail ${path.basename(thumbPath)} in YouTube Studio.`);
          }
        } catch (err) {
          thumbnailWarning = `Could not attach thumbnail automatically in YouTube Studio: ${err instanceof Error ? err.message : String(err)}`;
          logEvent('warn', 'youtube', 'thumbnail_failed', thumbnailWarning, { accountId: account.id });
        }
      }
    }

    // Audience (Made for kids)
    const kidsName = input.madeForKids
      ? 'VIDEO_MADE_FOR_KIDS_MFK'
      : 'VIDEO_MADE_FOR_KIDS_NOT_MFK';
    const kidsRadio = page.locator(`tp-yt-paper-radio-button[name="${kidsName}"]`).first();
    if (await kidsRadio.isVisible({ timeout: 5000 }).catch(() => false)) {
      await kidsRadio.click();
    }

    // Optional tags under "Show more"
    if (input.tags && input.tags.length > 0) {
      const showMore = page.locator('#toggle-button:has-text("Show more"), ytcp-button:has-text("Show more")').first();
      if (await showMore.isVisible({ timeout: 3000 }).catch(() => false)) {
        await showMore.click();
        const tagInput = page.locator('#tags-container input#text-input, input[aria-label="Tags"]').first();
        if (await tagInput.isVisible({ timeout: 3000 }).catch(() => false)) {
          await tagInput.click();
          await page.keyboard.insertText(input.tags.slice(0, 20).join(', '));
          await page.keyboard.press('Enter');
        }
      }
    }

    // Capture video URL from upload dialog if present
    const linkEl = page.locator('a[href*="youtu.be/"], a[href*="youtube.com/watch"]').first();
    let videoUrl = (await linkEl.getAttribute('href').catch(() => null)) || undefined;

    // Advance Next -> Next -> Next to Visibility step
    const nextBtn = page.locator('#next-button').first();
    for (let i = 0; i < 3; i++) {
      await nextBtn.waitFor({ state: 'visible', timeout: 10_000 });
      await nextBtn.click();
      await new Promise((r) => setTimeout(r, 700));
    }

    // Choose visibility
    const visName = privacy.toUpperCase(); // PRIVATE, UNLISTED, PUBLIC
    const visRadio = page.locator(`tp-yt-paper-radio-button[name="${visName}"]`).first();
    await visRadio.waitFor({ state: 'visible', timeout: 10_000 });
    await visRadio.click();

    if (!videoUrl) {
      videoUrl = (await linkEl.getAttribute('href').catch(() => null)) || undefined;
    }

    // Wait until upload finishes AND Save/Publish button is actually enabled
    const doneBtn = page.locator('#done-button').first();
    await doneBtn.waitFor({ state: 'visible', timeout: 15_000 });
    const waitDeadline = Date.now() + 240_000;
    while (Date.now() < waitDeadline) {
      const statusText = (await page.locator('.progress-label').first().textContent().catch(() => '')) || '';
      const stillUploading = /uploading\s+\d+%/i.test(statusText);
      const enabled = await doneBtn.isEnabled().catch(() => false);
      if (!stillUploading && enabled) break;
      await new Promise((r) => setTimeout(r, 2000));
    }

    await doneBtn.click();
    await new Promise((r) => setTimeout(r, 3500));

    const idMatch = videoUrl?.match(/(?:youtu\.be\/|v=)([A-Za-z0-9_-]{6,})/);
    const videoId = idMatch?.[1];

    logEvent('success', 'youtube', 'upload_complete', `Published "${input.title}" via YouTube Studio (${privacy})${thumbnailUploaded ? ' + thumbnail' : ''}${videoUrl ? `: ${videoUrl}` : ''}.`, {
      accountId: account.id,
      videoId,
      url: videoUrl,
      privacy,
      thumbnailUploaded,
    });

    return {
      accountId: account.id,
      channelTitle: account.displayName,
      videoId,
      url: videoUrl,
      privacyStatus: privacy,
      thumbnailUploaded,
      thumbnailWarning,
      method: 'browser_session',
    };
  } finally {
    await launched.close();
  }
}

export async function uploadTikTokViaBrowser(input: {
  accountId?: string;
  filePath: string;
  mode?: 'inbox_draft' | 'direct_post';
  title?: string;
  privacyLevel?: string;
  thumbnailPath?: string;
}): Promise<{
  accountId: string;
  accountName: string;
  mode: 'inbox_draft' | 'direct_post';
  status: string;
  coverUploaded: boolean;
  coverWarning?: string;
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

  const filePath = path.resolve(input.filePath);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Video file not found: ${filePath}`);
  }

  const settings = getSettings();
  const mode = input.mode ?? settings.tiktokDefaultMode;

  logEvent('info', 'tiktok', 'upload_start', `Opening TikTok Studio to upload (${mode === 'direct_post' ? 'post' : 'draft'}) to ${account.displayName}...`, {
    accountId: account.id,
    mode,
    filePath,
  });

  const launched = await launchProfileBrowser(account.profileDir, 'https://www.tiktok.com/tiktokstudio/upload');
  try {
    const page = launched.page;
    await page.waitForLoadState('domcontentloaded', { timeout: 30_000 });
    await new Promise((r) => setTimeout(r, 3000));

    if (page.url().includes('/login')) {
      throw new Error(
        `Your TikTok session for "${account.displayName}" needs sign-in again. Click "Sign in again" in YouAndTik Management.`
      );
    }

    const fileInput = page.locator('input[type="file"][accept*="video"], input[type="file"]').first();
    await fileInput.waitFor({ state: 'attached', timeout: 25_000 });
    await fileInput.setInputFiles(filePath);
    logEvent('info', 'tiktok', 'upload_file_selected', `Attached ${path.basename(filePath)} in TikTok Studio.`);

    // Wait for caption editor to appear
    const captionBox = page.locator('div[contenteditable="true"]').first();
    await captionBox.waitFor({ state: 'visible', timeout: 60_000 });

    if (input.title) {
      await captionBox.click();
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Backspace');
      await page.keyboard.insertText(input.title.slice(0, 2200));
    }

    // Optional custom cover image upload inside TikTok Studio
    let coverUploaded = false;
    let coverWarning: string | undefined;
    if (input.thumbnailPath) {
      const coverPath = path.resolve(input.thumbnailPath);
      if (!fs.existsSync(coverPath)) {
        coverWarning = `Cover image not found: ${coverPath}`;
      } else if (!/\.(png|jpe?g|webp)$/i.test(coverPath)) {
        coverWarning = 'Cover image must be a .png, .jpg, .jpeg, or .webp image.';
      } else {
        try {
          const editCoverBtn = page.locator('div:text-is("Edit cover"), button:has-text("Edit cover")').first();
          if (await editCoverBtn.isVisible({ timeout: 4000 }).catch(() => false)) {
            await editCoverBtn.click();
            await new Promise((r) => setTimeout(r, 800));
            const uploadTab = page.locator('div:text-is("Upload cover"), button:has-text("Upload cover")').first();
            if (await uploadTab.isVisible({ timeout: 3000 }).catch(() => false)) {
              await uploadTab.click();
            }
            const imgInput = page.locator('input[type="file"][accept*="image"]').first();
            await imgInput.waitFor({ state: 'attached', timeout: 5000 });
            await imgInput.setInputFiles(coverPath);
            await new Promise((r) => setTimeout(r, 1200));
            const confirmBtn = page.locator('button:text-is("Confirm"), button:text-is("Save")').first();
            if (await confirmBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
              await confirmBtn.click();
              await new Promise((r) => setTimeout(r, 800));
            }
            coverUploaded = true;
            logEvent('info', 'tiktok', 'thumbnail_attached', `Uploaded custom cover ${path.basename(coverPath)} in TikTok Studio.`);
          } else {
            coverWarning = 'TikTok Studio "Edit cover" button was not found on this page version.';
          }
        } catch (err) {
          coverWarning = `Could not upload custom cover: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
    }

    // Select privacy dropdown option when direct posting with explicit privacyLevel
    if (mode === 'direct_post' && input.privacyLevel) {
      const labelMap: Record<string, string> = {
        SELF_ONLY: 'Only you',
        MUTUAL_FOLLOW_FRIENDS: 'Friends',
        FOLLOWER_OF_CREATOR: 'Followers',
        PUBLIC_TO_EVERYONE: 'Everyone',
      };
      const targetLabel = labelMap[input.privacyLevel];
      if (targetLabel) {
        const dropdown = page.locator('[data-e2e="video_visibility_container"] button, .select-trigger, [role="combobox"]').first();
        if (await dropdown.isVisible({ timeout: 3000 }).catch(() => false)) {
          await dropdown.click();
          const opt = page.locator(`[role="option"]:has-text("${targetLabel}"), li:has-text("${targetLabel}")`).first();
          if (await opt.isVisible({ timeout: 3000 }).catch(() => false)) {
            await opt.click();
          }
        }
      }
    }

    // Exact text match so "Post" never accidentally matches "Posts" nav item.
    const actionBtn =
      mode === 'inbox_draft'
        ? page.locator('button[data-e2e="save_draft_button"], button:text-is("Save draft")').first()
        : page.locator('button[data-e2e="post_video_button"], button:text-is("Post")').first();

    await actionBtn.waitFor({ state: 'visible', timeout: 30_000 });

    const enableDeadline = Date.now() + 240_000;
    while (Date.now() < enableDeadline) {
      const disabled = await actionBtn.isDisabled().catch(() => true);
      if (!disabled) break;
      await new Promise((r) => setTimeout(r, 2000));
    }

    await actionBtn.click();
    // Wait briefly for confirmation modal / navigation
    await Promise.race([
      page.waitForURL((u) => !u.pathname.includes('/upload'), { timeout: 12_000 }).catch(() => {}),
      page.locator('div:has-text("uploaded"), div:has-text("published"), div:has-text("saved to drafts")').first().waitFor({ state: 'visible', timeout: 12_000 }).catch(() => {}),
      new Promise((r) => setTimeout(r, 5000)),
    ]);

    const status = mode === 'inbox_draft' ? 'SAVED_AS_DRAFT' : 'POSTED';
    logEvent('success', 'tiktok', 'upload_complete', `Uploaded video to TikTok Studio (${status}).`, {
      accountId: account.id,
      mode,
      status,
    });

    return {
      accountId: account.id,
      accountName: account.displayName,
      mode,
      status,
      coverUploaded,
      coverWarning,
      method: 'browser_session',
    };
  } finally {
    await launched.close();
  }
}
