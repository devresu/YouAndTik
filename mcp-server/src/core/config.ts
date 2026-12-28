import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import type { OAuthAppConfig, OAuthConfigStatus } from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Resolves the workspace root containing `mcp-server/`.
 * Compiled file sits at `<root>/mcp-server/dist/core/config.js`.
 */
export function getProjectRoot(): string {
  return path.resolve(__dirname, '..', '..', '..');
}

export function getMcpEntryPath(): string {
  return path.resolve(__dirname, '..', 'index.js');
}

export function getDataDir(): string {
  const override = process.env.YOUANDTIK_DATA_DIR?.trim();
  if (override) {
    fs.mkdirSync(override, { recursive: true });
    return override;
  }

  let base: string;
  if (process.platform === 'win32') {
    base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  } else if (process.platform === 'darwin') {
    base = path.join(os.homedir(), 'Library', 'Application Support');
  } else {
    base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  }

  const dir = path.join(base, 'YouAndTik');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getDefaultVideoDir(): string {
  const override = process.env.YOUANDTIK_VIDEO_DIR?.trim();
  if (override) {
    fs.mkdirSync(override, { recursive: true });
    return override;
  }
  const dir = path.join(os.homedir(), 'Videos', 'YouAndTik');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getProjectEnvPath(): string {
  return path.join(getProjectRoot(), '.env');
}

export function getUserEnvPath(): string {
  return path.join(getDataDir(), '.env');
}

/**
 * Picks the canonical `.env` file to write credentials to.
 * Prefers the project `.env` if the workspace root exists and is writable,
 * otherwise falls back to `%APPDATA%/YouAndTik/.env`.
 */
export function getWritableEnvPath(): string {
  const projectEnv = getProjectEnvPath();
  if (fs.existsSync(projectEnv)) {
    return projectEnv;
  }
  const projectRoot = getProjectRoot();
  if (fs.existsSync(path.join(projectRoot, '.env.example'))) {
    return projectEnv;
  }
  return getUserEnvPath();
}

export function loadEnvFiles(): void {
  // Load user-level .env first, then project .env (project overrides user if set).
  const userEnv = getUserEnvPath();
  if (fs.existsSync(userEnv)) {
    dotenv.config({ path: userEnv, override: true, quiet: true } as dotenv.DotenvConfigOptions);
  }
  const projectEnv = getProjectEnvPath();
  if (fs.existsSync(projectEnv)) {
    dotenv.config({ path: projectEnv, override: true, quiet: true } as dotenv.DotenvConfigOptions);
  }
}

export function getOAuthConfig(): OAuthAppConfig {
  loadEnvFiles();
  return {
    youtubeClientId: (process.env.YOUTUBE_CLIENT_ID ?? '').trim(),
    youtubeClientSecret: (process.env.YOUTUBE_CLIENT_SECRET ?? '').trim(),
    youtubeRedirectUri: (
      process.env.YOUTUBE_REDIRECT_URI ?? 'http://127.0.0.1:43821/oauth/youtube/callback'
    ).trim(),
    tiktokClientKey: (process.env.TIKTOK_CLIENT_KEY ?? '').trim(),
    tiktokClientSecret: (process.env.TIKTOK_CLIENT_SECRET ?? '').trim(),
    tiktokRedirectUri: (
      process.env.TIKTOK_REDIRECT_URI ?? 'http://127.0.0.1:43822/callback/'
    ).trim(),
  };
}

function previewId(value: string): string | undefined {
  if (!value) return undefined;
  if (value.length <= 10) return `${value.slice(0, 3)}***`;
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

export function getOAuthConfigStatus(): OAuthConfigStatus {
  const cfg = getOAuthConfig();
  return {
    youtubeConfigured: cfg.youtubeClientId.length > 0,
    youtubeHasSecret: cfg.youtubeClientSecret.length > 0,
    youtubeRedirectUri: cfg.youtubeRedirectUri,
    youtubeClientIdPreview: previewId(cfg.youtubeClientId),
    tiktokConfigured: cfg.tiktokClientKey.length > 0,
    tiktokHasSecret: cfg.tiktokClientSecret.length > 0,
    tiktokRedirectUri: cfg.tiktokRedirectUri,
    tiktokClientKeyPreview: previewId(cfg.tiktokClientKey),
    envFilePath: getWritableEnvPath(),
  };
}

/**
 * Updates specific KEY=VALUE pairs inside `.env` while preserving comments and other keys.
 * Empty string deletes/clears the value only if explicitly provided as non-undefined.
 */
export function updateEnvValues(updates: Record<string, string | undefined>): OAuthConfigStatus {
  const envPath = getWritableEnvPath();
  let lines: string[] = [];
  if (fs.existsSync(envPath)) {
    lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  } else {
    const examplePath = path.join(getProjectRoot(), '.env.example');
    if (fs.existsSync(examplePath)) {
      lines = fs.readFileSync(examplePath, 'utf8').split(/\r?\n/);
    }
  }

  const remaining = new Map<string, string>();
  for (const [k, v] of Object.entries(updates)) {
    if (v !== undefined) {
      remaining.set(k, v.trim());
    }
  }

  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) return line;
    const key = line.slice(0, eqIdx).trim();
    if (!remaining.has(key)) return line;
    const val = remaining.get(key) ?? '';
    remaining.delete(key);
    process.env[key] = val;
    return `${key}=${formatEnvValue(val)}`;
  });

  for (const [key, val] of remaining.entries()) {
    process.env[key] = val;
    nextLines.push(`${key}=${formatEnvValue(val)}`);
  }

  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  const content = nextLines.join('\n').replace(/\n*$/, '\n');
  fs.writeFileSync(envPath, content, { encoding: 'utf8', mode: 0o600 });

  return getOAuthConfigStatus();
}

function formatEnvValue(val: string): string {
  if (/[\s#"']/.test(val)) {
    return JSON.stringify(val);
  }
  return val;
}

export function getBridgePort(): number {
  const raw = Number(process.env.YOUANDTIK_BRIDGE_PORT ?? '47321');
  if (Number.isInteger(raw) && raw > 1024 && raw < 65535) return raw;
  return 47321;
}
