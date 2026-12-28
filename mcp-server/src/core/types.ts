export type Platform = 'youtube' | 'tiktok';
export type AuthType = 'browser_session' | 'oauth';

export interface StoredTokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number; // epoch ms
  scope: string;
  tokenType?: string;
}

export interface EncryptedPayload {
  iv: string;
  tag: string;
  data: string;
}

export interface AccountRecord {
  id: string;
  platform: Platform;
  authType?: AuthType; // defaults to 'oauth' for legacy records
  profileDir?: string; // isolated Chromium user-data dir for browser_session accounts
  platformAccountId: string;
  displayName: string;
  handle?: string;
  avatarUrl?: string;
  profileUrl?: string;
  stats?: {
    followersOrSubscribers?: number;
    videoCount?: number;
    viewCount?: number;
  };
  connectedAt: string;
  lastCheckedAt?: string;
  lastError?: string;
  scopes: string[];
  aiPostingEnabled: boolean;
  isDefault: boolean;
  expiresAt: number;
  hasRefreshToken: boolean;
  tokensEnc?: EncryptedPayload;
}

export interface PublicAccount {
  id: string;
  platform: Platform;
  authType: AuthType;
  platformAccountId: string;
  displayName: string;
  handle?: string;
  avatarUrl?: string;
  profileUrl?: string;
  stats?: {
    followersOrSubscribers?: number;
    videoCount?: number;
    viewCount?: number;
  };
  connectedAt: string;
  lastCheckedAt?: string;
  lastError?: string;
  scopes: string[];
  aiPostingEnabled: boolean;
  isDefault: boolean;
  expiresAt: number;
  hasRefreshToken: boolean;
  tokenStatus: 'valid' | 'expiring_soon' | 'expired' | 'signed_in' | 'needs_login';
}

export interface AppSettings {
  youtubeDefaultPrivacy: 'private' | 'unlisted' | 'public';
  tiktokDefaultMode: 'inbox_draft' | 'direct_post';
  tiktokDefaultPrivacy:
    | 'SELF_ONLY'
    | 'MUTUAL_FOLLOW_FRIENDS'
    | 'FOLLOWER_OF_CREATOR'
    | 'PUBLIC_TO_EVERYONE';
  outputDirectory: string;
  requireSafeDefaultPrivacy: boolean;
}

export type EventLevel = 'info' | 'success' | 'warn' | 'error';
export type EventSource =
  | 'mcp'
  | 'bridge'
  | 'oauth'
  | 'browser'
  | 'video'
  | 'audio'
  | 'vfx'
  | 'record'
  | 'youtube'
  | 'tiktok'
  | 'system';

export interface ActivityEvent {
  id: string;
  timestamp: string;
  level: EventLevel;
  source: EventSource;
  action: string;
  message: string;
  metadata?: Record<string, unknown>;
}

export interface OAuthAppConfig {
  youtubeClientId: string;
  youtubeClientSecret: string;
  youtubeRedirectUri: string;
  tiktokClientKey: string;
  tiktokClientSecret: string;
  tiktokRedirectUri: string;
}

export interface OAuthConfigStatus {
  youtubeConfigured: boolean;
  youtubeHasSecret: boolean;
  youtubeRedirectUri: string;
  youtubeClientIdPreview?: string;
  tiktokConfigured: boolean;
  tiktokHasSecret: boolean;
  tiktokRedirectUri: string;
  tiktokClientKeyPreview?: string;
  envFilePath: string;
}
