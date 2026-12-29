import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { logEvent } from './store.js';

export const GITHUB_REPO = 'devresu/YouAndTik';
export const RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
export const RELEASES_HTML_URL = `https://github.com/${GITHUB_REPO}/releases/latest`;

const CHECK_CACHE_MS = 15 * 60 * 1000;
const ALLOWED_DOWNLOAD_PREFIX = `/${GITHUB_REPO}/releases/download/`;

export interface UpdateAssetInfo {
  name: string;
  downloadUrl: string;
  sizeBytes: number;
  sha256?: string;
}

export interface UpdateCheckResult {
  repo: string;
  currentVersion: string;
  latestTag?: string;
  latestVersion?: string;
  matches: boolean;
  updateAvailable: boolean;
  isAhead: boolean;
  releaseName?: string;
  releaseNotes?: string;
  releaseUrl: string;
  publishedAt?: string;
  asset?: UpdateAssetInfo;
  checkedAt: string;
  error?: string;
}

export interface UpdateDownloadState {
  phase: 'idle' | 'downloading' | 'verifying' | 'ready' | 'launched' | 'error';
  targetVersion?: string;
  assetName?: string;
  bytesDownloaded: number;
  totalBytes: number;
  percent: number;
  installerPath?: string;
  error?: string;
  shouldQuitApp: boolean;
}

interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
  size?: number;
  digest?: string | null;
}

interface GitHubReleaseResponse {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  published_at?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubReleaseAsset[];
}

export function getCurrentAppVersion(): string {
  const fromEnv = (process.env.YOUANDTIK_APP_VERSION || '').trim();
  if (fromEnv) return fromEnv.replace(/^v/i, '');

  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(here, '../../package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
      if (pkg.version) return pkg.version.trim().replace(/^v/i, '');
    }
  } catch {
    // fallback below
  }
  return '0.0.0';
}

export function parseSemver(raw: string): [number, number, number] | null {
  const cleaned = raw.trim().replace(/^v/i, '').split(/[-+]/)[0];
  const m = cleaned.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function isAllowedAssetUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && u.hostname === 'github.com' && u.pathname.startsWith(ALLOWED_DOWNLOAD_PREFIX);
  } catch {
    return false;
  }
}

function pickInstallerAsset(assets: GitHubReleaseAsset[] | undefined): UpdateAssetInfo | undefined {
  if (!Array.isArray(assets) || assets.length === 0) return undefined;
  const exes = assets.filter(
    (a): a is GitHubReleaseAsset & { name: string; browser_download_url: string } =>
      typeof a.name === 'string' &&
      a.name.toLowerCase().endsWith('.exe') &&
      typeof a.browser_download_url === 'string' &&
      isAllowedAssetUrl(a.browser_download_url)
  );
  if (exes.length === 0) return undefined;

  const preferred =
    exes.find((a) => /setup\.exe$/i.test(a.name) && /x64/i.test(a.name)) ||
    exes.find((a) => /setup\.exe$/i.test(a.name)) ||
    exes[0];

  const sha256 =
    typeof preferred.digest === 'string' && /^sha256:[0-9a-f]{64}$/i.test(preferred.digest)
      ? preferred.digest.slice(7).toLowerCase()
      : undefined;

  return {
    name: path.basename(preferred.name),
    downloadUrl: preferred.browser_download_url,
    sizeBytes: typeof preferred.size === 'number' && preferred.size > 0 ? preferred.size : 0,
    sha256,
  };
}

let cachedCheck: { result: UpdateCheckResult; at: number } | null = null;
let downloadState: UpdateDownloadState = {
  phase: 'idle',
  bytesDownloaded: 0,
  totalBytes: 0,
  percent: 0,
  shouldQuitApp: false,
};
let activeInstallPromise: Promise<void> | null = null;

export function getUpdateDownloadState(): UpdateDownloadState {
  return { ...downloadState };
}

export async function checkForUpdates(options?: {
  force?: boolean;
  currentVersion?: string;
}): Promise<UpdateCheckResult> {
  const currentVersion = (options?.currentVersion || getCurrentAppVersion()).replace(/^v/i, '');
  const useCache = !options?.force && !options?.currentVersion;

  if (useCache && cachedCheck && Date.now() - cachedCheck.at < CHECK_CACHE_MS) {
    return cachedCheck.result;
  }

  const checkedAt = new Date().toISOString();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    let res: Response;
    try {
      res = await fetch(RELEASES_API_URL, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `YouAndTik-Desktop/${currentVersion}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      let msg = `GitHub returned HTTP ${res.status}`;
      if (res.status === 404) msg = 'No published GitHub release found yet.';
      else if (res.status === 403 || res.status === 429) msg = 'GitHub API rate limit reached. Try again later.';
      const result: UpdateCheckResult = {
        repo: GITHUB_REPO,
        currentVersion,
        matches: false,
        updateAvailable: false,
        isAhead: false,
        releaseUrl: RELEASES_HTML_URL,
        checkedAt,
        error: msg,
      };
      return result;
    }

    const data = (await res.json()) as GitHubReleaseResponse;
    const latestTag = (data.tag_name || '').trim();
    const latestVersion = latestTag.replace(/^v/i, '');
    if (!latestVersion) {
      throw new Error('Latest GitHub release is missing a tag version.');
    }

    const cmp = compareSemver(latestVersion, currentVersion);
    const matches = cmp === 0 || latestVersion === currentVersion;
    const updateAvailable = cmp !== null ? cmp > 0 : false;
    const isAhead = cmp !== null ? cmp < 0 : false;
    const asset = pickInstallerAsset(data.assets);
    const notesRaw = typeof data.body === 'string' ? data.body.trim() : '';

    const result: UpdateCheckResult = {
      repo: GITHUB_REPO,
      currentVersion,
      latestTag,
      latestVersion,
      matches,
      updateAvailable,
      isAhead,
      releaseName: (data.name || latestTag).trim(),
      releaseNotes: notesRaw.length > 1500 ? `${notesRaw.slice(0, 1500)}\n...` : notesRaw,
      releaseUrl:
        typeof data.html_url === 'string' && data.html_url.startsWith('https://github.com/')
          ? data.html_url
          : RELEASES_HTML_URL,
      publishedAt: data.published_at,
      asset,
      checkedAt,
    };

    if (!options?.currentVersion) {
      cachedCheck = { result, at: Date.now() };
    }

    if (updateAvailable) {
      logEvent('info', 'system', 'update_available', `Update available: v${currentVersion} -> ${latestTag}.`, {
        currentVersion,
        latestVersion,
        assetName: asset?.name,
      });
    } else if (options?.force) {
      logEvent(
        'info',
        'system',
        'update_checked',
        matches
          ? `YouAndTik v${currentVersion} is up to date.`
          : `Running v${currentVersion} (latest GitHub release is ${latestTag}).`,
        { currentVersion, latestVersion, isAhead }
      );
    }

    return result;
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const msg =
      rawMsg.toLowerCase().includes('abort') ? 'Timed out checking GitHub releases.' : `Could not check for updates: ${rawMsg}`;
    if (options?.force) {
      logEvent('warn', 'system', 'update_check_failed', msg);
    }
    return {
      repo: GITHUB_REPO,
      currentVersion,
      matches: false,
      updateAvailable: false,
      isAhead: false,
      releaseUrl: RELEASES_HTML_URL,
      checkedAt,
      error: msg,
    };
  }
}

async function computeSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    stream.on('error', reject);
  });
}

function launchInstallerFallback(installerPath: string): void {
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const child = spawn(comspec, ['/C', 'start', '""', installerPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    return;
  }

  const child = spawn(installerPath, [], { detached: true, stdio: 'ignore' });
  child.unref();
}

export async function startUpdateInstall(): Promise<UpdateDownloadState> {
  if (activeInstallPromise) {
    return getUpdateDownloadState();
  }

  const check = await checkForUpdates({ force: true });
  if (check.error) {
    downloadState = {
      phase: 'error',
      bytesDownloaded: 0,
      totalBytes: 0,
      percent: 0,
      error: check.error,
      shouldQuitApp: false,
    };
    return getUpdateDownloadState();
  }
  if (!check.updateAvailable) {
    downloadState = {
      phase: 'error',
      targetVersion: check.latestVersion,
      bytesDownloaded: 0,
      totalBytes: 0,
      percent: 0,
      error: check.isAhead
        ? `Current build (v${check.currentVersion}) is already newer than GitHub release ${check.latestTag}.`
        : `YouAndTik v${check.currentVersion} is already up to date.`,
      shouldQuitApp: false,
    };
    return getUpdateDownloadState();
  }
  if (!check.asset || !isAllowedAssetUrl(check.asset.downloadUrl)) {
    downloadState = {
      phase: 'error',
      targetVersion: check.latestVersion,
      bytesDownloaded: 0,
      totalBytes: 0,
      percent: 0,
      error: `Release ${check.latestTag} does not include a Windows installer (.exe). Download manually from GitHub Releases.`,
      shouldQuitApp: false,
    };
    return getUpdateDownloadState();
  }

  const asset = check.asset;
  const safeName = path.basename(asset.name).replace(/[^a-zA-Z0-9._-]/g, '_');
  const stem = safeName.replace(/\.exe$/i, '');
  // Unique temp filename prevents EBUSY/EPERM collisions if a previous installer is still open or scanned by AV
  const destPath = path.join(os.tmpdir(), `YouAndTik-update-${stem}-${Date.now()}.exe`);

  downloadState = {
    phase: 'downloading',
    targetVersion: check.latestVersion,
    assetName: asset.name,
    bytesDownloaded: 0,
    totalBytes: asset.sizeBytes,
    percent: 0,
    installerPath: destPath,
    shouldQuitApp: false,
  };

  logEvent('info', 'system', 'update_download_start', `Downloading ${asset.name} (${check.latestTag})...`, {
    assetName: asset.name,
    sizeBytes: asset.sizeBytes,
  });

  activeInstallPromise = (async () => {
    const controller = new AbortController();
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => controller.abort(), 45_000);
    };
    resetStallTimer();
    try {
      const res = await fetch(asset.downloadUrl, {
        headers: {
          'User-Agent': `YouAndTik-Desktop/${check.currentVersion}`,
        },
        redirect: 'follow',
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`Download failed (HTTP ${res.status}).`);
      }

      const contentLen = Number(res.headers.get('content-length') || '0');
      if (contentLen > 0) downloadState.totalBytes = contentLen;

      const out = fs.createWriteStream(destPath);
      const readable = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>);
      readable.on('data', (chunk: Buffer) => {
        resetStallTimer();
        downloadState.bytesDownloaded += chunk.length;
        if (downloadState.totalBytes > 0) {
          downloadState.percent = Math.min(99, Math.round((downloadState.bytesDownloaded / downloadState.totalBytes) * 100));
        }
      });

      await pipeline(readable, out);
      if (stallTimer) clearTimeout(stallTimer);

      downloadState.phase = 'verifying';
      const stat = fs.statSync(destPath);
      if (asset.sizeBytes > 0 && stat.size !== asset.sizeBytes) {
        throw new Error(`Downloaded installer size mismatch (${stat.size} vs expected ${asset.sizeBytes} bytes).`);
      }

      if (asset.sha256) {
        const actualHash = await computeSha256(destPath);
        if (actualHash !== asset.sha256) {
          throw new Error('Downloaded installer SHA-256 verification failed.');
        }
      }

      downloadState.percent = 100;
      const runningInsideTauri = Boolean(process.env.YOUANDTIK_BRIDGE_TOKEN);
      if (runningInsideTauri) {
        // Hand off verified installer to Rust (`launch_update_installer`) so Rust cleanly kills bridge,
        // unlocks Program Files\YouAndTik, spawns the visible NSIS installer detached, and exits!
        downloadState.phase = 'ready';
        downloadState.shouldQuitApp = true;
      } else {
        downloadState.phase = 'launched';
        downloadState.shouldQuitApp = true;
        launchInstallerFallback(destPath);
      }

      logEvent('success', 'system', 'update_ready', `Verified ${asset.name}; ready to launch installer...`, {
        installerPath: destPath,
        sha256Verified: Boolean(asset.sha256),
      });
    } catch (err) {
      if (stallTimer) clearTimeout(stallTimer);
      if (fs.existsSync(destPath)) {
        try {
          fs.unlinkSync(destPath);
        } catch {
          // ignore
        }
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const msg = rawMsg.toLowerCase().includes('abort') ? 'Update download stalled or timed out. Click Retry.' : rawMsg;
      downloadState = {
        ...downloadState,
        phase: 'error',
        error: msg,
        shouldQuitApp: false,
      };
      logEvent('error', 'system', 'update_failed', `Update failed: ${msg}`);
    } finally {
      activeInstallPromise = null;
    }
  })();

  return getUpdateDownloadState();
}
