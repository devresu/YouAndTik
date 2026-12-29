export type Platform = 'youtube' | 'tiktok';
export type AuthType = 'browser_session' | 'oauth';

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

export interface VideoToolsStatus {
  ffmpegAvailable: boolean;
  ffmpegPath?: string;
  ffmpegSource?: 'system' | 'bundled';
  ffmpegVersion?: string;
  ffprobeAvailable: boolean;
  ffprobePath?: string;
  ffprobeSource?: 'system' | 'bundled';
  outputDirectory: string;
}

export interface AgentConfigs {
  nodeExecutable: string;
  mcpEntryPath: string;
  antigravity: { name: string; configPath: string; json: string };
  claudeDesktop: { name: string; configPath: string; json: string };
  claudeCode: { name: string; command: string; json: string };
}

export interface DetectedBrowser {
  name: string;
  path: string;
  isDefault?: boolean;
}

export interface ActiveRecordingInfo {
  recordingId: string;
  mode: string;
  outputPath: string;
  elapsedSec: number;
  fileSizeBytes: number;
  finished: boolean;
}

export interface BridgeStatus {
  bridgeOnline: boolean;
  appVersion?: string;
  uptimeMs: number;
  pid: number;
  port: number;
  dataDir: string;
  mcpEntryPath: string;
  detectedBrowser: DetectedBrowser | null;
  voiceEngineReady?: boolean;
  activeRecordings?: ActiveRecordingInfo[];
  oauthConfig: OAuthConfigStatus;
  settings: AppSettings;
  videoTools: VideoToolsStatus;
  accounts: PublicAccount[];
  agentConfigs: AgentConfigs;
}

export interface BrowserLoginState {
  sessionId: string;
  platform: Platform;
  browserName: string;
  status: 'waiting' | 'saving' | 'succeeded' | 'failed' | 'cancelled';
  hint: string;
  error?: string;
  account?: PublicAccount;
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

export interface OAuthFlowState {
  flowId: string;
  platform: Platform;
  status: 'pending' | 'exchanging' | 'succeeded' | 'failed' | 'cancelled';
  error?: string;
  account?: PublicAccount;
  authUrl: string;
  redirectUri: string;
}

export interface McpSelfTestResult {
  ok: boolean;
  serverInfo?: { name?: string; version?: string };
  tools: string[];
  error?: string;
}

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

export interface DependencyCheck {
  id: 'ffmpeg' | 'ffprobe' | 'babylon' | 'blender' | 'sfx_engine' | 'node' | 'chromium' | 'python' | 'edge_tts' | 'vb_cable';
  label: string;
  category: string;
  ok: boolean;
  required: boolean;
  bundled: boolean;
  autoInstallable: boolean;
  detail: string;
}

export interface DependenciesReport {
  allRequiredOk: boolean;
  missingAutoInstallable: string[];
  items: DependencyCheck[];
  installScriptPath?: string;
}
