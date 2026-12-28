import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { detectChromiumBrowser } from './browser.js';
import type { WordTimestamp } from './audio.js';
import { getStudioSubdir, requireFfmpeg, runCommand, safeFileName } from './media-bin.js';
import { logEvent } from './store.js';

export type CaptionStylePreset =
  | 'hormozi_pop'
  | 'karaoke_fill'
  | 'neon_glow'
  | 'clean_minimal'
  | 'typewriter'
  | 'comic_slam'
  | 'cinema_sub';

export interface CaptionSegment {
  text: string;
  startSec: number;
  endSec: number;
}

export interface CaptionOptions {
  style?: CaptionStylePreset;
  words?: WordTimestamp[];
  wordsJsonPath?: string;
  segments?: CaptionSegment[];
  srtPath?: string;
  scriptText?: string;
  totalDurationSec?: number;
  fontName?: string;
  fontSize?: number;
  primaryColor?: string; // #RRGGBB
  highlightColor?: string; // #RRGGBB
  outlineColor?: string; // #RRGGBB
  position?: 'top' | 'center' | 'lower_third' | 'bottom';
  marginV?: number;
  uppercase?: boolean;
  maxWordsPerGroup?: number;
  safeZone?: boolean;
}

/** Converts #RRGGBB to ASS &HAABBGGRR& (alpha 00 = opaque, FF = transparent). */
function hexToAss(hex: string, alphaHex = '00'): string {
  const clean = hex.replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return `&H${alphaHex}FFFFFF`;
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  return `&H${alphaHex}${b}${g}${r}`.toUpperCase();
}

function formatAssTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = Math.floor(clamped % 60);
  const cs = Math.min(99, Math.round((clamped - Math.floor(clamped)) * 100));
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(text: string): string {
  return text.replace(/\\/g, '').replace(/[{}]/g, '').replace(/\r?\n/g, '\\N');
}

function parseSrtTime(ts: string): number {
  const m = ts.trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

function parseSrtFile(filePath: string): WordTimestamp[] {
  const raw = fs.readFileSync(filePath, 'utf8');
  const blocks = raw.split(/\r?\n\r?\n+/);
  const words: WordTimestamp[] = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx === -1) continue;
    const [startRaw, endRaw] = lines[timeLineIdx].split('-->');
    const startSec = parseSrtTime(startRaw);
    const endSec = Math.max(startSec + 0.15, parseSrtTime(endRaw));
    const text = lines.slice(timeLineIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
    const toks = text.split(/\s+/).filter(Boolean);
    if (toks.length === 0) continue;
    const step = ((endSec - startSec) * 1000) / toks.length;
    toks.forEach((tok, idx) => {
      words.push({
        text: tok,
        startMs: Math.round(startSec * 1000 + idx * step),
        endMs: Math.round(startSec * 1000 + (idx + 1) * step),
      });
    });
  }
  return words;
}

function segmentsToWords(segments: CaptionSegment[]): WordTimestamp[] {
  const out: WordTimestamp[] = [];
  for (const seg of segments) {
    const toks = seg.text.trim().split(/\s+/).filter(Boolean);
    if (!toks.length) continue;
    const spanMs = Math.max(150, (seg.endSec - seg.startSec) * 1000);
    const step = spanMs / toks.length;
    toks.forEach((t, i) => {
      out.push({
        text: t,
        startMs: Math.round(seg.startSec * 1000 + i * step),
        endMs: Math.round(seg.startSec * 1000 + (i + 1) * step),
      });
    });
  }
  return out;
}

function resolveWordTimestamps(opts: CaptionOptions): WordTimestamp[] {
  if (opts.words && opts.words.length > 0) return opts.words;
  if (opts.wordsJsonPath && fs.existsSync(opts.wordsJsonPath)) {
    const parsed = JSON.parse(fs.readFileSync(opts.wordsJsonPath, 'utf8')) as WordTimestamp[];
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  }
  if (opts.srtPath && fs.existsSync(opts.srtPath)) {
    return parseSrtFile(opts.srtPath);
  }
  if (opts.segments && opts.segments.length > 0) {
    return segmentsToWords(opts.segments);
  }
  if (opts.scriptText && opts.totalDurationSec && opts.totalDurationSec > 0) {
    const toks = opts.scriptText.trim().split(/\s+/).filter(Boolean);
    const totalWeight = toks.reduce((a, w) => a + Math.max(2, w.length), 0);
    let cursor = 0;
    return toks.map((t) => {
      const dur = (Math.max(2, t.length) / totalWeight) * opts.totalDurationSec! * 1000;
      const startMs = Math.round(cursor);
      cursor += dur;
      return { text: t, startMs, endMs: Math.round(cursor) };
    });
  }
  return [];
}

export function buildAssCaptions(
  opts: CaptionOptions,
  width: number,
  height: number,
  outAssPath: string
): string | null {
  const words = resolveWordTimestamps(opts);
  if (words.length === 0) return null;

  const preset = opts.style ?? 'hormozi_pop';
  const isVertical = height > width;
  const baseFont =
    opts.fontName ||
    (preset === 'hormozi_pop' || preset === 'comic_slam'
      ? 'Impact'
      : preset === 'cinema_sub'
      ? 'Georgia'
      : 'Segoe UI');

  const defaultFontSize =
    preset === 'hormozi_pop' || preset === 'comic_slam'
      ? Math.round(Math.min(width, height) * (isVertical ? 0.082 : 0.072))
      : preset === 'neon_glow'
      ? Math.round(Math.min(width, height) * 0.068)
      : preset === 'cinema_sub'
      ? Math.round(Math.min(width, height) * 0.044)
      : Math.round(Math.min(width, height) * 0.056);
  const fontSize = opts.fontSize ?? defaultFontSize;

  const primaryHex =
    opts.primaryColor ||
    (preset === 'cinema_sub' ? '#FFE875' : '#FFFFFF');
  const highlightHex =
    opts.highlightColor ||
    (preset === 'neon_glow' ? '#00F5FF' : preset === 'comic_slam' ? '#FF3D6E' : '#FFE500');
  const outlineHex = opts.outlineColor || '#000000';

  const uppercase = opts.uppercase ?? (preset === 'hormozi_pop' || preset === 'comic_slam' || preset === 'neon_glow');
  const maxWords = Math.max(1, Math.min(10, opts.maxWordsPerGroup ?? (preset === 'comic_slam' ? 2 : preset === 'hormozi_pop' ? 3 : preset === 'clean_minimal' || preset === 'cinema_sub' ? 7 : 4)));

  const position = opts.position ?? (preset === 'hormozi_pop' || preset === 'comic_slam' || preset === 'neon_glow' ? 'lower_third' : 'bottom');
  const alignment = position === 'top' ? 8 : position === 'center' ? 5 : 2;
  const defaultMarginV =
    position === 'center'
      ? 0
      : position === 'top'
      ? Math.round(height * (opts.safeZone === false ? 0.08 : isVertical ? 0.14 : 0.08))
      : position === 'lower_third'
      ? Math.round(height * (isVertical ? 0.25 : 0.16))
      : Math.round(height * (isVertical ? 0.19 : 0.07));
  const marginV = opts.marginV ?? defaultMarginV;

  const primaryAss = hexToAss(primaryHex, '00');
  const highlightAss = hexToAss(highlightHex, '00');
  const outlineAss = hexToAss(outlineHex, '00');
  const backAss = hexToAss('#000000', preset === 'clean_minimal' ? '70' : '99');

  const outlineWidth =
    preset === 'clean_minimal' ? 0 : preset === 'cinema_sub' ? 2 : preset === 'neon_glow' ? 5 : 6;
  const shadow = preset === 'clean_minimal' ? 0 : preset === 'cinema_sub' ? 2 : 4;
  const borderStyle = preset === 'clean_minimal' ? 3 : 1;

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Main,${baseFont},${fontSize},${primaryAss},${highlightAss},${outlineAss},${backAss},${preset === 'cinema_sub' ? 0 : -1},0,0,0,100,100,${preset === 'cinema_sub' ? 2 : 1},0,${borderStyle},${outlineWidth},${shadow},${alignment},${Math.round(width * 0.08)},${Math.round(width * 0.08)},${marginV},1
Style: Glow,${baseFont},${fontSize},${highlightAss},${highlightAss},${highlightAss},&HFF000000,-1,0,0,0,100,100,1,0,1,10,0,${alignment},${Math.round(width * 0.08)},${Math.round(width * 0.08)},${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  // Group words into crisp readable phrases
  const groups: WordTimestamp[][] = [];
  let bucket: WordTimestamp[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    bucket.push(w);
    const endsPunct = /[.!?]$/.test(w.text);
    const next = words[i + 1];
    const gapBig = next ? next.startMs - w.endMs > 450 : false;
    if (bucket.length >= maxWords || endsPunct || gapBig) {
      groups.push(bucket);
      bucket = [];
    }
  }
  if (bucket.length > 0) groups.push(bucket);

  const lines: string[] = [];

  for (const grp of groups) {
    const gStart = grp[0].startMs / 1000;
    const gEnd = Math.max(gStart + 0.25, grp[grp.length - 1].endMs / 1000 + 0.08);
    const displayWord = (w: WordTimestamp) => escapeAssText(uppercase ? w.text.toUpperCase() : w.text);

    if (preset === 'hormozi_pop') {
      for (let activeIdx = 0; activeIdx < grp.length; activeIdx++) {
        const start = grp[activeIdx].startMs / 1000;
        const end = activeIdx < grp.length - 1 ? Math.max(start + 0.08, grp[activeIdx + 1].startMs / 1000) : gEnd;
        const text = grp
          .map((w, idx) => {
            const dw = displayWord(w);
            if (idx === activeIdx) {
              return `{\\c${highlightAss}\\fscx122\\fscy122\\t(0,90,\\fscx108\\fscy108)}${dw}{\\r}`;
            }
            return dw;
          })
          .join(' ');
        lines.push(`Dialogue: 1,${formatAssTime(start)},${formatAssTime(end)},Main,,0,0,0,,${text}`);
      }
    } else if (preset === 'karaoke_fill') {
      const text = grp
        .map((w) => {
          const cs = Math.max(8, Math.round((w.endMs - w.startMs) / 10));
          return `{\\kf${cs}}${displayWord(w)}`;
        })
        .join(' ');
      lines.push(`Dialogue: 1,${formatAssTime(gStart)},${formatAssTime(gEnd)},Main,,0,0,0,,{\\fad(60,60)\\c${highlightAss}\\2c${primaryAss}}${text}`);
    } else if (preset === 'neon_glow') {
      for (let activeIdx = 0; activeIdx < grp.length; activeIdx++) {
        const start = grp[activeIdx].startMs / 1000;
        const end = activeIdx < grp.length - 1 ? Math.max(start + 0.08, grp[activeIdx + 1].startMs / 1000) : gEnd;
        const plain = grp.map(displayWord).join(' ');
        const colored = grp
          .map((w, idx) => (idx === activeIdx ? `{\\c${highlightAss}\\fscx114\\fscy114}${displayWord(w)}{\\r}` : displayWord(w)))
          .join(' ');
        lines.push(`Dialogue: 0,${formatAssTime(start)},${formatAssTime(end)},Glow,,0,0,0,,{\\blur10\\3a&H55&\\1a&HFF&}${plain}`);
        lines.push(`Dialogue: 1,${formatAssTime(start)},${formatAssTime(end)},Main,,0,0,0,,{\\blur0.8}${colored}`);
      }
    } else if (preset === 'comic_slam') {
      const text = grp.map(displayWord).join(' ');
      const angle = (Math.floor(gStart * 7) % 3 - 1) * 3; // -3, 0, +3 deg
      lines.push(
        `Dialogue: 1,${formatAssTime(gStart)},${formatAssTime(gEnd)},Main,,0,0,0,,{\\frz${angle}\\fscx155\\fscy155\\t(0,110,\\fscx100\\fscy100)\\c${highlightAss}}${text}`
      );
    } else if (preset === 'typewriter') {
      for (let count = 1; count <= grp.length; count++) {
        const start = grp[count - 1].startMs / 1000;
        const end = count < grp.length ? Math.max(start + 0.08, grp[count].startMs / 1000) : gEnd;
        const text = grp.slice(0, count).map(displayWord).join(' ');
        lines.push(`Dialogue: 1,${formatAssTime(start)},${formatAssTime(end)},Main,,0,0,0,,${text}`);
      }
    } else if (preset === 'clean_minimal') {
      const text = grp.map(displayWord).join(' ');
      const yEnd = height - marginV;
      const yStart = yEnd + 18;
      const cx = Math.round(width / 2);
      const posTag = position === 'center' || position === 'top' ? '\\fad(120,100)' : `\\fad(120,100)\\move(${cx},${yStart},${cx},${yEnd},0,140)`;
      lines.push(`Dialogue: 1,${formatAssTime(gStart)},${formatAssTime(gEnd)},Main,,0,0,0,,{${posTag}}${text}`);
    } else {
      const text = grp.map(displayWord).join(' ');
      lines.push(`Dialogue: 1,${formatAssTime(gStart)},${formatAssTime(gEnd)},Main,,0,0,0,,{\\fad(120,120)}${text}`);
    }
  }

  fs.mkdirSync(path.dirname(outAssPath), { recursive: true });
  fs.writeFileSync(outAssPath, `${header}${lines.join('\n')}\n`, 'utf8');
  return outAssPath;
}

/* ==========================================================================
 * Alpha-Transparent VFX & Motion-Graphics Renderer (via default Chromium)
 * Supports built-in presets + AI-authored custom HTML/CSS/SVG/Canvas animations
 * ========================================================================== */

export type VfxPreset =
  | 'subscribe_callout'
  | 'lower_third'
  | 'title_card'
  | 'countdown'
  | 'particles_burst'
  | 'embers_float'
  | 'speed_lines'
  | 'shockwave_ring'
  | 'glitch_bars'
  | 'custom_html';

export interface CreateVfxInput {
  preset: VfxPreset;
  durationSec?: number;
  fps?: number;
  width?: number;
  height?: number;
  outputFormat?: 'webm_alpha' | 'mov_alpha' | 'mp4';
  outputFileName?: string;
  outputPath?: string;
  backgroundColor?: string; // used for mp4 mode
  title?: string;
  subtitle?: string;
  handle?: string;
  accentColor?: string;
  customHtml?: string; // Must expose window.__setTime(tSec, frame, totalFrames) for deterministic rendering
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildPresetHtml(input: CreateVfxInput, width: number, height: number): string {
  const accent = input.accentColor || '#FFFFFF';
  const title = escapeHtml(input.title || 'YOUR TITLE');
  const subtitle = escapeHtml(input.subtitle || '');
  const handle = escapeHtml(input.handle || '@channel');

  if (input.preset === 'custom_html') {
    if (!input.customHtml || !input.customHtml.trim()) {
      throw new Error('custom_html preset requires customHtml markup (expose window.__setTime(tSec, frame, totalFrames)).');
    }
    return input.customHtml;
  }

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${width}px; height: ${height}px; overflow: hidden;
    background: transparent;
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
  }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
  .stage {
    position: absolute; inset: 0;
    display: flex; align-items: center; justify-content: center;
  }
</style>
</head>
<body>
<canvas id="fx" width="${width}" height="${height}"></canvas>
<div class="stage" id="dom"></div>
<script>
const W = ${width}, H = ${height};
const PRESET = ${JSON.stringify(input.preset)};
const ACCENT = ${JSON.stringify(accent)};
const TITLE = ${JSON.stringify(title)};
const SUBTITLE = ${JSON.stringify(subtitle)};
const HANDLE = ${JSON.stringify(handle)};
const canvas = document.getElementById('fx');
const ctx = canvas.getContext('2d');
const dom = document.getElementById('dom');

function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }
function easeOutBack(x) {
  const c1 = 1.70158, c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
}
function easeOutCubic(x) { return 1 - Math.pow(1 - x, 3); }
function rng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = a + 0x6d2b79f5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
const r = rng(4219);
const particles = Array.from({ length: 140 }, (_, i) => ({
  angle: r() * Math.PI * 2,
  speed: 220 + r() * 760,
  size: 4 + r() * 14,
  rot: r() * Math.PI * 2,
  vrot: (r() - 0.5) * 14,
  x: r() * W,
  y: r() * H,
  vy: -(50 + r() * 140),
  vx: (r() - 0.5) * 40,
  hue: i % 3 === 0 ? ACCENT : i % 3 === 1 ? '#FFFFFF' : '#FFD60A',
  phase: r() * Math.PI * 2,
}));

window.__setTime = (t, frame, total) => {
  const dur = Math.max(0.01, total / ${Math.max(1, input.fps ?? 30)});
  const p = clamp(t / dur, 0, 1);
  ctx.clearRect(0, 0, W, H);
  dom.innerHTML = '';

  if (PRESET === 'particles_burst') {
    const cx = W / 2, cy = H / 2;
    for (const pt of particles) {
      const dist = pt.speed * easeOutCubic(p);
      const px = cx + Math.cos(pt.angle) * dist;
      const py = cy + Math.sin(pt.angle) * dist + 220 * p * p;
      const alpha = clamp(1 - p * 1.15, 0, 1);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(px, py);
      ctx.rotate(pt.rot + pt.vrot * t);
      ctx.fillStyle = pt.hue;
      ctx.shadowColor = pt.hue;
      ctx.shadowBlur = 14;
      ctx.fillRect(-pt.size / 2, -pt.size / 4, pt.size, pt.size / 2);
      ctx.restore();
    }
  } else if (PRESET === 'embers_float') {
    for (const pt of particles) {
      const y = ((pt.y + pt.vy * t) % H + H) % H;
      const x = pt.x + Math.sin(t * 2 + pt.phase) * 28 + pt.vx * t;
      const alpha = (0.35 + 0.65 * Math.sin(t * 4 + pt.phase) ** 2) * clamp(Math.min(p * 6, (1 - p) * 6, 1), 0, 1);
      ctx.save();
      ctx.globalAlpha = alpha;
      const grad = ctx.createRadialGradient(x, y, 0, x, y, pt.size * 1.4);
      grad.addColorStop(0, '#FFFFFF');
      grad.addColorStop(0.35, ACCENT === '#FFFFFF' ? '#FF9F1C' : ACCENT);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(x, y, pt.size * 1.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  } else if (PRESET === 'shockwave_ring') {
    const cx = W / 2, cy = H / 2;
    const maxR = Math.hypot(W, H) * 0.58;
    const e = easeOutCubic(p);
    const radius = 16 + maxR * e;
    const lw = Math.max(2, (1 - p) * 48);
    ctx.save();
    ctx.globalAlpha = clamp(1 - p, 0, 1);
    ctx.strokeStyle = ACCENT;
    ctx.shadowColor = ACCENT;
    ctx.shadowBlur = 40;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();
    // Secondary crisp ring
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = Math.max(1, (1 - p) * 14);
    ctx.beginPath();
    ctx.arc(cx, cy, radius * 0.78, 0, Math.PI * 2);
    ctx.stroke();
    // Center flare
    if (p < 0.35) {
      const fa = (1 - p / 0.35) * 0.85;
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, 240);
      g.addColorStop(0, 'rgba(255,255,255,' + fa + ')');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(cx, cy, 240, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  } else if (PRESET === 'speed_lines') {
    const cx = W / 2, cy = H / 2;
    const seedStep = Math.floor(t * 24);
    const sr = rng(9001 + seedStep * 31);
    const fade = clamp(Math.min(p * 8, (1 - p) * 8, 1), 0, 1);
    ctx.save();
    ctx.globalAlpha = fade * 0.9;
    for (let i = 0; i < 64; i++) {
      const ang = (i / 64) * Math.PI * 2 + (sr() - 0.5) * 0.08;
      const inner = Math.min(W, H) * (0.28 + sr() * 0.16);
      const outer = Math.hypot(W, H) * 0.65;
      ctx.strokeStyle = i % 5 === 0 ? ACCENT : '#FFFFFF';
      ctx.lineWidth = 2 + sr() * 9;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(ang) * inner, cy + Math.sin(ang) * inner);
      ctx.lineTo(cx + Math.cos(ang) * outer, cy + Math.sin(ang) * outer);
      ctx.stroke();
    }
    ctx.restore();
  } else if (PRESET === 'glitch_bars') {
    const sr = rng(1337 + Math.floor(t * 30) * 19);
    const fade = clamp(Math.min(p * 10, (1 - p) * 8, 1), 0, 1);
    ctx.save();
    ctx.globalAlpha = fade;
    for (let i = 0; i < 18; i++) {
      const y = sr() * H;
      const h = 4 + sr() * 38;
      const w = 120 + sr() * (W * 0.85);
      const x = (sr() - 0.2) * W;
      ctx.fillStyle = i % 3 === 0 ? 'rgba(0,245,255,0.65)' : i % 3 === 1 ? 'rgba(255,40,120,0.65)' : 'rgba(255,255,255,0.55)';
      ctx.fillRect(x, y, w, h);
    }
    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    for (let y = 0; y < H; y += 6) ctx.fillRect(0, y, W, 2);
    ctx.restore();
  } else if (PRESET === 'countdown') {
    const seq = ['3', '2', '1', 'GO'];
    const segLen = dur / seq.length;
    const idx = Math.min(seq.length - 1, Math.floor(t / segLen));
    const localP = (t - idx * segLen) / segLen;
    const scale = 0.7 + 0.55 * (1 - easeOutCubic(clamp(localP * 2.5, 0, 1)));
    const alpha = clamp(1 - Math.max(0, localP - 0.65) / 0.35, 0, 1);
    const ringR = Math.min(W, H) * 0.26;
    ctx.save();
    ctx.strokeStyle = ACCENT;
    ctx.lineWidth = 14;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(W / 2, H / 2, ringR, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (1 - localP));
    ctx.stroke();
    ctx.restore();
    dom.innerHTML = '<div style="font-size:' + Math.round(Math.min(W, H) * 0.26) + 'px;font-weight:900;color:#fff;text-shadow:0 10px 40px rgba(0,0,0,0.7);transform:scale(' + scale.toFixed(3) + ');opacity:' + alpha.toFixed(3) + ';letter-spacing:-0.04em">' + seq[idx] + '</div>';
  } else if (PRESET === 'title_card') {
    const enter = easeOutBack(clamp(t / 0.55, 0, 1));
    const exit = 1 - easeOutCubic(clamp((t - (dur - 0.45)) / 0.45, 0, 1));
    const opacity = clamp(Math.min(t / 0.25, (dur - t) / 0.35, 1), 0, 1);
    const ty = (1 - enter) * 60 - (1 - exit) * 35;
    const lineW = Math.round(easeOutCubic(clamp((t - 0.12) / 0.45, 0, 1)) * Math.min(W * 0.38, 360));
    dom.innerHTML = '<div style="text-align:center;transform:translateY(' + ty.toFixed(1) + 'px);opacity:' + opacity.toFixed(3) + ';padding:0 60px">'
      + '<div style="font-size:' + Math.round(Math.min(W, H) * 0.088) + 'px;font-weight:900;color:#fff;letter-spacing:-0.03em;line-height:1.05;text-shadow:0 8px 36px rgba(0,0,0,0.85)">' + TITLE + '</div>'
      + '<div style="height:6px;width:' + lineW + 'px;background:' + ACCENT + ';margin:20px auto;border-radius:999px;box-shadow:0 0 24px ' + ACCENT + '"></div>'
      + (SUBTITLE ? '<div style="font-size:' + Math.round(Math.min(W, H) * 0.036) + 'px;font-weight:600;color:#e4e4e7;letter-spacing:0.08em;text-transform:uppercase;text-shadow:0 4px 18px rgba(0,0,0,0.85)">' + SUBTITLE + '</div>' : '')
      + '</div>';
  } else if (PRESET === 'lower_third') {
    const enter = easeOutBack(clamp(t / 0.5, 0, 1));
    const exit = easeOutCubic(clamp((t - (dur - 0.4)) / 0.4, 0, 1));
    const tx = -420 * (1 - enter) - 420 * exit;
    const opacity = clamp(Math.min(t / 0.2, (dur - t) / 0.3, 1), 0, 1);
    dom.style.alignItems = 'flex-end';
    dom.style.justifyContent = 'flex-start';
    dom.style.padding = '0 0 ' + Math.round(H * 0.1) + 'px ' + Math.round(W * 0.06) + 'px';
    dom.innerHTML = '<div style="display:flex;align-items:stretch;gap:0;transform:translateX(' + tx.toFixed(1) + 'px);opacity:' + opacity.toFixed(3) + ';box-shadow:0 18px 48px rgba(0,0,0,0.6)">'
      + '<div style="width:10px;background:' + ACCENT + ';border-radius:6px 0 0 6px"></div>'
      + '<div style="background:rgba(12,12,15,0.9);border:1px solid rgba(255,255,255,0.16);border-left:none;border-radius:0 14px 14px 0;padding:18px 34px">'
      + '<div style="font-size:' + Math.round(Math.min(W, H) * 0.044) + 'px;font-weight:800;color:#fff;letter-spacing:-0.02em">' + TITLE + '</div>'
      + '<div style="font-size:' + Math.round(Math.min(W, H) * 0.024) + 'px;font-weight:500;color:#a1a1aa;margin-top:2px">' + (SUBTITLE || HANDLE) + '</div>'
      + '</div></div>';
  } else if (PRESET === 'subscribe_callout') {
    const enter = easeOutBack(clamp(t / 0.5, 0, 1));
    const exit = easeOutCubic(clamp((t - (dur - 0.4)) / 0.4, 0, 1));
    const ty = 140 * (1 - enter) + 140 * exit;
    const clicked = t > dur * 0.45;
    const pressScale = (t > dur * 0.42 && t < dur * 0.52) ? 0.91 : 1.0;
    const bellShake = clicked && t < dur * 0.7 ? Math.sin(t * 46) * 16 : 0;
    const opacity = clamp(Math.min(t / 0.22, (dur - t) / 0.3, 1), 0, 1);
    dom.style.alignItems = 'flex-end';
    dom.style.paddingBottom = Math.round(H * 0.1) + 'px';
    dom.innerHTML = '<div style="display:flex;align-items:center;gap:22px;background:rgba(14,14,17,0.94);border:2px solid rgba(255,255,255,0.2);padding:18px 26px;border-radius:999px;transform:translateY(' + ty.toFixed(1) + 'px);opacity:' + opacity.toFixed(3) + ';box-shadow:0 22px 60px rgba(0,0,0,0.72)">'
      + '<div style="width:58px;height:58px;border-radius:50%;background:' + ACCENT + ';color:#09090b;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:26px">' + (HANDLE.replace('@','')[0] || 'Y').toUpperCase() + '</div>'
      + '<div><div style="font-size:28px;font-weight:800;color:#fff;line-height:1.1">' + (TITLE === 'YOUR TITLE' ? HANDLE : TITLE) + '</div><div style="font-size:17px;color:#a1a1aa">Subscribe for more</div></div>'
      + '<div style="margin-left:10px;background:' + (clicked ? '#27272a' : '#ff1e42') + ';color:#fff;font-size:22px;font-weight:800;padding:14px 30px;border-radius:999px;transform:scale(' + pressScale + ')">' + (clicked ? 'Subscribed' : 'Subscribe') + '</div>'
      + '<div style="font-size:32px;transform:rotate(' + bellShake.toFixed(1) + 'deg);color:' + (clicked ? '#FFE500' : '#a1a1aa') + '">&#128276;</div>'
      + '</div>';
  }
};
window.__setTime(0, 0, 1);
</script>
</body>
</html>`;
}

export async function createVfxAnimation(input: CreateVfxInput): Promise<{
  outputPath: string;
  format: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  framesRendered: number;
  hasAlpha: boolean;
}> {
  const binary = detectChromiumBrowser();
  if (!binary) {
    throw new Error('No Chromium browser found (Chrome/Helium/Edge/Brave) to render VFX animations.');
  }
  const ffmpeg = await requireFfmpeg();

  const width = Math.max(128, Math.min(3840, Math.round(input.width ?? 1080)));
  const height = Math.max(128, Math.min(3840, Math.round(input.height ?? 1920)));
  const fps = Math.max(12, Math.min(60, Math.round(input.fps ?? 30)));
  const durationSec = Math.max(0.4, Math.min(30, input.durationSec ?? 2.5));
  const totalFrames = Math.max(1, Math.round(durationSec * fps));
  const outFmt = input.outputFormat ?? 'webm_alpha';
  const ext = outFmt === 'mov_alpha' ? '.mov' : outFmt === 'mp4' ? '.mp4' : '.webm';

  const outDir = getStudioSubdir('vfx');
  const fileName = safeFileName(input.outputFileName || `vfx-${input.preset}-${Date.now()}${ext}`, ext);
  const outputPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-vfx-'));
  const html = buildPresetHtml({ ...input, fps }, width, height);

  logEvent('info', 'vfx', 'vfx_start', `Rendering VFX "${input.preset}" (${width}x${height}, ${totalFrames} frames @ ${fps}fps) with ${binary.name}...`, {
    preset: input.preset,
    outputPath,
    outFmt,
  });

  const browser = await chromium.launch({
    executablePath: binary.path,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu-sandbox', '--disable-dev-shm-usage'],
  });

  try {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // Block external network fetches so animations render fast & deterministically offline.
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith('data:') || url.startsWith('about:') || url.startsWith('blob:')) {
        return route.continue();
      }
      return route.abort();
    });

    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(80);

    const hasSetTime = await page.evaluate(() => {
      return typeof (window as unknown as { __setTime?: unknown }).__setTime === 'function';
    });
    if (!hasSetTime) {
      const detail = pageErrors.length ? ` Page error: ${pageErrors.join('; ')}` : '';
      throw new Error(`VFX HTML did not register window.__setTime(tSec, frame, totalFrames).${detail}`);
    }

    for (let i = 0; i < totalFrames; i++) {
      const tSec = i / fps;
      await page.evaluate(
        ({ t, f, total }) => {
          (window as unknown as { __setTime: (a: number, b: number, c: number) => void }).__setTime(t, f, total);
        },
        { t: tSec, f: i, total: totalFrames }
      );
      if (pageErrors.length > 0) {
        throw new Error(`VFX script error on frame ${i}: ${pageErrors[0]}`);
      }
      const framePath = path.join(tmpDir, `frame_${String(i).padStart(5, '0')}.png`);
      await page.screenshot({ path: framePath, omitBackground: outFmt !== 'mp4' });
    }
  } finally {
    await browser.close();
  }

  try {
    const pattern = path.join(tmpDir, 'frame_%05d.png');
    const args = ['-y', '-framerate', String(fps), '-i', pattern];
    if (outFmt === 'mov_alpha') {
      args.push('-c:v', 'qtrle', '-pix_fmt', 'argb', outputPath);
    } else if (outFmt === 'mp4') {
      const bg = (input.backgroundColor || '#09090b').replace('#', '');
      args.push(
        '-f', 'lavfi', '-t', String(durationSec), '-i', `color=c=0x${bg}:s=${width}x${height}:r=${fps}`,
        '-filter_complex', '[1:v][0:v]overlay=0:0,format=yuv420p[outv]',
        '-map', '[outv]',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-movflags', '+faststart',
        outputPath
      );
    } else {
      args.push('-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', '22', '-b:v', '0', '-auto-alt-ref', '0', outputPath);
    }

    const res = await runCommand(ffmpeg, args, 180_000);
    if (res.code !== 0) {
      throw new Error(`FFmpeg VFX encode failed: ${res.stderr.slice(-800)}`);
    }

    logEvent('success', 'vfx', 'vfx_complete', `Created VFX overlay ${path.basename(outputPath)} (${totalFrames} frames, ${outFmt}).`, {
      outputPath,
      preset: input.preset,
    });

    return {
      outputPath,
      format: outFmt,
      width,
      height,
      fps,
      durationSec,
      framesRendered: totalFrames,
      hasAlpha: outFmt !== 'mp4',
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/* ==========================================================================
 * High-CTR YouTube Thumbnail Generator (1280x720 via Chromium)
 * ========================================================================== */

export interface CreateThumbnailInput {
  videoPath?: string;
  frameTimeSec?: number;
  imagePath?: string;
  title: string;
  subtitle?: string;
  badgeText?: string;
  accentColor?: string;
  backgroundColor?: string;
  layout?: 'left_bold' | 'center_impact' | 'split_contrast';
  outputFileName?: string;
  outputPath?: string;
}

export async function createThumbnail(input: CreateThumbnailInput): Promise<{ outputPath: string; width: number; height: number }> {
  const binary = detectChromiumBrowser();
  if (!binary) throw new Error('No Chromium browser found to render thumbnail.');
  const ffmpeg = await requireFfmpeg();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-thumb-'));
  let bgDataUrl = '';
  try {
    let sourceImagePath: string | undefined;
    if (input.imagePath) {
      const p = path.resolve(input.imagePath);
      if (!fs.existsSync(p)) throw new Error(`Thumbnail image not found: ${p}`);
      sourceImagePath = p;
    } else if (input.videoPath) {
      const vp = path.resolve(input.videoPath);
      if (!fs.existsSync(vp)) throw new Error(`Video not found: ${vp}`);
      const framePng = path.join(tmpDir, 'frame.png');
      const ts = Math.max(0, input.frameTimeSec ?? 1.0);
      const r = await runCommand(ffmpeg, ['-y', '-ss', String(ts), '-i', vp, '-frames:v', '1', framePng], 30_000);
      if (r.code === 0 && fs.existsSync(framePng)) sourceImagePath = framePng;
    }

    if (sourceImagePath) {
      const ext = path.extname(sourceImagePath).toLowerCase();
      const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
      bgDataUrl = `data:${mime};base64,${fs.readFileSync(sourceImagePath).toString('base64')}`;
    }

    const accent = input.accentColor || '#FFE500';
    const bgHex = input.backgroundColor || '#09090b';
    const layout = input.layout ?? 'left_bold';
    const safeTitle = escapeHtml(input.title);
    const safeSub = escapeHtml(input.subtitle || '');
    const safeBadge = escapeHtml(input.badgeText || '');

    const shadeBg =
      layout === 'center_impact'
        ? 'radial-gradient(circle at center, rgba(0,0,0,0.3) 0%, rgba(0,0,0,0.82) 100%)'
        : layout === 'split_contrast'
        ? `linear-gradient(112deg, rgba(9,9,11,0.96) 0%, rgba(9,9,11,0.94) 50%, ${accent}22 50.5%, rgba(0,0,0,0.12) 100%)`
        : 'linear-gradient(95deg, rgba(0,0,0,0.9) 0%, rgba(0,0,0,0.58) 55%, rgba(0,0,0,0.18) 100%)';

    const html = `<!doctype html>
<html>
<head><meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1280px; height: 720px; overflow: hidden; position: relative;
    background: ${bgHex};
    font-family: Impact, "Segoe UI Black", "Arial Black", sans-serif;
  }
  .bg {
    position: absolute; inset: 0;
    ${bgDataUrl ? `background: url('${bgDataUrl}') center/cover no-repeat; filter: contrast(1.16) saturate(1.22) brightness(0.86);` : `background: radial-gradient(circle at 75% 35%, ${accent}33 0%, ${bgHex} 60%);`}
  }
  .shade {
    position: absolute; inset: 0;
    background: ${shadeBg};
  }
  ${layout === 'split_contrast' ? `.split-line { position: absolute; top: -40px; bottom: -40px; left: 50%; width: 10px; background: ${accent}; transform: skewX(-22deg); box-shadow: 0 0 36px ${accent}; z-index: 2; }` : ''}
  .wrap {
    position: relative; z-index: 3; width: 100%; height: 100%;
    padding: 64px 72px;
    display: flex; flex-direction: column;
    justify-content: center;
    align-items: ${layout === 'center_impact' ? 'center' : 'flex-start'};
    text-align: ${layout === 'center_impact' ? 'center' : 'left'};
  }
  .badge {
    display: inline-block; background: ${accent}; color: #09090b;
    font-family: "Segoe UI", sans-serif; font-weight: 900; font-size: 26px;
    letter-spacing: 0.1em; text-transform: uppercase;
    padding: 10px 24px; border-radius: 10px; margin-bottom: 24px;
    box-shadow: 0 12px 32px rgba(0,0,0,0.5);
  }
  h1 {
    font-size: ${safeTitle.length > 26 ? '88px' : '114px'};
    line-height: 0.96; color: #FFFFFF; text-transform: uppercase;
    max-width: ${layout === 'center_impact' ? '1080px' : layout === 'split_contrast' ? '560px' : '820px'};
    letter-spacing: 0.01em;
    -webkit-text-stroke: 4px #000000;
    paint-order: stroke fill;
    text-shadow: 0 12px 0 rgba(0,0,0,0.85), 0 22px 48px rgba(0,0,0,0.75);
  }
  .sub {
    margin-top: 22px; font-family: "Segoe UI", sans-serif; font-weight: 800;
    font-size: 38px; color: ${accent};
    max-width: ${layout === 'split_contrast' ? '540px' : '820px'};
    text-shadow: 0 6px 20px rgba(0,0,0,0.9);
  }
  .frame-accent {
    position: absolute; inset: 14px; border: 5px solid ${accent}88; border-radius: 16px; pointer-events: none; z-index: 4;
  }
</style>
</head>
<body>
  <div class="bg"></div>
  <div class="shade"></div>
  ${layout === 'split_contrast' ? '<div class="split-line"></div>' : ''}
  <div class="wrap">
    ${safeBadge ? `<div class="badge">${safeBadge}</div>` : ''}
    <h1>${safeTitle}</h1>
    ${safeSub ? `<div class="sub">${safeSub}</div>` : ''}
  </div>
  <div class="frame-accent"></div>
</body>
</html>`;

    const outDir = getStudioSubdir('thumbnails');
    const fileName = safeFileName(input.outputFileName || `thumb-${Date.now()}.png`, '.png');
    const outputPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });

    const browser = await chromium.launch({
      executablePath: binary.path,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu-sandbox'],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
      await page.setContent(html, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(100);
      await page.screenshot({ path: outputPath });
    } finally {
      await browser.close();
    }

    logEvent('success', 'vfx', 'thumbnail_created', `Created 1280x720 thumbnail -> ${path.basename(outputPath)}`, {
      outputPath,
    });
    return { outputPath, width: 1280, height: 720 };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/* ==========================================================================
 * Frame & Contact Sheet Extractor (lets AI visually inspect edits)
 * ========================================================================== */

export async function extractFrames(input: {
  videoPath: string;
  count?: number;
  timestampsSec?: number[];
  createContactSheet?: boolean;
}): Promise<{ frames: string[]; contactSheetPath?: string }> {
  const resolved = path.resolve(input.videoPath);
  if (!fs.existsSync(resolved)) throw new Error(`Video not found: ${resolved}`);
  const ffmpeg = await requireFfmpeg();

  const probe = await runCommand(ffmpeg, ['-i', resolved], 10_000);
  const dm = probe.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const dur = dm ? Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]) : 5;

  const count = Math.max(1, Math.min(12, input.count ?? 6));
  const times =
    input.timestampsSec && input.timestampsSec.length > 0
      ? input.timestampsSec
      : Array.from({ length: count }, (_, i) =>
          Math.max(0, Math.min(dur - 0.1, ((i + 0.5) / count) * dur))
        );

  const outDir = getStudioSubdir('frames');
  const stem = `${path.basename(resolved, path.extname(resolved))}-${Date.now()}`;
  const frames: string[] = [];

  for (let i = 0; i < times.length; i++) {
    const p = path.join(outDir, `${stem}-f${i + 1}.png`);
    const r = await runCommand(ffmpeg, ['-y', '-ss', String(times[i]), '-i', resolved, '-frames:v', '1', p], 30_000);
    if (r.code === 0 && fs.existsSync(p)) frames.push(p);
  }

  let contactSheetPath: string | undefined;
  if (input.createContactSheet !== false && frames.length >= 2) {
    contactSheetPath = path.join(outDir, `${stem}-sheet.png`);
    const cols = Math.min(3, frames.length);
    const rows = Math.ceil(frames.length / cols);
    const inputs: string[] = [];
    for (const f of frames) inputs.push('-i', f);
    const scales = frames
      .map((_, i) => `[${i}:v]scale=480:270:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2:color=#09090b[s${i}]`)
      .join(';');
    const tileIn = frames.map((_, i) => `[s${i}]`).join('');
    const r = await runCommand(
      ffmpeg,
      [
        '-y',
        ...inputs,
        '-filter_complex',
        `${scales};${tileIn}xstack=inputs=${frames.length}:layout=${buildGridLayout(cols, rows, frames.length)}[sheet]`,
        '-map', '[sheet]',
        contactSheetPath,
      ],
      30_000
    );
    if (r.code !== 0) contactSheetPath = undefined;
  }

  return { frames, contactSheetPath };
}

function buildGridLayout(cols: number, _rows: number, count: number): string {
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    const x = c === 0 ? '0' : Array.from({ length: c }, () => 'w0').join('+');
    const y = r === 0 ? '0' : Array.from({ length: r }, () => 'h0').join('+');
    parts.push(`${x}_${y}`);
  }
  return parts.join('|');
}
