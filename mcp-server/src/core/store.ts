import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDataDir, getDefaultVideoDir } from './config.js';
import type {
  AccountRecord,
  ActivityEvent,
  AppSettings,
  EncryptedPayload,
  EventLevel,
  EventSource,
  Platform,
  PublicAccount,
  StoredTokenSet,
} from './types.js';

const KEY_FILE = '.master.key';
const ACCOUNTS_FILE = 'accounts.json';
const SETTINGS_FILE = 'settings.json';
const EVENTS_FILE = 'events.jsonl';
const LOCK_FILE = '.store.lock';
const MAX_EVENTS = 500;

function getPath(file: string): string {
  return path.join(getDataDir(), file);
}

function getOrCreateMasterKey(): Buffer {
  const keyPath = getPath(KEY_FILE);
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath);
    if (raw.length === 32) return raw;
    const hex = raw.toString('utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(hex)) {
      return Buffer.from(hex, 'hex');
    }
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, key.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  return key;
}

export function encryptTokens(tokens: StoredTokenSet): EncryptedPayload {
  const key = getOrCreateMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(tokens);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  };
}

export function decryptTokens(payload: EncryptedPayload): StoredTokenSet {
  const key = getOrCreateMasterKey();
  const iv = Buffer.from(payload.iv, 'base64');
  const tag = Buffer.from(payload.tag, 'base64');
  const data = Buffer.from(payload.data, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  return JSON.parse(decrypted) as StoredTokenSet;
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

async function withStoreLock<T>(fn: () => Promise<T> | T): Promise<T> {
  const lockPath = getPath(LOCK_FILE);
  const maxAttempts = 50;
  let fd: number | undefined;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, String(process.pid));
      break;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      // Clear stale lock older than 10s
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 10_000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  if (fd === undefined) {
    throw new Error('Timed out acquiring YouAndTik store lock.');
  }
  try {
    return await fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

export function readAccountsRaw(): AccountRecord[] {
  const filePath = getPath(ACCOUNTS_FILE);
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? (parsed as AccountRecord[]) : [];
}

export function toPublicAccount(rec: AccountRecord): PublicAccount {
  const authType = rec.authType ?? 'oauth';
  const now = Date.now();
  let tokenStatus: PublicAccount['tokenStatus'] = 'valid';
  if (authType === 'browser_session') {
    tokenStatus = rec.lastError ? 'needs_login' : 'signed_in';
  } else if (rec.expiresAt <= now) {
    tokenStatus = rec.hasRefreshToken ? 'expiring_soon' : 'expired';
  } else if (rec.expiresAt - now < 10 * 60 * 1000) {
    tokenStatus = 'expiring_soon';
  }

  return {
    id: rec.id,
    platform: rec.platform,
    authType,
    platformAccountId: rec.platformAccountId,
    displayName: rec.displayName,
    handle: rec.handle,
    avatarUrl: rec.avatarUrl,
    profileUrl: rec.profileUrl,
    stats: rec.stats,
    connectedAt: rec.connectedAt,
    lastCheckedAt: rec.lastCheckedAt,
    lastError: rec.lastError,
    scopes: rec.scopes,
    aiPostingEnabled: rec.aiPostingEnabled,
    isDefault: rec.isDefault,
    expiresAt: rec.expiresAt,
    hasRefreshToken: rec.hasRefreshToken,
    tokenStatus,
  };
}

export function listPublicAccounts(platform?: Platform): PublicAccount[] {
  const all = readAccountsRaw();
  const filtered = platform ? all.filter((a) => a.platform === platform) : all;
  return filtered.map(toPublicAccount);
}

export function getAccountById(id: string): AccountRecord | undefined {
  return readAccountsRaw().find((a) => a.id === id);
}

export function resolveAccount(platform: Platform, accountId?: string): AccountRecord {
  const all = readAccountsRaw().filter((a) => a.platform === platform);
  if (all.length === 0) {
    throw new Error(
      `No ${platform === 'youtube' ? 'YouTube' : 'TikTok'} account is connected. Open the YouAndTik desktop app -> Management tab and click ${platform === 'youtube' ? 'YouTube' : 'TikTok'} to connect one.`
    );
  }
  if (accountId) {
    const match = all.find((a) => a.id === accountId);
    if (!match) {
      throw new Error(`No connected ${platform} account found with id "${accountId}".`);
    }
    return match;
  }
  return all.find((a) => a.isDefault) ?? all[0];
}

export async function upsertAccount(
  input: Omit<AccountRecord, 'id' | 'connectedAt' | 'tokensEnc' | 'hasRefreshToken' | 'expiresAt' | 'isDefault' | 'aiPostingEnabled'> & {
    tokens: StoredTokenSet;
    aiPostingEnabled?: boolean;
  }
): Promise<PublicAccount> {
  return withStoreLock(() => {
    const accounts = readAccountsRaw();
    const existingIdx = accounts.findIndex(
      (a) => a.platform === input.platform && a.platformAccountId === input.platformAccountId
    );
    const hasPlatformDefault = accounts.some((a) => a.platform === input.platform && a.isDefault);
    const nowIso = new Date().toISOString();

    let record: AccountRecord;
    if (existingIdx >= 0) {
      const prev = accounts[existingIdx];
      // Preserve previous refresh token if provider didn't return a new one.
      const prevTokens = (() => {
        if (!prev.tokensEnc) return undefined;
        try {
          return decryptTokens(prev.tokensEnc);
        } catch {
          return undefined;
        }
      })();
      const mergedTokens: StoredTokenSet = {
        ...input.tokens,
        refreshToken: input.tokens.refreshToken ?? prevTokens?.refreshToken,
      };
      record = {
        ...prev,
        authType: 'oauth',
        displayName: input.displayName,
        handle: input.handle ?? prev.handle,
        avatarUrl: input.avatarUrl ?? prev.avatarUrl,
        profileUrl: input.profileUrl ?? prev.profileUrl,
        stats: input.stats ?? prev.stats,
        scopes: input.scopes,
        lastCheckedAt: nowIso,
        lastError: undefined,
        expiresAt: mergedTokens.expiresAt,
        hasRefreshToken: Boolean(mergedTokens.refreshToken),
        tokensEnc: encryptTokens(mergedTokens),
        aiPostingEnabled: input.aiPostingEnabled ?? prev.aiPostingEnabled,
      };
      accounts[existingIdx] = record;
    } else {
      record = {
        id: `${input.platform}_${crypto.randomUUID().slice(0, 8)}`,
        platform: input.platform,
        authType: 'oauth',
        platformAccountId: input.platformAccountId,
        displayName: input.displayName,
        handle: input.handle,
        avatarUrl: input.avatarUrl,
        profileUrl: input.profileUrl,
        stats: input.stats,
        connectedAt: nowIso,
        lastCheckedAt: nowIso,
        scopes: input.scopes,
        aiPostingEnabled: input.aiPostingEnabled ?? true,
        isDefault: !hasPlatformDefault,
        expiresAt: input.tokens.expiresAt,
        hasRefreshToken: Boolean(input.tokens.refreshToken),
        tokensEnc: encryptTokens(input.tokens),
      };
      accounts.push(record);
    }

    atomicWriteJson(getPath(ACCOUNTS_FILE), accounts);
    return toPublicAccount(record);
  });
}

export async function upsertBrowserAccount(input: {
  id: string;
  platform: Platform;
  profileDir: string;
  platformAccountId: string;
  displayName: string;
  handle?: string;
  avatarUrl?: string;
  profileUrl?: string;
  aiPostingEnabled?: boolean;
}): Promise<PublicAccount> {
  return withStoreLock(() => {
    const accounts = readAccountsRaw();
    const existingIdx = accounts.findIndex(
      (a) =>
        a.id === input.id ||
        (a.authType === 'browser_session' &&
          a.platform === input.platform &&
          a.platformAccountId === input.platformAccountId)
    );
    const hasPlatformDefault = accounts.some((a) => a.platform === input.platform && a.isDefault);
    const nowIso = new Date().toISOString();

    let record: AccountRecord;
    if (existingIdx >= 0) {
      const prev = accounts[existingIdx];
      record = {
        ...prev,
        authType: 'browser_session',
        profileDir: input.profileDir,
        displayName: input.displayName,
        handle: input.handle ?? prev.handle,
        avatarUrl: input.avatarUrl ?? prev.avatarUrl,
        profileUrl: input.profileUrl ?? prev.profileUrl,
        scopes: input.platform === 'youtube' ? ['studio_session', 'upload'] : ['tiktok_session', 'upload'],
        lastCheckedAt: nowIso,
        lastError: undefined,
        expiresAt: 0,
        hasRefreshToken: false,
        aiPostingEnabled: input.aiPostingEnabled ?? prev.aiPostingEnabled,
      };
      accounts[existingIdx] = record;
    } else {
      record = {
        id: input.id,
        platform: input.platform,
        authType: 'browser_session',
        profileDir: input.profileDir,
        platformAccountId: input.platformAccountId,
        displayName: input.displayName,
        handle: input.handle,
        avatarUrl: input.avatarUrl,
        profileUrl: input.profileUrl,
        connectedAt: nowIso,
        lastCheckedAt: nowIso,
        scopes: input.platform === 'youtube' ? ['studio_session', 'upload'] : ['tiktok_session', 'upload'],
        aiPostingEnabled: input.aiPostingEnabled ?? true,
        isDefault: !hasPlatformDefault,
        expiresAt: 0,
        hasRefreshToken: false,
      };
      accounts.push(record);
    }

    atomicWriteJson(getPath(ACCOUNTS_FILE), accounts);
    return toPublicAccount(record);
  });
}

export async function updateAccountTokens(id: string, tokens: StoredTokenSet): Promise<AccountRecord> {
  return withStoreLock(() => {
    const accounts = readAccountsRaw();
    const idx = accounts.findIndex((a) => a.id === id);
    if (idx === -1) throw new Error(`Account "${id}" not found.`);
    const prev = accounts[idx];
    const prevTokens = (() => {
      if (!prev.tokensEnc) return undefined;
      try {
        return decryptTokens(prev.tokensEnc);
      } catch {
        return undefined;
      }
    })();
    const merged: StoredTokenSet = {
      ...tokens,
      refreshToken: tokens.refreshToken ?? prevTokens?.refreshToken,
    };
    const next: AccountRecord = {
      ...prev,
      expiresAt: merged.expiresAt,
      hasRefreshToken: Boolean(merged.refreshToken),
      scopes: merged.scope ? merged.scope.split(/[\s,]+/).filter(Boolean) : prev.scopes,
      lastCheckedAt: new Date().toISOString(),
      lastError: undefined,
      tokensEnc: encryptTokens(merged),
    };
    accounts[idx] = next;
    atomicWriteJson(getPath(ACCOUNTS_FILE), accounts);
    return next;
  });
}

export async function patchAccount(
  id: string,
  patch: {
    aiPostingEnabled?: boolean;
    isDefault?: boolean;
    lastError?: string | null;
    lastCheckedAt?: string;
    stats?: AccountRecord['stats'];
    displayName?: string;
    handle?: string;
    avatarUrl?: string;
  }
): Promise<PublicAccount> {
  return withStoreLock(() => {
    const accounts = readAccountsRaw();
    const idx = accounts.findIndex((a) => a.id === id);
    if (idx === -1) throw new Error(`Account "${id}" not found.`);
    const target = accounts[idx];
    if (patch.isDefault === true) {
      for (const acc of accounts) {
        if (acc.platform === target.platform) {
          acc.isDefault = acc.id === id;
        }
      }
    } else if (patch.isDefault === false) {
      target.isDefault = false;
    }
    if (typeof patch.aiPostingEnabled === 'boolean') {
      target.aiPostingEnabled = patch.aiPostingEnabled;
    }
    if (patch.lastError === null) {
      target.lastError = undefined;
    } else if (typeof patch.lastError === 'string') {
      target.lastError = patch.lastError;
    }
    if (patch.lastCheckedAt) target.lastCheckedAt = patch.lastCheckedAt;
    if (patch.stats) target.stats = patch.stats;
    if (patch.displayName) target.displayName = patch.displayName;
    if (patch.handle !== undefined) target.handle = patch.handle;
    if (patch.avatarUrl !== undefined) target.avatarUrl = patch.avatarUrl;
    atomicWriteJson(getPath(ACCOUNTS_FILE), accounts);
    return toPublicAccount(target);
  });
}

export async function removeAccount(id: string): Promise<boolean> {
  return withStoreLock(() => {
    const accounts = readAccountsRaw();
    const target = accounts.find((a) => a.id === id);
    if (!target) return false;
    const remaining = accounts.filter((a) => a.id !== id);
    if (target.isDefault) {
      const fallback = remaining.find((a) => a.platform === target.platform);
      if (fallback) fallback.isDefault = true;
    }
    atomicWriteJson(getPath(ACCOUNTS_FILE), remaining);
    if (target.profileDir && fs.existsSync(target.profileDir)) {
      try {
        fs.rmSync(target.profileDir, { recursive: true, force: true });
      } catch {
        // profile may briefly be locked if browser just closed
      }
    }
    return true;
  });
}

export function getDefaultSettings(): AppSettings {
  return {
    youtubeDefaultPrivacy: 'private',
    tiktokDefaultMode: 'inbox_draft',
    tiktokDefaultPrivacy: 'SELF_ONLY',
    outputDirectory: getDefaultVideoDir(),
    requireSafeDefaultPrivacy: true,
  };
}

export function getSettings(): AppSettings {
  const filePath = getPath(SETTINGS_FILE);
  const defaults = getDefaultSettings();
  if (!fs.existsSync(filePath)) return defaults;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<AppSettings>;
    return { ...defaults, ...parsed };
  } catch {
    return defaults;
  }
}

export async function updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  return withStoreLock(() => {
    const current = getSettings();
    const next: AppSettings = { ...current, ...patch };
    atomicWriteJson(getPath(SETTINGS_FILE), next);
    return next;
  });
}

export function logEvent(
  level: EventLevel,
  source: EventSource,
  action: string,
  message: string,
  metadata?: Record<string, unknown>
): ActivityEvent {
  const event: ActivityEvent = {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    level,
    source,
    action,
    message,
    metadata,
  };
  const filePath = getPath(EVENTS_FILE);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify(event)}\n`, { encoding: 'utf8' });
    // Trim periodically when file grows large
    const stat = fs.statSync(filePath);
    if (stat.size > 512 * 1024) {
      const lines = fs
        .readFileSync(filePath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .slice(-MAX_EVENTS);
      fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
    }
  } catch {
    // Logging must never crash MCP tool execution.
  }
  return event;
}

export function readRecentEvents(limit = 150): ActivityEvent[] {
  const filePath = getPath(EVENTS_FILE);
  if (!fs.existsSync(filePath)) return [];
  const lines = fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean);
  const slice = lines.slice(-Math.max(1, Math.min(limit, MAX_EVENTS)));
  const events: ActivityEvent[] = [];
  for (const line of slice) {
    try {
      events.push(JSON.parse(line) as ActivityEvent);
    } catch {
      // skip malformed line
    }
  }
  return events;
}

export function clearEvents(): void {
  const filePath = getPath(EVENTS_FILE);
  if (fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, '', 'utf8');
  }
}

export function getEventsFilePath(): string {
  return getPath(EVENTS_FILE);
}
