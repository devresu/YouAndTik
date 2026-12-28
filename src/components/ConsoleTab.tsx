import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Pause,
  Play,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { ActivityEvent, BridgeStatus, DependenciesReport, EventSource, McpSelfTestResult } from '../types';
import { bridgeApi } from '../lib/bridge';

interface ConsoleTabProps {
  status: BridgeStatus | null;
  events: ActivityEvent[];
  onClearEvents: () => Promise<void>;
  onRefreshStatus: () => Promise<void>;
  onGoToManagement: () => void;
}

type AgentKey = 'antigravity' | 'claudeDesktop' | 'claudeCode';

const SOURCE_FILTERS: Array<{ id: 'all' | EventSource; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'mcp', label: 'MCP' },
  { id: 'record', label: 'Record' },
  { id: 'audio', label: 'Audio' },
  { id: 'vfx', label: 'VFX' },
  { id: 'video', label: 'Edit' },
  { id: 'browser', label: 'Sign-In' },
  { id: 'youtube', label: 'YouTube' },
  { id: 'tiktok', label: 'TikTok' },
];

export function ConsoleTab({
  status,
  events,
  onClearEvents,
  onRefreshStatus,
  onGoToManagement,
}: ConsoleTabProps) {
  const [selectedAgent, setSelectedAgent] = useState<AgentKey>('antigravity');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [sourceFilter, setSourceFilter] = useState<'all' | EventSource>('all');
  const [search, setSearch] = useState('');
  const [paused, setPaused] = useState(false);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [selfTesting, setSelfTesting] = useState(false);
  const [selfTestResult, setSelfTestResult] = useState<McpSelfTestResult | null>(null);
  const [showToolsList, setShowToolsList] = useState(false);
  const [deps, setDeps] = useState<DependenciesReport | null>(null);
  const [installingDeps, setInstallingDeps] = useState(false);
  const [showDeps, setShowDeps] = useState(false);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!status?.bridgeOnline) return;
    bridgeApi
      .getDependencies()
      .then((report) => {
        setDeps(report);
        if (!report.allRequiredOk) setShowDeps(true);
      })
      .catch(() => {});
  }, [status?.bridgeOnline]);

  async function handleInstallDeps() {
    setInstallingDeps(true);
    try {
      const res = await bridgeApi.installDependencies();
      setDeps(res.status);
    } catch {
      // Errors also stream directly into the live Console tab
    } finally {
      setInstallingDeps(false);
    }
  }

  const filteredEvents = useMemo(() => {
    const q = search.trim().toLowerCase();
    return events.filter((evt) => {
      if (errorsOnly && evt.level !== 'error') return false;
      if (sourceFilter !== 'all' && evt.source !== sourceFilter) return false;
      if (!q) return true;
      return (
        evt.message.toLowerCase().includes(q) ||
        evt.action.toLowerCase().includes(q) ||
        evt.source.toLowerCase().includes(q)
      );
    });
  }, [events, sourceFilter, search, errorsOnly]);

  useEffect(() => {
    if (!paused) {
      logEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [filteredEvents.length, paused]);

  const accounts = status?.accounts ?? [];
  const ytCount = accounts.filter((a) => a.platform === 'youtube').length;
  const ttCount = accounts.filter((a) => a.platform === 'tiktok').length;
  const enabledCount = accounts.filter((a) => a.aiPostingEnabled).length;

  async function handleCopy(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
      } finally {
        document.body.removeChild(ta);
      }
    }
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
  }

  async function handleSelfTest() {
    setSelfTesting(true);
    try {
      const res = await bridgeApi.runMcpSelfTest();
      setSelfTestResult(res);
    } catch (err) {
      setSelfTestResult({
        ok: false,
        tools: [],
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSelfTesting(false);
    }
  }

  const activeConfig = status?.agentConfigs[selectedAgent];
  const copyValue =
    selectedAgent === 'claudeCode'
      ? status?.agentConfigs.claudeCode.command ?? ''
      : activeConfig?.json ?? '';

  return (
    <div className="animate-panel-in space-y-6">
      {/* Compact metrics strip */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="rounded-2xl border border-ink-700 bg-ink-900/70 p-5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500">
              MCP Server
            </span>
            <span className="flex items-center gap-1.5 font-mono text-[11px] text-zinc-300">
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  status?.bridgeOnline ? 'bg-white animate-pulse-dot' : 'bg-zinc-600'
                }`}
              />
              {status?.bridgeOnline ? 'stdio ready' : 'offline'}
            </span>
          </div>
          <div className="mt-3 flex items-baseline justify-between gap-3">
            <div>
              <div className="text-2xl font-semibold tracking-tight text-white">
                {selfTestResult?.ok ? `${selfTestResult.tools.length} tools` : '38 tools'}
              </div>
              <div className="mt-0.5 text-xs text-zinc-500">
                {selfTestResult
                  ? selfTestResult.ok
                    ? 'Handshake verified'
                    : 'Self-test failed'
                  : 'Record, Audio, 3D, VFX & Post'}
              </div>
            </div>
            <button
              onClick={handleSelfTest}
              disabled={selfTesting || !status?.bridgeOnline}
              className="inline-flex items-center gap-1.5 rounded-lg border border-ink-700 bg-ink-850 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-500 hover:text-white disabled:opacity-40"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${selfTesting ? 'animate-spin' : ''}`} />
              {selfTesting ? 'Testing' : 'Self-test'}
            </button>
          </div>
          {selfTestResult && !selfTestResult.ok && (
            <div className="mt-3 rounded-lg border border-zinc-700 bg-ink-950 px-3 py-2 font-mono text-[11px] text-zinc-300">
              {selfTestResult.error}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={onGoToManagement}
          className="group rounded-2xl border border-ink-700 bg-ink-900/70 p-5 text-left transition hover:border-zinc-500"
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500">
              Connected Accounts
            </span>
            <span className="text-[11px] text-zinc-500 transition group-hover:text-zinc-200">
              Manage →
            </span>
          </div>
          <div className="mt-3 text-2xl font-semibold tracking-tight text-white">
            {accounts.length}{' '}
            <span className="text-sm font-normal text-zinc-500">
              ({enabledCount} AI-enabled)
            </span>
          </div>
          <div className="mt-0.5 text-xs text-zinc-500">
            {ytCount} YouTube · {ttCount} TikTok
          </div>
        </button>

        <div className="rounded-2xl border border-ink-700 bg-ink-900/70 p-5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500">
              Studio Engine
            </span>
            <button
              type="button"
              onClick={onRefreshStatus}
              className="text-[11px] text-zinc-500 transition hover:text-zinc-200"
            >
              Recheck
            </button>
          </div>
          <div className="mt-3 flex items-center gap-2 text-2xl font-semibold tracking-tight text-white">
            <span>{status?.videoTools.ffmpegAvailable ? 'Ready' : 'Missing'}</span>
            {Boolean(status?.activeRecordings?.length) && (
              <span className="inline-flex items-center gap-1 rounded-full border border-white/40 bg-white/10 px-2 py-0.5 font-mono text-[10px] font-medium text-white">
                <span className="h-1.5 w-1.5 rounded-full bg-white animate-pulse-dot" />
                REC
              </span>
            )}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1.5 font-mono text-[10px]">
            <span className="rounded border border-ink-700 bg-ink-950 px-1.5 py-0.5 text-zinc-300">
              FFmpeg {status?.videoTools.ffmpegAvailable ? 'OK' : 'Off'}
            </span>
            <span className="rounded border border-ink-700 bg-ink-950 px-1.5 py-0.5 text-zinc-300">
              Voice {status?.voiceEngineReady ? 'Neural' : 'SAPI'}
            </span>
            <span className="rounded border border-ink-700 bg-ink-950 px-1.5 py-0.5 text-zinc-300">
              VFX {status?.detectedBrowser ? status.detectedBrowser.name : 'Off'}
            </span>
            <span className="rounded border border-ink-700 bg-ink-950 px-1.5 py-0.5 text-zinc-300">
              3D {deps?.items.find((i) => i.id === 'babylon')?.ok ? 'Babylon' : 'Off'}
            </span>
            {deps?.items.find((i) => i.id === 'blender')?.ok && (
              <span className="rounded border border-ink-700 bg-ink-950 px-1.5 py-0.5 text-zinc-300">
                Blender OK
              </span>
            )}
            <button
              type="button"
              onClick={() => setShowDeps((v) => !v)}
              className="rounded border border-ink-700 bg-ink-950 px-1.5 py-0.5 text-zinc-400 transition hover:border-zinc-500 hover:text-white"
            >
              {showDeps ? 'Hide deps' : 'Deps'}
            </button>
          </div>
        </div>
      </div>

      {/* Collapsible Studio Dependencies Panel (SFX, VFX, 3D, Voice, Browser) */}
      {showDeps && deps && (
        <section className="rounded-2xl border border-ink-700 bg-ink-900/70 p-5 animate-panel-in">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-medium text-white">Studio Dependencies</h2>
              <p className="mt-0.5 text-xs text-zinc-500">
                Bundled engines work offline immediately; click Install missing for optional neural voices or browser fallback.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => bridgeApi.getDependencies().then(setDeps).catch(() => {})}
                className="inline-flex items-center gap-1.5 rounded-lg border border-ink-700 bg-ink-950 px-3 py-1.5 text-xs text-zinc-300 transition hover:border-zinc-500 hover:text-white"
              >
                <RefreshCw className="h-3 w-3" />
                Recheck
              </button>
              {deps.missingAutoInstallable.length > 0 && (
                <button
                  type="button"
                  onClick={handleInstallDeps}
                  disabled={installingDeps}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-white px-3.5 py-1.5 text-xs font-semibold text-black transition hover:bg-zinc-200 disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  {installingDeps ? 'Installing...' : 'Install missing'}
                </button>
              )}
            </div>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-2 md:grid-cols-3">
            {deps.items.map((item) => (
              <div
                key={item.id}
                className="rounded-xl border border-ink-800 bg-ink-950 px-3.5 py-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-medium text-zinc-100">{item.label}</span>
                  <span
                    className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
                      item.ok
                        ? 'border border-zinc-600 text-zinc-200'
                        : item.required
                        ? 'bg-white font-semibold text-black'
                        : 'border border-ink-700 text-zinc-500'
                    }`}
                  >
                    {item.ok ? (item.bundled ? 'bundled' : 'ready') : item.required ? 'missing' : 'optional'}
                  </span>
                </div>
                <div className="mt-1 truncate font-mono text-[10.5px] text-zinc-500" title={item.detail}>
                  {item.detail}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Live MCP Console */}
      <section className="overflow-hidden rounded-2xl border border-ink-700 bg-ink-900/70">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-ink-700 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <Terminal className="h-4 w-4 text-zinc-300" />
            <h2 className="text-sm font-medium text-white">Live Console</h2>
            <span className="rounded-full border border-ink-700 bg-ink-950 px-2 py-0.5 font-mono text-[10px] text-zinc-400">
              {filteredEvents.length}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter logs..."
                className="w-40 rounded-lg border border-ink-700 bg-ink-950 py-1.5 pl-8 pr-3 text-xs text-zinc-100 placeholder-zinc-600 outline-none transition focus:border-zinc-500"
              />
            </div>

            <button
              onClick={() => setErrorsOnly((v) => !v)}
              className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                errorsOnly
                  ? 'border-white bg-white text-black'
                  : 'border-ink-700 bg-ink-950 text-zinc-400 hover:text-white'
              }`}
            >
              Errors
            </button>

            <button
              onClick={() => setPaused((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg border border-ink-700 bg-ink-950 px-2.5 py-1.5 text-xs text-zinc-300 transition hover:border-zinc-500 hover:text-white"
              title={paused ? 'Resume auto-scroll' : 'Pause auto-scroll'}
            >
              {paused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
              {paused ? 'Resume' : 'Live'}
            </button>

            <button
              onClick={onClearEvents}
              className="inline-flex items-center gap-1 rounded-lg border border-ink-700 bg-ink-950 px-2.5 py-1.5 text-xs text-zinc-400 transition hover:border-zinc-500 hover:text-white"
              title="Clear console"
            >
              <Trash2 className="h-3 w-3" />
              Clear
            </button>
          </div>
        </div>

        {/* Source filter bar */}
        <div className="flex items-center gap-1.5 overflow-x-auto border-b border-ink-700/70 bg-ink-950/60 px-5 py-2">
          {SOURCE_FILTERS.map((f) => (
            <button
              key={f.id}
              onClick={() => setSourceFilter(f.id)}
              className={`rounded-md px-2.5 py-1 font-mono text-[11px] transition ${
                sourceFilter === f.id
                  ? 'bg-white text-black font-medium'
                  : 'text-zinc-500 hover:bg-ink-850 hover:text-zinc-200'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        {/* Log viewport */}
        <div className="h-64 overflow-y-auto bg-ink-950 px-5 py-3 font-mono text-xs leading-6">
          {filteredEvents.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center text-center text-zinc-600">
              <p className="text-zinc-400">No events yet.</p>
              <p className="mt-1 max-w-md text-[11px] text-zinc-600">
                Activity from Antigravity, Claude Desktop, Claude Code, OAuth sign-ins, video renders,
                and uploads streams here in real time.
              </p>
            </div>
          ) : (
            filteredEvents.map((evt) => {
              const time = new Date(evt.timestamp).toLocaleTimeString([], {
                hour12: false,
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              });
              const levelStyle =
                evt.level === 'error'
                  ? 'text-white font-semibold'
                  : evt.level === 'success'
                  ? 'text-zinc-200'
                  : evt.level === 'warn'
                  ? 'text-zinc-300'
                  : 'text-zinc-400';

              const dotStyle =
                evt.level === 'error'
                  ? 'bg-white ring-2 ring-zinc-500'
                  : evt.level === 'success'
                  ? 'bg-zinc-100'
                  : evt.level === 'warn'
                  ? 'bg-zinc-400'
                  : 'bg-zinc-600';

              return (
                <div
                  key={evt.id}
                  className="grid grid-cols-[68px_14px_76px_1fr] items-baseline gap-2 border-b border-ink-850/70 py-1.5 last:border-0"
                >
                  <span className="text-[11px] text-zinc-600">{time}</span>
                  <span className={`inline-block h-1.5 w-1.5 self-center rounded-full ${dotStyle}`} />
                  <span className="truncate text-[10px] uppercase tracking-wider text-zinc-500">
                    {evt.source}
                  </span>
                  <span className={`break-words ${levelStyle}`}>
                    {evt.message}
                  </span>
                </div>
              );
            })
          )}
          <div ref={logEndRef} />
        </div>
      </section>

      {/* Connect AI Agents Panel */}
      <section className="rounded-2xl border border-ink-700 bg-ink-900/70 p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-medium text-white">Connect an AI Agent</h2>
            <p className="mt-0.5 text-xs text-zinc-500">
              Add this local MCP server to Antigravity, Claude Desktop, or Claude Code.
            </p>
          </div>
          <div className="inline-flex rounded-xl border border-ink-700 bg-ink-950 p-1">
            {([
              ['antigravity', 'Antigravity'],
              ['claudeDesktop', 'Claude Desktop'],
              ['claudeCode', 'Claude Code'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setSelectedAgent(key)}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  selectedAgent === key
                    ? 'bg-white text-black'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-4 overflow-hidden rounded-xl border border-ink-700 bg-ink-950">
          <div className="flex items-center justify-between border-b border-ink-800 px-4 py-2.5">
            <span className="truncate font-mono text-[11px] text-zinc-500">
              {selectedAgent === 'claudeCode'
                ? 'Run once in your terminal'
                : status?.agentConfigs[selectedAgent].configPath ?? 'mcp_config.json'}
            </span>
            <button
              onClick={() => handleCopy(selectedAgent, copyValue)}
              disabled={!copyValue}
              className="inline-flex items-center gap-1.5 rounded-md border border-ink-700 bg-ink-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-zinc-500 hover:text-white disabled:opacity-40"
            >
              {copiedKey === selectedAgent ? (
                <>
                  <Check className="h-3 w-3" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" />
                  Copy
                </>
              )}
            </button>
          </div>
          <pre className="overflow-x-auto p-4 font-mono text-[11.5px] leading-5 text-zinc-200">
            {copyValue || 'Waiting for local bridge...'}
          </pre>
        </div>

        {selfTestResult?.ok && selfTestResult.tools.length > 0 && (
          <div className="mt-4">
            <button
              type="button"
              onClick={() => setShowToolsList((v) => !v)}
              className="text-[11px] text-zinc-400 transition hover:text-white"
            >
              {showToolsList ? 'Hide' : 'Show'} {selfTestResult.tools.length} verified MCP tools
            </button>
            {showToolsList && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {selfTestResult.tools.map((tool) => (
                  <span
                    key={tool}
                    className="rounded-md border border-ink-700 bg-ink-950 px-2 py-0.5 font-mono text-[10.5px] text-zinc-400"
                  >
                    {tool}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
