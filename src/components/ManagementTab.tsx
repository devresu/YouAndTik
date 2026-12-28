import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  KeyRound,
  Loader2,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  BridgeStatus,
  BrowserLoginState,
  OAuthConfigStatus,
  OAuthFlowState,
  Platform,
  PublicAccount,
} from '../types';
import { bridgeApi, openExternalUrl } from '../lib/bridge';
import { TikTokIcon, YouTubeIcon } from './Icons';

interface ManagementTabProps {
  status: BridgeStatus | null;
  onRefreshStatus: () => Promise<void>;
}

function formatCompact(num?: number): string {
  if (num === undefined || Number.isNaN(num)) return '—';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

export function ManagementTab({ status, onRefreshStatus }: ManagementTabProps) {
  const [selectedPlatform, setSelectedPlatform] = useState<Platform | null>(null);
  const [browserLogin, setBrowserLogin] = useState<BrowserLoginState | null>(null);
  const [startingLogin, setStartingLogin] = useState(false);
  const [finishingLogin, setFinishingLogin] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);

  // Per-account action states
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [confirmDisconnectId, setConfirmDisconnectId] = useState<string | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [brokenAvatars, setBrokenAvatars] = useState<Record<string, boolean>>({});

  // Settings & optional advanced Developer API (OAuth)
  const [defaultsOpen, setDefaultsOpen] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [ytClientId, setYtClientId] = useState('');
  const [ytClientSecret, setYtClientSecret] = useState('');
  const [ytRedirectUri, setYtRedirectUri] = useState('http://127.0.0.1:43821/oauth/youtube/callback');
  const [ttClientKey, setTtClientKey] = useState('');
  const [ttClientSecret, setTtClientSecret] = useState('');
  const [ttRedirectUri, setTtRedirectUri] = useState('http://127.0.0.1:43822/callback/');
  const [savingCreds, setSavingCreds] = useState(false);
  const [credNotice, setCredNotice] = useState<string | null>(null);
  const [oauthFlow, setOauthFlow] = useState<OAuthFlowState | null>(null);
  const [tiktokDirectPost, setTiktokDirectPost] = useState(true);

  const oauthConfig: OAuthConfigStatus | undefined = status?.oauthConfig;
  const accounts: PublicAccount[] = status?.accounts ?? [];
  const settings: AppSettings | undefined = status?.settings;
  const detectedBrowser = status?.detectedBrowser;

  useEffect(() => {
    if (oauthConfig) {
      setYtRedirectUri(oauthConfig.youtubeRedirectUri);
      setTtRedirectUri(oauthConfig.tiktokRedirectUri);
    }
  }, [oauthConfig?.youtubeRedirectUri, oauthConfig?.tiktokRedirectUri]);

  // Poll active browser sign-in session
  useEffect(() => {
    if (!browserLogin || (browserLogin.status !== 'waiting' && browserLogin.status !== 'saving')) {
      return;
    }
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const next = await bridgeApi.getBrowserLoginStatus(browserLogin.sessionId);
        if (!active) return;
        setBrowserLogin(next);
        if (next.status === 'succeeded') {
          await onRefreshStatus();
        }
      } catch {
        // ignore transient poll errors
      }
    }, 1000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [browserLogin?.sessionId, browserLogin?.status, onRefreshStatus]);

  // Poll optional advanced OAuth flow
  useEffect(() => {
    if (!oauthFlow || (oauthFlow.status !== 'pending' && oauthFlow.status !== 'exchanging')) return;
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const next = await bridgeApi.getOAuthFlow(oauthFlow.flowId);
        if (!active) return;
        setOauthFlow(next);
        if (next.status === 'succeeded') {
          await onRefreshStatus();
        }
      } catch {
        // ignore
      }
    }, 1000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [oauthFlow?.flowId, oauthFlow?.status, onRefreshStatus]);

  function handleSelectPlatform(platform: Platform) {
    setSelectedPlatform(platform);
    setConnectError(null);
    setBrowserLogin(null);
  }

  async function handleBackToPicker() {
    if (browserLogin && browserLogin.status === 'waiting') {
      try {
        await bridgeApi.cancelBrowserLogin(browserLogin.sessionId);
      } catch {
        // ignore
      }
    }
    setBrowserLogin(null);
    setSelectedPlatform(null);
    setConnectError(null);
  }

  async function handleStartDirectLogin(platform: Platform, existingAccountId?: string) {
    setSelectedPlatform(platform);
    setStartingLogin(true);
    setConnectError(null);
    try {
      const started = await bridgeApi.startBrowserLogin(platform, existingAccountId);
      setBrowserLogin({
        sessionId: started.sessionId,
        platform,
        browserName: started.browserName,
        status: 'waiting',
        hint: started.hint,
      });
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingLogin(false);
    }
  }

  async function handleFinishLoginNow() {
    if (!browserLogin) return;
    setFinishingLogin(true);
    setConnectError(null);
    try {
      const { account } = await bridgeApi.finishBrowserLogin(browserLogin.sessionId);
      setBrowserLogin({
        ...browserLogin,
        status: 'succeeded',
        account,
      });
      await onRefreshStatus();
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : String(err));
    } finally {
      setFinishingLogin(false);
    }
  }

  async function handleCancelLogin() {
    if (!browserLogin) return;
    try {
      await bridgeApi.cancelBrowserLogin(browserLogin.sessionId);
    } catch {
      // ignore
    }
    setBrowserLogin(null);
  }

  async function handleToggleAiPosting(account: PublicAccount) {
    setBusyAccountId(account.id);
    setAccountError(null);
    try {
      await bridgeApi.updateAccount(account.id, { aiPostingEnabled: !account.aiPostingEnabled });
      await onRefreshStatus();
    } catch (err) {
      setAccountError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAccountId(null);
    }
  }

  async function handleSetDefault(account: PublicAccount) {
    setBusyAccountId(account.id);
    setAccountError(null);
    try {
      await bridgeApi.updateAccount(account.id, { isDefault: true });
      await onRefreshStatus();
    } catch (err) {
      setAccountError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAccountId(null);
    }
  }

  async function handleVerify(account: PublicAccount) {
    setBusyAccountId(account.id);
    setAccountError(null);
    try {
      await bridgeApi.testAccount(account.id);
      await onRefreshStatus();
    } catch (err) {
      setAccountError(err instanceof Error ? err.message : String(err));
      await onRefreshStatus();
    } finally {
      setBusyAccountId(null);
    }
  }

  async function handleDisconnect(account: PublicAccount) {
    setBusyAccountId(account.id);
    setAccountError(null);
    try {
      await bridgeApi.deleteAccount(account.id);
      setConfirmDisconnectId(null);
      await onRefreshStatus();
    } catch (err) {
      setAccountError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAccountId(null);
    }
  }

  async function handleUpdateSetting(patch: Partial<AppSettings>) {
    setSavingSettings(true);
    try {
      await bridgeApi.updateSettings(patch);
      await onRefreshStatus();
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleSaveCredentials(e: React.FormEvent) {
    e.preventDefault();
    setSavingCreds(true);
    setCredNotice(null);
    try {
      const payload: Record<string, string> = {};
      if (ytClientId.trim()) payload.youtubeClientId = ytClientId.trim();
      if (ytClientSecret.trim()) payload.youtubeClientSecret = ytClientSecret.trim();
      if (ytRedirectUri.trim()) payload.youtubeRedirectUri = ytRedirectUri.trim();
      if (ttClientKey.trim()) payload.tiktokClientKey = ttClientKey.trim();
      if (ttClientSecret.trim()) payload.tiktokClientSecret = ttClientSecret.trim();
      if (ttRedirectUri.trim()) payload.tiktokRedirectUri = ttRedirectUri.trim();
      await bridgeApi.saveOAuthConfig(payload);
      setYtClientSecret('');
      setTtClientSecret('');
      setCredNotice('Saved API keys to .env.');
      await onRefreshStatus();
    } catch (err) {
      setCredNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingCreds(false);
    }
  }

  async function handleStartOAuth(platform: Platform) {
    try {
      const started = await bridgeApi.startOAuth(platform, tiktokDirectPost);
      setOauthFlow({
        flowId: started.flowId,
        platform,
        status: 'pending',
        authUrl: started.authUrl,
        redirectUri: started.redirectUri,
      });
      await openExternalUrl(started.authUrl);
    } catch (err) {
      setCredNotice(err instanceof Error ? err.message : String(err));
    }
  }

  const platformLabel = selectedPlatform === 'youtube' ? 'YouTube' : 'TikTok';

  return (
    <div className="animate-panel-in space-y-6">
      {/* Primary Platform Picker -> Direct Account Sign-In */}
      <section className="rounded-2xl border border-ink-700 bg-ink-900/70 p-6">
        {!selectedPlatform ? (
          <div>
            <div>
              <h2 className="text-lg font-semibold tracking-tight text-white">
                Connect an account
              </h2>
              <p className="mt-1 text-sm text-zinc-400">
                Click YouTube or TikTok first, then sign right into your account. No API keys required.
              </p>
            </div>

            <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2">
              {/* YouTube */}
              <button
                type="button"
                onClick={() => handleSelectPlatform('youtube')}
                className="group relative flex flex-col justify-between overflow-hidden rounded-2xl border border-ink-700 bg-ink-950 p-6 text-left transition duration-200 hover:-translate-y-0.5 hover:border-white/75 hover:bg-ink-900"
              >
                <div className="flex items-start justify-between">
                  <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-ink-700 bg-ink-900 text-white transition group-hover:border-white group-hover:bg-white group-hover:text-black">
                    <YouTubeIcon className="h-6 w-6" />
                  </div>
                  <span className="rounded-full border border-zinc-600 bg-white/5 px-2.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-zinc-200">
                    Sign in
                  </span>
                </div>
                <div className="mt-8">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xl font-semibold tracking-tight text-white">YouTube</h3>
                    <ArrowUpRight className="h-4 w-4 text-zinc-600 transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-white" />
                  </div>
                  <p className="mt-1.5 text-xs leading-5 text-zinc-500">
                    Sign in with your Google / YouTube account to let AI agents upload videos and Shorts.
                  </p>
                </div>
              </button>

              {/* TikTok */}
              <button
                type="button"
                onClick={() => handleSelectPlatform('tiktok')}
                className="group relative flex flex-col justify-between overflow-hidden rounded-2xl border border-ink-700 bg-ink-950 p-6 text-left transition duration-200 hover:-translate-y-0.5 hover:border-white/75 hover:bg-ink-900"
              >
                <div className="flex items-start justify-between">
                  <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-ink-700 bg-ink-900 text-white transition group-hover:border-white group-hover:bg-white group-hover:text-black">
                    <TikTokIcon className="h-6 w-6" />
                  </div>
                  <span className="rounded-full border border-zinc-600 bg-white/5 px-2.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-zinc-200">
                    Sign in
                  </span>
                </div>
                <div className="mt-8">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xl font-semibold tracking-tight text-white">TikTok</h3>
                    <ArrowUpRight className="h-4 w-4 text-zinc-600 transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-white" />
                  </div>
                  <p className="mt-1.5 text-xs leading-5 text-zinc-500">
                    Sign in with your TikTok account to save drafts or post videos straight from your AI agents.
                  </p>
                </div>
              </button>
            </div>
          </div>
        ) : (
          /* Clean 1-click Sign-In Step */
          <div className="animate-panel-in space-y-5">
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={handleBackToPicker}
                  className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-ink-700 bg-ink-950 text-zinc-400 transition hover:border-zinc-500 hover:text-white"
                  title="Choose another platform"
                >
                  <ArrowLeft className="h-4 w-4" />
                </button>
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-white text-black">
                  {selectedPlatform === 'youtube' ? (
                    <YouTubeIcon className="h-5 w-5" />
                  ) : (
                    <TikTokIcon className="h-5 w-5" />
                  )}
                </div>
                <div>
                  <h2 className="text-base font-semibold text-white">
                    {selectedPlatform === 'youtube'
                      ? 'Sign in with Google / YouTube'
                      : 'Sign in with TikTok'}
                  </h2>
                  <p className="text-xs text-zinc-500">
                    Opens{' '}
                    {detectedBrowser
                      ? `your ${detectedBrowser.isDefault ? 'default ' : ''}${detectedBrowser.name} browser`
                      : 'your default browser'}{' '}
                    so you can log in normally and save your session locally.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleBackToPicker}
                className="text-xs text-zinc-500 transition hover:text-white"
              >
                Switch platform
              </button>
            </div>

            {connectError && (
              <div className="flex items-start justify-between gap-3 rounded-xl border border-zinc-500/70 bg-ink-950 px-4 py-3 text-xs text-zinc-100">
                <span>{connectError}</span>
                <button onClick={() => setConnectError(null)} className="text-zinc-500 hover:text-white">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {!browserLogin ? (
              <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-ink-700 bg-ink-950 p-5">
                <div className="max-w-lg space-y-1 text-xs text-zinc-400">
                  <p className="text-zinc-200">
                    {selectedPlatform === 'youtube'
                      ? 'Log in with your normal Google account (2FA and passkeys work normally).'
                      : 'Log in with your normal TikTok email, phone, QR code, or Google account.'}
                  </p>
                  <p className="text-zinc-500">
                    Your session stays saved on this computer in an isolated browser profile so YouAndTik never sees your password.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => handleStartDirectLogin(selectedPlatform)}
                  disabled={startingLogin}
                  className="inline-flex items-center gap-2 rounded-xl bg-white px-5 py-2.5 text-xs font-semibold text-black transition hover:bg-zinc-200 disabled:opacity-50"
                >
                  {startingLogin ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ArrowUpRight className="h-4 w-4" />
                  )}
                  {selectedPlatform === 'youtube'
                    ? 'Sign in with Google'
                    : 'Sign in with TikTok'}
                </button>
              </div>
            ) : (
              <div className="rounded-xl border border-ink-700 bg-ink-950 p-5">
                {(browserLogin.status === 'waiting' || browserLogin.status === 'saving') && (
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="flex items-center gap-3">
                      <Loader2 className="h-5 w-5 animate-spin text-white" />
                      <div>
                        <div className="text-sm font-medium text-white">
                          {browserLogin.status === 'saving'
                            ? `Saving your ${platformLabel} account...`
                            : `Waiting for sign-in in ${browserLogin.browserName}`}
                        </div>
                        <div className="mt-0.5 text-xs text-zinc-500">{browserLogin.hint}</div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleFinishLoginNow}
                        disabled={finishingLogin || browserLogin.status === 'saving'}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-white px-3.5 py-1.5 text-xs font-semibold text-black transition hover:bg-zinc-200 disabled:opacity-50"
                      >
                        {finishingLogin && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        I&apos;m Signed In
                      </button>
                      <button
                        type="button"
                        onClick={handleCancelLogin}
                        className="rounded-lg border border-ink-700 bg-ink-900 px-3 py-1.5 text-xs text-zinc-400 hover:border-zinc-500 hover:text-white"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {browserLogin.status === 'succeeded' && browserLogin.account && (
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="flex items-center gap-3.5">
                      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-white text-black">
                        <Check className="h-5 w-5" />
                      </div>
                      <div>
                        <div className="text-sm font-semibold text-white">
                          Signed in as {browserLogin.account.displayName}
                        </div>
                        <div className="text-xs text-zinc-400">
                          {browserLogin.account.handle || platformLabel} · Ready for AI agents to post
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={handleBackToPicker}
                      className="rounded-xl bg-white px-4 py-2 text-xs font-semibold text-black transition hover:bg-zinc-200"
                    >
                      Done
                    </button>
                  </div>
                )}

                {(browserLogin.status === 'failed' || browserLogin.status === 'cancelled') && (
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div>
                      <div className="text-sm font-semibold text-white">
                        {browserLogin.status === 'cancelled'
                          ? 'Sign-in cancelled'
                          : 'Could not finish sign-in'}
                      </div>
                      {browserLogin.error && (
                        <div className="mt-1 text-xs text-zinc-400">{browserLogin.error}</div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleStartDirectLogin(selectedPlatform)}
                      className="rounded-xl bg-white px-4 py-2 text-xs font-semibold text-black transition hover:bg-zinc-200"
                    >
                      Try again
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Connected Accounts List */}
      <section className="rounded-2xl border border-ink-700 bg-ink-900/70 p-6">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-medium text-white">Connected Accounts</h2>
            <p className="mt-0.5 text-xs text-zinc-500">
              Choose which signed-in accounts your AI agents can post to.
            </p>
          </div>
          <span className="rounded-full border border-ink-700 bg-ink-950 px-2.5 py-0.5 font-mono text-[11px] text-zinc-400">
            {accounts.length} linked
          </span>
        </div>

        {accountError && (
          <div className="mt-4 flex items-center justify-between rounded-xl border border-zinc-500 bg-ink-950 px-4 py-2.5 text-xs text-zinc-200">
            <span>{accountError}</span>
            <button onClick={() => setAccountError(null)} className="text-zinc-500 hover:text-white">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {accounts.length === 0 ? (
          <div className="mt-5 rounded-xl border border-dashed border-ink-700 bg-ink-950/60 px-6 py-10 text-center">
            <p className="text-sm font-medium text-zinc-300">No accounts connected yet</p>
            <p className="mt-1 text-xs text-zinc-600">
              Click YouTube or TikTok above to sign in with your account.
            </p>
          </div>
        ) : (
          <div className="mt-5 space-y-3">
            {accounts.map((acc) => {
              const isBusy = busyAccountId === acc.id;
              return (
                <div
                  key={acc.id}
                  className="flex flex-col gap-4 rounded-xl border border-ink-700 bg-ink-950 p-4 transition hover:border-zinc-600 lg:flex-row lg:items-center lg:justify-between"
                >
                  <div className="flex min-w-0 items-center gap-3.5">
                    <div className="relative h-11 w-11 shrink-0 overflow-hidden rounded-full border border-ink-700 bg-ink-900">
                      {acc.avatarUrl && !brokenAvatars[acc.id] ? (
                        <img
                          src={acc.avatarUrl}
                          alt={acc.displayName}
                          onError={() => setBrokenAvatars((prev) => ({ ...prev, [acc.id]: true }))}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center text-zinc-300">
                          {acc.platform === 'youtube' ? (
                            <YouTubeIcon className="h-5 w-5" />
                          ) : (
                            <TikTokIcon className="h-5 w-5" />
                          )}
                        </div>
                      )}
                    </div>

                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-semibold text-white">
                          {acc.displayName}
                        </span>
                        <span className="rounded-md border border-ink-700 bg-ink-900 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-zinc-400">
                          {acc.platform}
                        </span>
                        {acc.isDefault && (
                          <span className="rounded-md bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-black">
                            Default
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-zinc-500">
                        {acc.handle && <span>{acc.handle}</span>}
                        {acc.stats?.followersOrSubscribers !== undefined && (
                          <span>{formatCompact(acc.stats.followersOrSubscribers)} subs</span>
                        )}
                        <span className="font-mono text-[10.5px] text-zinc-400">
                          {acc.tokenStatus.replace('_', ' ')}
                        </span>
                      </div>
                      {acc.lastError && (
                        <div className="mt-1.5 text-[11px] text-zinc-300">{acc.lastError}</div>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleToggleAiPosting(acc)}
                      className="inline-flex items-center gap-2 rounded-lg border border-ink-700 bg-ink-900 px-3 py-1.5 text-xs text-zinc-200 transition hover:border-zinc-500 disabled:opacity-40"
                    >
                      <span
                        className={`relative inline-flex h-4 w-7 items-center rounded-full transition ${
                          acc.aiPostingEnabled ? 'bg-white' : 'bg-zinc-700'
                        }`}
                      >
                        <span
                          className={`inline-block h-3 w-3 transform rounded-full transition ${
                            acc.aiPostingEnabled
                              ? 'translate-x-3.5 bg-black'
                              : 'translate-x-0.5 bg-zinc-300'
                          }`}
                        />
                      </span>
                      AI posting
                    </button>

                    {!acc.isDefault && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleSetDefault(acc)}
                        className="rounded-lg border border-ink-700 bg-ink-900 px-2.5 py-1.5 text-xs text-zinc-400 transition hover:border-zinc-500 hover:text-white disabled:opacity-40"
                      >
                        Make default
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleVerify(acc)}
                      className="inline-flex items-center gap-1 rounded-lg border border-ink-700 bg-ink-900 px-2.5 py-1.5 text-xs text-zinc-300 transition hover:border-zinc-500 hover:text-white disabled:opacity-40"
                    >
                      <RefreshCw className={`h-3 w-3 ${isBusy ? 'animate-spin' : ''}`} />
                      Verify
                    </button>

                    {acc.authType === 'browser_session' && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleStartDirectLogin(acc.platform, acc.id)}
                        className="rounded-lg border border-ink-700 bg-ink-900 px-2.5 py-1.5 text-xs text-zinc-400 transition hover:border-zinc-500 hover:text-white disabled:opacity-40"
                      >
                        Sign in again
                      </button>
                    )}

                    {confirmDisconnectId === acc.id ? (
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleDisconnect(acc)}
                          className="rounded-lg bg-white px-2.5 py-1.5 text-xs font-semibold text-black hover:bg-zinc-200"
                        >
                          Remove
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDisconnectId(null)}
                          className="rounded-lg border border-ink-700 px-2 py-1.5 text-xs text-zinc-400 hover:text-white"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmDisconnectId(acc.id)}
                        className="inline-flex items-center justify-center rounded-lg border border-ink-700 bg-ink-900 p-1.5 text-zinc-500 transition hover:border-zinc-400 hover:text-white"
                        title="Disconnect account"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Default Posting Settings (collapsed by default) */}
      {settings && (
        <section className="rounded-2xl border border-ink-700 bg-ink-900/70">
          <button
            type="button"
            onClick={() => setDefaultsOpen((v) => !v)}
            className="flex w-full items-center justify-between px-6 py-4 text-left"
          >
            <div>
              <h2 className="text-sm font-medium text-white">Default Posting Settings</h2>
              <p className="mt-0.5 text-xs text-zinc-500">
                YouTube: {settings.youtubeDefaultPrivacy} · TikTok:{' '}
                {settings.tiktokDefaultMode === 'inbox_draft' ? 'save as draft' : 'post directly'}
              </p>
            </div>
            {defaultsOpen ? (
              <ChevronUp className="h-4 w-4 text-zinc-400" />
            ) : (
              <ChevronDown className="h-4 w-4 text-zinc-400" />
            )}
          </button>

          {defaultsOpen && (
            <div className="animate-panel-in grid grid-cols-1 gap-4 border-t border-ink-700 px-6 py-5 md:grid-cols-2">
              <label className="space-y-1.5">
                <span className="text-[11px] font-medium text-zinc-400">YouTube default visibility</span>
                <select
                  value={settings.youtubeDefaultPrivacy}
                  disabled={savingSettings}
                  onChange={(e) =>
                    handleUpdateSetting({
                      youtubeDefaultPrivacy: e.target.value as AppSettings['youtubeDefaultPrivacy'],
                    })
                  }
                  className="w-full rounded-lg border border-ink-700 bg-ink-950 px-3 py-2 text-xs text-white outline-none focus:border-zinc-400"
                >
                  <option value="private">Private (review before publishing)</option>
                  <option value="unlisted">Unlisted</option>
                  <option value="public">Public</option>
                </select>
              </label>

              <label className="space-y-1.5">
                <span className="text-[11px] font-medium text-zinc-400">TikTok default action</span>
                <select
                  value={settings.tiktokDefaultMode}
                  disabled={savingSettings}
                  onChange={(e) =>
                    handleUpdateSetting({
                      tiktokDefaultMode: e.target.value as AppSettings['tiktokDefaultMode'],
                    })
                  }
                  className="w-full rounded-lg border border-ink-700 bg-ink-950 px-3 py-2 text-xs text-white outline-none focus:border-zinc-400"
                >
                  <option value="inbox_draft">Save as draft (review first)</option>
                  <option value="direct_post">Post directly</option>
                </select>
              </label>

              <div className="md:col-span-2">
                <span className="text-[11px] font-medium text-zinc-400">Rendered video folder</span>
                <div className="mt-1 rounded-lg border border-ink-700 bg-ink-950 px-3 py-2 font-mono text-[11px] text-zinc-300">
                  {settings.outputDirectory}
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Optional Advanced Developer API (hidden away unless expanded) */}
      <section className="rounded-2xl border border-ink-800 bg-ink-900/40">
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="flex w-full items-center justify-between px-6 py-3.5 text-left"
        >
          <span className="inline-flex items-center gap-2 text-xs text-zinc-500 transition hover:text-zinc-300">
            <KeyRound className="h-3.5 w-3.5" />
            Advanced: Connect with Developer API (OAuth keys) — optional
          </span>
          {advancedOpen ? (
            <ChevronUp className="h-3.5 w-3.5 text-zinc-500" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 text-zinc-500" />
          )}
        </button>

        {advancedOpen && (
          <form
            onSubmit={handleSaveCredentials}
            className="animate-panel-in space-y-4 border-t border-ink-800 px-6 py-5"
          >
            <p className="text-xs text-zinc-500">
              Skip this unless you specifically want official API uploads using your own Google Cloud or TikTok Developer app credentials. Saved to{' '}
              <span className="font-mono text-zinc-400">{oauthConfig?.envFilePath}</span>.
            </p>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="space-y-2.5 rounded-xl border border-ink-700 bg-ink-950 p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-white">YouTube API</span>
                  {oauthConfig?.youtubeConfigured && (
                    <button
                      type="button"
                      onClick={() => handleStartOAuth('youtube')}
                      className="text-[11px] font-medium text-zinc-200 underline underline-offset-2"
                    >
                      Authorize
                    </button>
                  )}
                </div>
                <input
                  value={ytClientId}
                  onChange={(e) => setYtClientId(e.target.value)}
                  placeholder={oauthConfig?.youtubeClientIdPreview ? `Saved: ${oauthConfig.youtubeClientIdPreview}` : 'YOUTUBE_CLIENT_ID'}
                  className="w-full rounded-lg border border-ink-700 bg-ink-900 px-3 py-1.5 font-mono text-[11px] text-white placeholder-zinc-600 outline-none focus:border-zinc-500"
                />
                <input
                  type="password"
                  value={ytClientSecret}
                  onChange={(e) => setYtClientSecret(e.target.value)}
                  placeholder={oauthConfig?.youtubeHasSecret ? 'Secret saved' : 'YOUTUBE_CLIENT_SECRET'}
                  className="w-full rounded-lg border border-ink-700 bg-ink-900 px-3 py-1.5 font-mono text-[11px] text-white placeholder-zinc-600 outline-none focus:border-zinc-500"
                />
                <input
                  value={ytRedirectUri}
                  onChange={(e) => setYtRedirectUri(e.target.value)}
                  className="w-full rounded-lg border border-ink-700 bg-ink-900 px-3 py-1.5 font-mono text-[10.5px] text-zinc-400 outline-none focus:border-zinc-500"
                />
              </div>

              <div className="space-y-2.5 rounded-xl border border-ink-700 bg-ink-950 p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-white">TikTok API</span>
                  <div className="flex items-center gap-2">
                    <label className="inline-flex items-center gap-1 text-[10px] text-zinc-500">
                      <input
                        type="checkbox"
                        checked={tiktokDirectPost}
                        onChange={(e) => setTiktokDirectPost(e.target.checked)}
                      />
                      Direct post
                    </label>
                    {oauthConfig?.tiktokConfigured && (
                      <button
                        type="button"
                        onClick={() => handleStartOAuth('tiktok')}
                        className="text-[11px] font-medium text-zinc-200 underline underline-offset-2"
                      >
                        Authorize
                      </button>
                    )}
                  </div>
                </div>
                <input
                  value={ttClientKey}
                  onChange={(e) => setTtClientKey(e.target.value)}
                  placeholder={oauthConfig?.tiktokClientKeyPreview ? `Saved: ${oauthConfig.tiktokClientKeyPreview}` : 'TIKTOK_CLIENT_KEY'}
                  className="w-full rounded-lg border border-ink-700 bg-ink-900 px-3 py-1.5 font-mono text-[11px] text-white placeholder-zinc-600 outline-none focus:border-zinc-500"
                />
                <input
                  type="password"
                  value={ttClientSecret}
                  onChange={(e) => setTtClientSecret(e.target.value)}
                  placeholder={oauthConfig?.tiktokHasSecret ? 'Secret saved' : 'TIKTOK_CLIENT_SECRET'}
                  className="w-full rounded-lg border border-ink-700 bg-ink-900 px-3 py-1.5 font-mono text-[11px] text-white placeholder-zinc-600 outline-none focus:border-zinc-500"
                />
                <input
                  value={ttRedirectUri}
                  onChange={(e) => setTtRedirectUri(e.target.value)}
                  className="w-full rounded-lg border border-ink-700 bg-ink-900 px-3 py-1.5 font-mono text-[10.5px] text-zinc-400 outline-none focus:border-zinc-500"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs text-zinc-400">
                <span>
                  {oauthFlow?.status === 'pending'
                    ? `Waiting for ${oauthFlow.platform} OAuth approval...`
                    : oauthFlow?.status === 'succeeded'
                    ? `Connected ${oauthFlow.account?.displayName ?? oauthFlow.platform} via OAuth.`
                    : oauthFlow?.status === 'failed'
                    ? `OAuth error: ${oauthFlow.error}`
                    : credNotice}
                </span>
                {oauthFlow?.status === 'pending' && (
                  <button
                    type="button"
                    onClick={async () => {
                      await bridgeApi.cancelOAuthFlow(oauthFlow.flowId).catch(() => {});
                      setOauthFlow(null);
                    }}
                    className="rounded border border-ink-700 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-zinc-500 hover:text-white"
                  >
                    Cancel
                  </button>
                )}
              </div>
              <button
                type="submit"
                disabled={savingCreds}
                className="rounded-lg border border-ink-600 bg-ink-900 px-3.5 py-1.5 text-xs font-medium text-white hover:border-zinc-400 disabled:opacity-50"
              >
                {savingCreds ? 'Saving...' : 'Save API Keys'}
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
