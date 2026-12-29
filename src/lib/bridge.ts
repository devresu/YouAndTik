import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import type {
  ActivityEvent,
  AppSettings,
  BridgeStatus,
  BrowserLoginState,
  McpSelfTestResult,
  OAuthConfigStatus,
  OAuthFlowState,
  Platform,
  PublicAccount,
  DependenciesReport,
  UpdateCheckResult,
  UpdateDownloadState,
} from '../types';

export interface BridgeInfo {
  url: string;
  port: number;
  token: string;
  appVersion?: string;
  error: string | null;
}

let cachedInfo: BridgeInfo | null = null;

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function getBridgeInfo(): Promise<BridgeInfo> {
  if (cachedInfo && !cachedInfo.error) return cachedInfo;
  if (isTauriRuntime()) {
    const info = await invoke<BridgeInfo>('get_bridge_info');
    cachedInfo = info;
    return info;
  }
  const fallback: BridgeInfo = {
    url: 'http://127.0.0.1:47321',
    port: 47321,
    token: '',
    error: null,
  };
  cachedInfo = fallback;
  return fallback;
}

export async function restartBridge(): Promise<BridgeInfo> {
  if (isTauriRuntime()) {
    const info = await invoke<BridgeInfo>('restart_bridge');
    cachedInfo = info;
    return info;
  }
  return getBridgeInfo();
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauriRuntime()) {
    await openUrl(url);
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export async function quitDesktopApp(): Promise<void> {
  if (isTauriRuntime()) {
    await invoke('quit_app');
  }
}

export async function launchUpdateInstaller(installerPath: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke('launch_update_installer', { installerPath });
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const info = await getBridgeInfo();
  if (info.error) throw new Error(info.error);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string>) || {}),
  };
  if (info.token) {
    headers.Authorization = `Bearer ${info.token}`;
  }

  const res = await fetch(`${info.url}${path}`, {
    ...init,
    headers,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (!res.ok) throw new Error(text);
    }
  }
  if (!res.ok) {
    throw new Error((json.error as string) || `Request failed (${res.status})`);
  }
  return json as T;
}

export const bridgeApi = {
  getStatus: (forceRefresh = false) =>
    apiFetch<BridgeStatus>(forceRefresh ? '/api/status?refresh=1' : '/api/status'),
  listAccounts: () => apiFetch<{ accounts: PublicAccount[] }>('/api/accounts'),
  updateAccount: (id: string, patch: { aiPostingEnabled?: boolean; isDefault?: boolean }) =>
    apiFetch<{ account: PublicAccount }>(`/api/accounts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteAccount: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/accounts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  testAccount: (id: string) =>
    apiFetch<{ account: PublicAccount }>(`/api/accounts/${encodeURIComponent(id)}/test`, {
      method: 'POST',
    }),
  refreshAccount: (id: string) =>
    apiFetch<{ account: PublicAccount }>(`/api/accounts/${encodeURIComponent(id)}/refresh`, {
      method: 'POST',
    }),
  startBrowserLogin: (platform: Platform, accountId?: string) =>
    apiFetch<{ sessionId: string; browserName: string; status: string; hint: string }>(
      '/api/browser/login/start',
      {
        method: 'POST',
        body: JSON.stringify({ platform, accountId }),
      }
    ),
  getBrowserLoginStatus: (sessionId: string) =>
    apiFetch<BrowserLoginState>(`/api/browser/login/${encodeURIComponent(sessionId)}`),
  finishBrowserLogin: (sessionId: string) =>
    apiFetch<{ account: PublicAccount }>(`/api/browser/login/${encodeURIComponent(sessionId)}/finish`, {
      method: 'POST',
    }),
  cancelBrowserLogin: (sessionId: string) =>
    apiFetch<{ ok: boolean }>(`/api/browser/login/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    }),
  saveOAuthConfig: (payload: {
    youtubeClientId?: string;
    youtubeClientSecret?: string;
    youtubeRedirectUri?: string;
    tiktokClientKey?: string;
    tiktokClientSecret?: string;
    tiktokRedirectUri?: string;
  }) =>
    apiFetch<OAuthConfigStatus>('/api/oauth/config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  startOAuth: (platform: Platform, tiktokDirectPost = true) =>
    apiFetch<{ flowId: string; authUrl: string; redirectUri: string; scopes: string[] }>(
      '/api/oauth/start',
      {
        method: 'POST',
        body: JSON.stringify({ platform, tiktokDirectPost }),
      }
    ),
  getOAuthFlow: (flowId: string) =>
    apiFetch<OAuthFlowState>(`/api/oauth/flow/${encodeURIComponent(flowId)}`),
  cancelOAuthFlow: (flowId: string) =>
    apiFetch<{ ok: boolean }>(`/api/oauth/flow/${encodeURIComponent(flowId)}`, {
      method: 'DELETE',
    }),
  completeOAuthManual: (flowId: string, callbackUrl: string) =>
    apiFetch<{ account: PublicAccount }>(`/api/oauth/flow/${encodeURIComponent(flowId)}/complete`, {
      method: 'POST',
      body: JSON.stringify({ callbackUrl }),
    }),
  updateSettings: (patch: Partial<AppSettings>) =>
    apiFetch<{ settings: AppSettings }>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  getEvents: (limit = 150) => apiFetch<{ events: ActivityEvent[] }>(`/api/events?limit=${limit}`),
  clearEvents: () => apiFetch<{ ok: boolean }>('/api/events', { method: 'DELETE' }),
  runMcpSelfTest: () => apiFetch<McpSelfTestResult>('/api/mcp/selftest', { method: 'POST' }),
  checkForUpdates: (force = false) =>
    apiFetch<UpdateCheckResult>(force ? '/api/update/check?force=1' : '/api/update/check'),
  getUpdateStatus: () => apiFetch<UpdateDownloadState>('/api/update/status'),
  installUpdate: () => apiFetch<UpdateDownloadState>('/api/update/install', { method: 'POST' }),
  getDependencies: () => apiFetch<DependenciesReport>('/api/deps/status'),
  installDependencies: () =>
    apiFetch<{ installed: string[]; failed: Array<{ id: string; error: string }>; status: DependenciesReport }>(
      '/api/deps/install',
      { method: 'POST' }
    ),
  getEventsStreamUrl: async () => {
    const info = await getBridgeInfo();
    const q = info.token ? `?token=${encodeURIComponent(info.token)}` : '';
    return `${info.url}/api/events/stream${q}`;
  },
};
