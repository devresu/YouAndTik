import React, { useEffect, useState } from 'react';

interface StartupSplashProps {
  onDone: () => void;
}

export function StartupSplash({ onDone }: StartupSplashProps) {
  const [exiting, setExiting] = useState(false);

  useEffect(() => {
    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const holdMs = prefersReduced ? 120 : 1020;
    const exitMs = prefersReduced ? 80 : 340;

    const t1 = window.setTimeout(() => setExiting(true), holdMs);
    const t2 = window.setTimeout(() => onDone(), holdMs + exitMs);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [onDone]);

  return (
    <div
      className={`fixed inset-0 z-50 flex flex-col items-center justify-center bg-[#09090b] transition-all duration-300 ease-out ${
        exiting ? 'opacity-0 scale-[1.03] pointer-events-none' : 'opacity-100 scale-100'
      }`}
      aria-label="Starting YouAndTik"
    >
      {/* Subtle monochrome optical vignette */}
      <div
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'radial-gradient(circle at 50% 48%, rgba(255,255,255,0.065) 0%, rgba(9,9,11,0) 48%)',
        }}
      />

      {/* Horizontal razor scanline */}
      <div className="pointer-events-none relative flex h-40 w-80 items-center justify-center overflow-hidden">
        <div className="animate-scan-sweep absolute h-px w-full bg-gradient-to-r from-transparent via-white/70 to-transparent" />

        {/* Orbital hairline ring */}
        <svg
          viewBox="0 0 160 160"
          className="animate-ring-expand absolute h-36 w-36 text-white/30"
          fill="none"
        >
          <circle cx="80" cy="80" r="68" stroke="currentColor" strokeWidth="0.75" strokeDasharray="6 6" />
          <circle cx="80" cy="80" r="52" stroke="currentColor" strokeWidth="0.75" />
        </svg>

        {/* Precision emblem stroke draw */}
        <svg viewBox="0 0 64 64" className="relative h-14 w-14 text-white" fill="none">
          <rect
            x="6"
            y="6"
            width="52"
            height="52"
            rx="14"
            stroke="currentColor"
            strokeWidth="1.8"
            className="animate-stroke-draw"
          />
          <path
            d="M23 20.5L45 32L23 43.5V20.5Z"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinejoin="round"
            className="animate-stroke-draw"
          />
          <path
            d="M31.5 18V46"
            stroke="#09090b"
            strokeWidth="3.2"
            strokeLinecap="round"
          />
          <path
            d="M31.5 22V42"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
            opacity="0.7"
          />
        </svg>
      </div>

      <div className="animate-word-rise mt-1 text-center">
        <div className="text-[15px] font-semibold tracking-[0.28em] text-white">YOUANDTIK</div>
        <div className="mt-2 font-mono text-[10px] uppercase tracking-[0.24em] text-zinc-500">
          MCP Studio · YouTube &amp; TikTok
        </div>
      </div>
    </div>
  );
}
