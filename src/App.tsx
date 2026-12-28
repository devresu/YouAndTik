import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, SlidersHorizontal, Terminal } from 'lucide-react';
import type { ActivityEvent, BridgeStatus } from './types';
import { bridgeApi, restartBridge } from './lib/bridge';
import { BrandMark } from './components/Icons';
import { StartupSplash } from './components/StartupSplash';
import { ConsoleTab } from './components/ConsoleTab';
import { ManagementTab } from './components/ManagementTab';

type TabId = 'console' | 'management';

export function App() {
  const [showSplash, setShowSplash] = useState(true);
  const [activeTab, setActiveTab] = useState<TabId>('management');
  const [status, setStatus] = useState<BridgeStatus | null>(null);
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [bridgeError, setBridgeError] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);

  const loadStatus = useCallback(async (force = false) => {
    try {
      const next = await bridgeApi.getStatus(force);
      setStatus(next);
      setBridgeError(null);
      return true;
    } catch (err) {
      setBridgeError(err instanceof Error ? err.message : String(err));
      setStatus((prev) => (prev ? { ...prev, bridgeOnline: false } : null));
      return false;
    }
  }, []);

  const loadEvents = useCallback(async () => {
    try {
      const { events: recent } = await bridgeApi.getEvents(200);
      setEvents(recent);
    } catch {
      // handled by status banner
    }
  }, []);

  // Poll briefly while the Tauri-spawned Node bridge finishes binding its port on startup
  useEffect(() => {
    let cancelled = false;
    let attempt = 0;

    async function bootstrap() {
      while (!cancelled && attempt < 20) {
        const ok = await loadStatus();
        if (ok) {
          await loadEvents();
          return;
        }
        attempt += 1;
        await new Promise((r) => setTimeout(r, 350));
      }
    }

    bootstrap();
    return () => {
      cancelled = true;
    };
  }, [loadStatus, loadEvents]);

  // Live SSE event stream from bridge
  useEffect(() => {
    if (!status?.bridgeOnline) return;
    let es: EventSource | null = null;
    let disposed = false;

    bridgeApi
      .getEventsStreamUrl()
      .then((url) => {
        if (disposed) return;
        es = new EventSource(url);
        es.onmessage = (msg) => {
          try {
            const evt = JSON.parse(msg.data) as ActivityEvent;
            setEvents((prev) => {
              if (prev.some((p) => p.id === evt.id)) return prev;
              return [...prev.slice(-249), evt];
            });
          } catch {
            // ignore malformed event
          }
        };
      })
      .catch(() => {
        // fallback handled by manual refresh
      });

    return () => {
      disposed = true;
      es?.close();
    };
  }, [status?.bridgeOnline]);

  // Periodically refresh status so external MCP account/recording updates show up automatically
  useEffect(() => {
    if (!status?.bridgeOnline) return;
    const id = window.setInterval(() => {
      loadStatus(false);
    }, 10_000);
    return () => window.clearInterval(id);
  }, [status?.bridgeOnline, loadStatus]);

  async function handleClearEvents() {
    await bridgeApi.clearEvents();
    setEvents([]);
  }

  async function handleRestartBridge() {
    setReconnecting(true);
    try {
      await restartBridge();
      await new Promise((r) => setTimeout(r, 600));
      await loadStatus();
      await loadEvents();
    } catch (err) {
      setBridgeError(err instanceof Error ? err.message : String(err));
    } finally {
      setReconnecting(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#09090b] text-[#fafafa]">
      {showSplash && <StartupSplash onDone={() => setShowSplash(false)} />}

      <div className="mx-auto flex min-h-screen max-w-6xl flex-col px-6 pb-10 pt-5">
        {/* Top Chrome */}
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-ink-800 pb-4">
          <div className="flex items-center gap-3">
            <BrandMark className="h-7 w-7 text-white" />
            <div className="leading-none">
              <div className="text-sm font-semibold tracking-tight text-white">YouAndTik</div>
              <div className="mt-1 font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-500">
                MCP Studio
              </div>
            </div>
          </div>

          {/* 2 Tabs: Console & Management */}
          <nav
            aria-label="Primary navigation"
            className="inline-flex rounded-xl border border-ink-700 bg-ink-900/90 p-1"
          >
            <button
              type="button"
              onClick={() => setActiveTab('console')}
              className={`inline-flex items-center gap-2 rounded-lg px-4 py-1.5 text-xs font-medium transition ${
                activeTab === 'console'
                  ? 'bg-white text-black shadow-sm'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              <Terminal className="h-3.5 w-3.5" />
              Console
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('management')}
              className={`inline-flex items-center gap-2 rounded-lg px-4 py-1.5 text-xs font-medium transition ${
                activeTab === 'management'
                  ? 'bg-white text-black shadow-sm'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              Management
            </button>
          </nav>

          {/* Status badge */}
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-2 rounded-full border border-ink-700 bg-ink-900 px-3 py-1 font-mono text-[11px] text-zinc-300">
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  status?.bridgeOnline ? 'bg-white animate-pulse-dot' : 'bg-zinc-600'
                }`}
              />
              {status?.bridgeOnline ? 'Online' : 'Connecting'}
            </span>
          </div>
        </header>

        {bridgeError && !status?.bridgeOnline && (
          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-600 bg-ink-900 px-4 py-3 text-xs text-zinc-200">
            <div>
              <span className="font-semibold text-white">Local bridge offline:</span> {bridgeError}
            </div>
            <button
              type="button"
              onClick={handleRestartBridge}
              disabled={reconnecting}
              className="inline-flex items-center gap-1.5 rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-black hover:bg-zinc-200 disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${reconnecting ? 'animate-spin' : ''}`} />
              Retry
            </button>
          </div>
        )}

        <main className="mt-6 flex-1">
          {activeTab === 'console' ? (
            <ConsoleTab
              status={status}
              events={events}
              onClearEvents={handleClearEvents}
              onRefreshStatus={async () => {
                await loadStatus(true);
              }}
              onGoToManagement={() => setActiveTab('management')}
            />
          ) : (
            <ManagementTab
              status={status}
              onRefreshStatus={async () => {
                await loadStatus(true);
              }}
            />
          )}
        </main>
      </div>
    </div>
  );
}

export default App;
