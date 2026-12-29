import React, { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, Download, RefreshCw, X } from 'lucide-react';
import type { UpdateCheckResult, UpdateDownloadState } from '../types';
import { bridgeApi, launchUpdateInstaller, openExternalUrl, quitDesktopApp } from '../lib/bridge';

interface UpdatePromptProps {
  update: UpdateCheckResult;
  onDismiss: () => void;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function UpdatePrompt({ update, onDismiss }: UpdatePromptProps) {
  const [dl, setDl] = useState<UpdateDownloadState | null>(null);
  const [showNotes, setShowNotes] = useState(false);
  const [starting, setStarting] = useState(false);
  const handoffStartedRef = useRef(false);

  const isBusy = starting || dl?.phase === 'downloading' || dl?.phase === 'verifying';

  async function triggerInstallerHandoff(next: UpdateDownloadState) {
    if (handoffStartedRef.current) return;
    if (next.phase === 'ready' && next.installerPath) {
      handoffStartedRef.current = true;
      setDl({ ...next, phase: 'launched' });
      try {
        await launchUpdateInstaller(next.installerPath);
      } catch (err) {
        handoffStartedRef.current = false;
        setDl({
          ...next,
          phase: 'error',
          error: err instanceof Error ? err.message : String(err),
          shouldQuitApp: false,
        });
      }
    } else if (next.phase === 'launched' && next.shouldQuitApp) {
      handoffStartedRef.current = true;
      window.setTimeout(() => {
        quitDesktopApp().catch(() => {});
      }, 600);
    }
  }

  // Resume displaying an already active download if the dialog was closed and reopened
  useEffect(() => {
    bridgeApi
      .getUpdateStatus()
      .then((cur) => {
        if (cur.phase !== 'idle') {
          setDl(cur);
          if (cur.phase === 'ready' || cur.phase === 'launched') {
            triggerInstallerHandoff(cur);
          }
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!dl || (dl.phase !== 'downloading' && dl.phase !== 'verifying')) return;
    let cancelled = false;

    const timer = window.setInterval(async () => {
      try {
        const next = await bridgeApi.getUpdateStatus();
        if (cancelled) return;
        setDl(next);
        if (next.phase === 'ready' || next.phase === 'launched') {
          window.clearInterval(timer);
          triggerInstallerHandoff(next);
        }
      } catch {
        // transient poll error; keep retrying
      }
    }, 300);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [dl?.phase]);

  async function handleUpdateNow() {
    setStarting(true);
    handoffStartedRef.current = false;
    try {
      const next = await bridgeApi.installUpdate();
      setDl(next);
      if (next.phase === 'ready' || next.phase === 'launched') {
        await triggerInstallerHandoff(next);
      }
    } catch (err) {
      setDl({
        phase: 'error',
        bytesDownloaded: 0,
        totalBytes: 0,
        percent: 0,
        error: err instanceof Error ? err.message : String(err),
        shouldQuitApp: false,
      });
    } finally {
      setStarting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 px-4 backdrop-blur-sm animate-panel-in"
      role="dialog"
      aria-modal="true"
      aria-labelledby="update-dialog-title"
    >
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-zinc-700 bg-[#0d0d10] shadow-2xl">
        <div className="flex items-start justify-between gap-4 border-b border-ink-800 px-6 py-5">
          <div>
            <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-400">
              Update Available
            </div>
            <h2
              id="update-dialog-title"
              className="mt-1.5 text-lg font-semibold tracking-tight text-white"
            >
              YouAndTik {update.latestTag || `v${update.latestVersion}`}
            </h2>
            <p className="mt-1 text-xs text-zinc-400">
              You are running{' '}
              <span className="font-mono text-zinc-200">v{update.currentVersion}</span>. A newer
              release is available on GitHub.
            </p>
          </div>
          {!isBusy && (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Close update prompt"
              className="rounded-lg p-1.5 text-zinc-500 transition hover:bg-ink-850 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        <div className="space-y-4 px-6 py-5">
          {update.asset && (
            <div className="flex items-center justify-between rounded-xl border border-ink-700 bg-ink-950 px-3.5 py-2.5 font-mono text-[11px] text-zinc-300">
              <span className="truncate">{update.asset.name}</span>
              <span className="ml-3 shrink-0 text-zinc-500">
                {update.asset.sizeBytes > 0 ? formatMb(update.asset.sizeBytes) : 'installer'}
              </span>
            </div>
          )}

          {update.releaseNotes && (
            <div>
              <button
                type="button"
                onClick={() => setShowNotes((v) => !v)}
                className="text-xs text-zinc-400 transition hover:text-white"
              >
                {showNotes ? 'Hide release notes' : 'Show release notes'}
              </button>
              {showNotes && (
                <pre className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap rounded-xl border border-ink-800 bg-ink-950 p-3 font-mono text-[11px] leading-5 text-zinc-300">
                  {update.releaseNotes}
                </pre>
              )}
            </div>
          )}

          {(dl?.phase === 'downloading' || dl?.phase === 'verifying') && (
            <div className="space-y-2 rounded-xl border border-ink-700 bg-ink-950 p-3.5">
              <div className="flex items-center justify-between text-xs">
                <span className="inline-flex items-center gap-2 text-zinc-200">
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  {dl.phase === 'verifying' ? 'Verifying installer...' : 'Downloading update...'}
                </span>
                <span className="font-mono text-[11px] text-zinc-400">
                  {dl.totalBytes > 0
                    ? `${formatMb(dl.bytesDownloaded)} / ${formatMb(dl.totalBytes)} (${dl.percent}%)`
                    : `${formatMb(dl.bytesDownloaded)}`}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-ink-800">
                <div
                  className="h-full rounded-full bg-white transition-all duration-200"
                  style={{ width: `${dl.phase === 'verifying' ? 100 : Math.max(4, dl.percent)}%` }}
                />
              </div>
            </div>
          )}

          {(dl?.phase === 'ready' || dl?.phase === 'launched') && (
            <div className="flex items-center gap-2 rounded-xl border border-zinc-600 bg-ink-950 px-3.5 py-3 text-xs text-white">
              <Check className="h-4 w-4 shrink-0" />
              <span>Installer verified &amp; launching. Closing YouAndTik to complete the update...</span>
            </div>
          )}

          {dl?.phase === 'error' && (
            <div className="rounded-xl border border-zinc-600 bg-ink-950 px-3.5 py-3 text-xs text-zinc-200">
              <span className="font-semibold text-white">Update failed:</span> {dl.error}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-ink-800 bg-ink-950/60 px-6 py-4">
          <button
            type="button"
            onClick={() => openExternalUrl(update.releaseUrl)}
            className="inline-flex items-center gap-1.5 text-xs text-zinc-400 transition hover:text-white"
          >
            Release page
            <ArrowUpRight className="h-3.5 w-3.5" />
          </button>

          <div className="flex items-center gap-2">
            {!isBusy && dl?.phase !== 'launched' && (
              <button
                type="button"
                onClick={onDismiss}
                className="rounded-lg border border-ink-700 bg-ink-900 px-3.5 py-2 text-xs font-medium text-zinc-300 transition hover:border-zinc-500 hover:text-white"
              >
                Later
              </button>
            )}
            {update.asset ? (
              <button
                type="button"
                onClick={handleUpdateNow}
                disabled={isBusy || dl?.phase === 'launched'}
                className="inline-flex items-center gap-1.5 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-black transition hover:bg-zinc-200 disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" />
                {dl?.phase === 'error' ? 'Retry' : isBusy ? 'Updating...' : 'Update now'}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => openExternalUrl(update.releaseUrl)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-black transition hover:bg-zinc-200"
              >
                Open GitHub
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
