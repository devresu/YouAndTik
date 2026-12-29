import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { detectChromiumBrowser } from './browser.js';
import type { WordTimestamp } from './audio.js';
import { analyzeAudioBeats, type AudioFrameEnvelope } from './beats.js';
import { SHADER_TEMPLATES, YTVFX_RUNTIME_JS } from './vfx-runtime.js';
import {
  buildH264EncodeArgs,
  detectHardwareEncoder,
  getStudioSubdir,
  requireFfmpeg,
  runCommand,
  runWithConcurrency,
  safeFileName,
  startPngPipeEncoder,
} from './media-bin.js';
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

  for (let gi = 0; gi < groups.length; gi++) {
    const grp = groups[gi];
    const nextGrp = groups[gi + 1];
    const gStart = grp[0].startMs / 1000;
    const rawEnd = Math.max(gStart + 0.25, grp[grp.length - 1].endMs / 1000 + 0.06);
    // Clamp strictly before the next caption group so two phrases NEVER overlap/double-draw (e.g. neon_glow!)
    const gEnd = nextGrp ? Math.max(gStart + 0.08, Math.min(rawEnd, nextGrp[0].startMs / 1000 - 0.01)) : rawEnd;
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
  | 'lightning_strike'
  | 'lens_flare_sweep'
  | 'audio_reactor'
  | 'kinetic_hook'
  | 'callout_arrow'
  | 'chapter_card'
  | 'animated_chart'
  | 'confetti_cannon'
  | 'matrix_rain'
  | 'like_comment_share'
  | 'custom_shader'
  | 'custom_html';

export interface ChartDataItem {
  label: string;
  value: number;
  color?: string;
}

export interface CreateVfxInput {
  preset: VfxPreset;
  durationSec?: number;
  fps?: number;
  width?: number;
  height?: number;
  outputFormat?: 'webm_alpha' | 'mov_alpha' | 'prores_alpha' | 'mp4';
  outputFileName?: string;
  outputPath?: string;
  backgroundColor?: string; // used for mp4 mode
  title?: string;
  subtitle?: string;
  handle?: string;
  accentColor?: string;
  audioPath?: string; // Optional audio/music/voiceover for real-time beat-reactive VFX!
  targetX?: number; // For callout_arrow preset (pixels)
  targetY?: number; // For callout_arrow preset (pixels)
  chapterNumber?: string; // For chapter_card preset e.g. "01"
  chartData?: ChartDataItem[]; // For animated_chart preset
  shaderTemplate?: 'plasma' | 'aurora_sweep' | 'portal_ring' | 'neon_grid' | 'fire_vortex' | 'liquid_chrome' | 'cyber_tunnel' | 'caustic_water';
  fragmentShader?: string; // Custom GLSL (100 or #version 300 es) fragment shader; declare `uniform sampler2D u_prevFrame;` for ping-pong fluid/trail feedback!
  customHtml?: string; // Full HTML with window.__setTime(tSec, frame, totalFrames, audio) — window.YTVFX v3.0 is auto-injected!
  motionBlurSamples?: number; // 1..8 sub-frame motion blur blending (After-Effects-style smooth blur)
  createPreviewSheet?: boolean; // Generates 4-frame checkerboard preview PNG so AI can inspect VFX visually
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildShaderHtml(fragSource: string, width: number, height: number, accentHex: string): string {
  const raw = accentHex.replace('#', '');
  const clean = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw;
  const r = ((parseInt(clean.slice(0, 2), 16) || 0) / 255).toFixed(4);
  const g = ((parseInt(clean.slice(2, 4), 16) || 0) / 255).toFixed(4);
  const b = ((parseInt(clean.slice(4, 6), 16) || 0) / 255).toFixed(4);
  const isGlsl300 = /^\s*#version\s+300\s+es/m.test(fragSource);
  const usesFeedback = /\bu_prevFrame\b/.test(fragSource);
  return `<!doctype html>
<html>
<head><meta charset="utf-8" />
<style>*{margin:0;padding:0}html,body{width:${width}px;height:${height}px;overflow:hidden;background:transparent}canvas{width:100%;height:100%;display:block}</style>
</head>
<body>
<canvas id="gl" width="${width}" height="${height}"></canvas>
<script>
const canvas = document.getElementById('gl');
const glOpts = { alpha: true, premultipliedAlpha: true, antialias: true, preserveDrawingBuffer: true };
const gl = canvas.getContext('webgl2', glOpts) || canvas.getContext('webgl', glOpts);
if (!gl) throw new Error('WebGL context unavailable in headless Chromium.');
const is300 = ${isGlsl300 ? 'true' : 'false'};
const useFb = ${usesFeedback ? 'true' : 'false'};
const vertSrc = is300
  ? '#version 300 es\\nin vec2 a_pos; void main(){ gl_Position = vec4(a_pos, 0.0, 1.0); }'
  : 'attribute vec2 a_pos; void main(){ gl_Position = vec4(a_pos, 0.0, 1.0); }';
const fragSrc = ${JSON.stringify(fragSource)};
function compile(type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error('GLSL compile error: ' + gl.getShaderInfoLog(sh));
  }
  return sh;
}
function linkProg(vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error('GLSL link error: ' + gl.getProgramInfoLog(p));
  }
  return p;
}
const prog = linkProg(vertSrc, fragSrc);
const buf = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, buf);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, -1,1, 1,-1, 1,1]), gl.STATIC_DRAW);
const locPos = gl.getAttribLocation(prog, 'a_pos');
gl.enableVertexAttribArray(locPos);
gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);

const uRes = gl.getUniformLocation(prog, 'u_resolution');
const uTime = gl.getUniformLocation(prog, 'u_time');
const uProg = gl.getUniformLocation(prog, 'u_progress');
const uFrame = gl.getUniformLocation(prog, 'u_frame');
const uAccent = gl.getUniformLocation(prog, 'u_accent');
const uRms = gl.getUniformLocation(prog, 'u_rms');
const uBass = gl.getUniformLocation(prog, 'u_bass');
const uMid = gl.getUniformLocation(prog, 'u_mid');
const uHigh = gl.getUniformLocation(prog, 'u_high');
const uBeat = gl.getUniformLocation(prog, 'u_beat');
const uPrev = gl.getUniformLocation(prog, 'u_prevFrame');

// Ping-pong FBO feedback for multi-frame fluid/smoke/trail shaders (when shader declares u_prevFrame)
let fbos = null, texs = null, blitProg = null, blitLoc = -1, blitTex = null, fbIdx = 0;
if (useFb) {
  const mkTarget = () => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, ${width}, ${height}, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const f = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { t, f };
  };
  const a0 = mkTarget(), a1 = mkTarget();
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  fbos = [a0.f, a1.f]; texs = [a0.t, a1.t];
  blitProg = linkProg(
    'attribute vec2 a_pos; varying vec2 v_uv; void main(){ v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }',
    'precision highp float; varying vec2 v_uv; uniform sampler2D u_tex; void main(){ gl_FragColor = texture2D(u_tex, v_uv); }'
  );
  blitLoc = gl.getAttribLocation(blitProg, 'a_pos');
  blitTex = gl.getUniformLocation(blitProg, 'u_tex');
}

gl.viewport(0, 0, ${width}, ${height});
window.__setTime = (t, frame, total, audio) => {
  const a = audio || { rms: 0, bass: 0, mid: 0, high: 0, isBeat: false };
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.enableVertexAttribArray(locPos);
  gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);

  if (useFb && fbos) {
    const src = fbIdx, dst = 1 - fbIdx;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbos[dst]);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texs[src]);
    if (uPrev) gl.uniform1i(uPrev, 0);
  } else {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  if (uRes) gl.uniform2f(uRes, ${width}, ${height});
  if (uTime) gl.uniform1f(uTime, t);
  if (uProg) gl.uniform1f(uProg, total > 1 ? frame / (total - 1) : 0);
  if (uFrame) gl.uniform1f(uFrame, frame);
  if (uAccent) gl.uniform3f(uAccent, ${r}, ${g}, ${b});
  if (uRms) gl.uniform1f(uRms, a.rms || 0);
  if (uBass) gl.uniform1f(uBass, a.bass || 0);
  if (uMid) gl.uniform1f(uMid, a.mid || 0);
  if (uHigh) gl.uniform1f(uHigh, a.high || 0);
  if (uBeat) gl.uniform1f(uBeat, a.isBeat ? 1.0 : 0.0);
  gl.drawArrays(gl.TRIANGLES, 0, 6);

  if (useFb && fbos && blitProg) {
    const dst = 1 - fbIdx;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.useProgram(blitProg);
    gl.enableVertexAttribArray(blitLoc);
    gl.vertexAttribPointer(blitLoc, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texs[dst]);
    if (blitTex) gl.uniform1i(blitTex, 0);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    fbIdx = dst;
  }
};
window.__setTime(0, 0, 1, null);
</script>
</body>
</html>`;
}

function buildPresetHtml(input: CreateVfxInput, width: number, height: number): string {
  const accent = input.accentColor || '#FFFFFF';
  const rawTitle = input.title || 'YOUR TITLE';
  const rawSubtitle = input.subtitle || '';
  const rawHandle = input.handle || '@channel';
  const title = escapeHtml(rawTitle);
  const subtitle = escapeHtml(rawSubtitle);
  const handle = escapeHtml(rawHandle);

  if (input.preset === 'custom_shader') {
    const frag = input.fragmentShader?.trim() || SHADER_TEMPLATES[input.shaderTemplate || 'plasma'];
    if (!frag) throw new Error('Provide fragmentShader or shaderTemplate for custom_shader preset.');
    return buildShaderHtml(frag, width, height, accent === '#FFFFFF' ? '#00F5FF' : accent);
  }

  if (input.preset === 'custom_html') {
    if (!input.customHtml || !input.customHtml.trim()) {
      throw new Error('custom_html preset requires customHtml markup (expose window.__setTime(tSec, frame, totalFrames, audio)).');
    }
    // Auto-inject window.YTVFX runtime right before </head> or <body> so AI agents get easings/particles/3D/text for free!
    const runtimeTag = `<script>${YTVFX_RUNTIME_JS}</script>`;
    if (/<\/head>/i.test(input.customHtml)) {
      return input.customHtml.replace(/<\/head>/i, `${runtimeTag}</head>`);
    }
    if (/<body/i.test(input.customHtml)) {
      return input.customHtml.replace(/<body/i, `${runtimeTag}<body`);
    }
    return `${runtimeTag}${input.customHtml}`;
  }

  const chapterNum = escapeHtml(input.chapterNumber || '01');
  const targetX = input.targetX ?? Math.round(width * 0.5);
  const targetY = input.targetY ?? Math.round(height * 0.5);
  const chartData = input.chartData && input.chartData.length > 0
    ? input.chartData
    : [
        { label: 'ALPHA', value: 42, color: '#00F5FF' },
        { label: 'BETA', value: 78, color: '#FFE500' },
        { label: 'GAMMA', value: 96, color: '#FF3D6E' },
      ];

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
<script>${YTVFX_RUNTIME_JS}</script>
<script>
const W = ${width}, H = ${height};
const PRESET = ${JSON.stringify(input.preset)};
const ACCENT = ${JSON.stringify(accent)};
const TITLE = ${JSON.stringify(title)};
const SUBTITLE = ${JSON.stringify(subtitle)};
const HANDLE = ${JSON.stringify(handle)};
const RAW_TITLE = ${JSON.stringify(rawTitle)};
const RAW_SUBTITLE = ${JSON.stringify(rawSubtitle)};
const CHAPTER = ${JSON.stringify(chapterNum)};
const TARGET_X = ${targetX}, TARGET_Y = ${targetY};
const CHART = ${JSON.stringify(chartData)};
const canvas = document.getElementById('fx');
const ctx = canvas.getContext('2d');
const dom = document.getElementById('dom');
const confettiLeft = window.YTVFX.createEmitter({ count: 75, originX: 0, originY: H * 0.78, direction: -Math.PI / 3.2, spread: 0.9, minSpeed: 420, maxSpeed: 1080, gravity: 580, drag: 0.85, minSize: 9, maxSize: 18, shape: 'confetti', life: 2.6, colors: [ACCENT === '#FFFFFF' ? '#FFE500' : ACCENT, '#FF3D6E', '#00F5FF', '#FFFFFF'], seed: 101 });
const confettiRight = window.YTVFX.createEmitter({ count: 75, originX: W, originY: H * 0.78, direction: -Math.PI + Math.PI / 3.2, spread: 0.9, minSpeed: 420, maxSpeed: 1080, gravity: 580, drag: 0.85, minSize: 9, maxSize: 18, shape: 'confetti', life: 2.6, colors: [ACCENT === '#FFFFFF' ? '#00F5FF' : ACCENT, '#FFE500', '#FF3D6E', '#FFFFFF'], seed: 202 });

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

window.__setTime = (t, frame, total, audio) => {
  const dur = Math.max(0.01, total / ${Math.max(1, input.fps ?? 30)});
  const p = clamp(t / dur, 0, 1);
  const A = audio || { rms: 0.4 + 0.3 * Math.sin(t * 8), bass: 0.4 + 0.35 * Math.abs(Math.sin(t * 6)), mid: 0.45, high: 0.35, isBeat: false };
  ctx.clearRect(0, 0, W, H);
  dom.innerHTML = '';
  dom.style.alignItems = 'center';
  dom.style.justifyContent = 'center';
  dom.style.padding = '0';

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
  } else if (PRESET === 'lightning_strike') {
    const col = ACCENT === '#FFFFFF' ? '#00F5FF' : ACCENT;
    const flash = A.isBeat ? 1.0 : (0.55 + 0.45 * Math.abs(Math.sin(t * 28)));
    const seed = Math.floor(t * 16) + 7;
    ctx.save();
    ctx.globalAlpha = clamp(Math.min(p * 8, (1 - p) * 6, 1) * flash, 0, 1);
    const pts = window.YTVFX.lightningBolt(ctx, W * 0.5, 0, W * 0.5 + Math.sin(seed) * 90, H * 0.92, seed, { color: col, width: 7, jitter: 95, segments: 18 });
    // Two glowing branches
    if (pts.length > 8) {
      window.YTVFX.lightningBolt(ctx, pts[5].x, pts[5].y, pts[5].x - 220, pts[5].y + 260, seed + 44, { color: col, width: 3.5, jitter: 55, segments: 10 });
      window.YTVFX.lightningBolt(ctx, pts[9].x, pts[9].y, pts[9].x + 210, pts[9].y + 240, seed + 99, { color: col, width: 3.2, jitter: 50, segments: 9 });
    }
    ctx.restore();
  } else if (PRESET === 'lens_flare_sweep') {
    const col = ACCENT === '#FFFFFF' ? '#00F5FF' : ACCENT;
    const x = window.YTVFX.lerp(-W * 0.18, W * 1.18, window.YTVFX.ease.inOutCubic(p));
    const y = H * 0.46 + Math.sin(p * Math.PI) * -60;
    const alpha = Math.sin(p * Math.PI) * 0.95;
    window.YTVFX.lensFlare(ctx, x, y, Math.min(W, H) * 0.34, col, alpha);
  } else if (PRESET === 'audio_reactor') {
    const col = ACCENT === '#FFFFFF' ? '#00F5FF' : ACCENT;
    const cx = W / 2, cy = H / 2;
    const baseR = Math.min(W, H) * (0.2 + A.bass * 0.05);
    const bars = 64;
    ctx.save();
    for (let i = 0; i < bars; i++) {
      const ang = (i / bars) * Math.PI * 2 + t * 0.6;
      const wave = 0.4 + 0.6 * Math.abs(Math.sin(i * 0.45 + t * 6.5));
      const band = i % 3 === 0 ? A.bass : i % 3 === 1 ? A.mid : A.high;
      const len = 18 + (band * 0.8 + A.rms * 0.35) * wave * Math.min(W, H) * 0.22;
      ctx.strokeStyle = i % 8 === 0 ? '#FFFFFF' : col;
      ctx.lineWidth = Math.max(3, Math.min(W, H) * 0.009);
      ctx.lineCap = 'round';
      ctx.shadowColor = col;
      ctx.shadowBlur = A.isBeat ? 26 : 12;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(ang) * baseR, cy + Math.sin(ang) * baseR);
      ctx.lineTo(cx + Math.cos(ang) * (baseR + len), cy + Math.sin(ang) * (baseR + len));
      ctx.stroke();
    }
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(cx, cy, baseR - 6, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  } else if (PRESET === 'kinetic_hook') {
    const col = ACCENT === '#FFFFFF' ? '#FFE500' : ACCENT;
    window.YTVFX.kineticText(ctx, RAW_TITLE, W / 2, H / 2 - (RAW_SUBTITLE ? 36 : 0), t, {
      mode: 'word_pop',
      size: Math.round(Math.min(W, H) * 0.11),
      color: '#FFFFFF',
      accent: col,
      stagger: 0.11,
      animDur: 0.28,
    });
    if (RAW_SUBTITLE && t > 0.35) {
      ctx.globalAlpha = clamp((t - 0.35) / 0.25, 0, 1);
      window.YTVFX.glowText(ctx, RAW_SUBTITLE, W / 2, H / 2 + 86, { size: Math.round(Math.min(W, H) * 0.042), color: col, glowColor: col, blur: 18, strokeWidth: 4 });
    }
  } else if (PRESET === 'callout_arrow') {
    const col = ACCENT === '#FFFFFF' ? '#FFE500' : ACCENT;
    const enter = window.YTVFX.ease.outBack(clamp(t / 0.45, 0, 1));
    const exit = clamp((dur - t) / 0.35, 0, 1);
    const pulse = 1 + 0.14 * Math.sin(t * 10);
    ctx.save();
    ctx.globalAlpha = exit;
    // Pulsing target ring
    ctx.strokeStyle = col;
    ctx.shadowColor = col;
    ctx.shadowBlur = 22;
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.arc(TARGET_X, TARGET_Y, 54 * enter * pulse, 0, Math.PI * 2);
    ctx.stroke();
    // Arrow coming from upper-left toward target
    const sx = TARGET_X - 210, sy = TARGET_Y - 190;
    const ex = window.YTVFX.lerp(sx, TARGET_X - 46, enter);
    const ey = window.YTVFX.lerp(sy, TARGET_Y - 46, enter);
    ctx.lineWidth = 10;
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(ex, ey); ctx.stroke();
    const ang = Math.atan2(ey - sy, ex - sx);
    ctx.beginPath();
    ctx.moveTo(ex, ey);
    ctx.lineTo(ex - 36 * Math.cos(ang - 0.52), ey - 36 * Math.sin(ang - 0.52));
    ctx.moveTo(ex, ey);
    ctx.lineTo(ex - 36 * Math.cos(ang + 0.52), ey - 36 * Math.sin(ang + 0.52));
    ctx.stroke();
    if (RAW_TITLE && RAW_TITLE !== 'YOUR TITLE') {
      window.YTVFX.glowText(ctx, RAW_TITLE, sx, sy - 38, { size: 36, color: '#FFFFFF', glowColor: col, blur: 12, strokeWidth: 5 });
    }
    ctx.restore();
  } else if (PRESET === 'chapter_card') {
    const col = ACCENT === '#FFFFFF' ? '#FFE500' : ACCENT;
    const enter = window.YTVFX.ease.outExpo(clamp(t / 0.5, 0, 1));
    const exit = window.YTVFX.ease.inCubic(clamp((t - (dur - 0.45)) / 0.45, 0, 1));
    const opacity = clamp(Math.min(t / 0.18, (dur - t) / 0.25, 1), 0, 1);
    const tx = -80 * (1 - enter) + 80 * exit;
    dom.innerHTML = '<div style="display:flex;align-items:center;gap:28px;padding:30px 46px;background:rgba(9,9,11,0.9);border-left:10px solid ' + col + ';border-radius:0 18px 18px 0;transform:translateX(' + tx.toFixed(1) + 'px);opacity:' + opacity.toFixed(3) + ';box-shadow:0 24px 64px rgba(0,0,0,0.72)">'
      + '<div style="font-size:' + Math.round(Math.min(W, H) * 0.11) + 'px;font-weight:900;color:' + col + ';line-height:1">' + CHAPTER + '</div>'
      + '<div><div style="font-size:' + Math.round(Math.min(W, H) * 0.056) + 'px;font-weight:900;color:#fff;text-transform:uppercase;letter-spacing:-0.01em">' + TITLE + '</div>'
      + (SUBTITLE ? '<div style="font-size:' + Math.round(Math.min(W, H) * 0.028) + 'px;color:#a1a1aa;margin-top:4px">' + SUBTITLE + '</div>' : '')
      + '</div></div>';
  } else if (PRESET === 'animated_chart') {
    const maxVal = Math.max(1, ...CHART.map(d => d.value));
    const padX = Math.round(W * 0.12);
    const chartW = W - padX * 2;
    const rowH = Math.min(110, Math.floor((H * 0.52) / CHART.length));
    const startY = Math.round((H - rowH * CHART.length) / 2);
    const animP = window.YTVFX.ease.outExpo(clamp(t / (dur * 0.72), 0, 1));
    ctx.save();
    if (RAW_TITLE && RAW_TITLE !== 'YOUR TITLE') {
      window.YTVFX.glowText(ctx, RAW_TITLE, W / 2, startY - 64, { size: Math.round(Math.min(W, H) * 0.055), color: '#fff', blur: 10, strokeWidth: 5 });
    }
    CHART.forEach((item, idx) => {
      const y = startY + idx * rowH;
      const barMaxW = chartW * 0.72;
      const curW = Math.max(8, (item.value / maxVal) * barMaxW * animP);
      const col = item.color || ACCENT;
      ctx.fillStyle = 'rgba(9,9,11,0.82)';
      ctx.fillRect(padX, y + 10, chartW, rowH - 22);
      ctx.fillStyle = col;
      ctx.shadowColor = col;
      ctx.shadowBlur = 16;
      ctx.fillRect(padX + 12, y + 18, curW, rowH - 38);
      ctx.shadowBlur = 0;
      ctx.font = '800 ' + Math.round(rowH * 0.32) + 'px "Segoe UI", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      // Crisp dark stroke keeps labels legible even on white/bright yellow/cyan bars!
      ctx.lineWidth = 6;
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(9,9,11,0.92)';
      ctx.strokeText(item.label, padX + 24, y + rowH / 2 - 1);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(item.label, padX + 24, y + rowH / 2 - 1);
      ctx.textAlign = 'right';
      const valStr = String(Math.round(item.value * animP));
      ctx.strokeText(valStr, padX + chartW - 20, y + rowH / 2 - 1);
      ctx.fillText(valStr, padX + chartW - 20, y + rowH / 2 - 1);
    });
    ctx.restore();
  } else if (PRESET === 'confetti_cannon') {
    confettiLeft.draw(ctx, t);
    confettiRight.draw(ctx, t);
  } else if (PRESET === 'matrix_rain') {
    const col = ACCENT === '#FFFFFF' ? '#00FF88' : ACCENT;
    const cell = Math.max(22, Math.round(W / 32));
    const cols = Math.floor(W / cell);
    const glyphs = '01アイウエオカキクケコ#$%@&';
    const fade = clamp(Math.min(p * 8, (1 - p) * 6, 1), 0, 1);
    ctx.save();
    ctx.globalAlpha = fade * 0.92;
    ctx.font = '700 ' + Math.round(cell * 0.8) + 'px monospace';
    for (let c = 0; c < cols; c++) {
      const rCol = window.YTVFX.rng(500 + c * 97);
      const speed = 220 + rCol() * 480;
      const headY = ((t * speed + rCol() * H) % (H + 260)) - 130;
      for (let k = 0; k < 12; k++) {
        const y = headY - k * cell;
        if (y < -cell || y > H + cell) continue;
        const ch = glyphs[Math.floor((c * 7 + k * 13 + Math.floor(t * 14)) % glyphs.length)];
        ctx.fillStyle = k === 0 ? '#FFFFFF' : window.YTVFX.hexToRgba(col, Math.max(0.08, 1 - k / 12));
        ctx.fillText(ch, c * cell, y);
      }
    }
    ctx.restore();
  } else if (PRESET === 'like_comment_share') {
    const col = ACCENT === '#FFFFFF' ? '#FF3D6E' : ACCENT;
    const items = [
      { icon: '&#9829;', label: 'LIKE', color: col, delay: 0.0 },
      { icon: '&#128172;', label: 'COMMENT', color: '#FFFFFF', delay: 0.16 },
      { icon: '&#10148;', label: 'SHARE', color: '#00F5FF', delay: 0.32 },
    ];
    dom.style.justifyContent = 'flex-end';
    dom.style.paddingRight = Math.round(W * 0.08) + 'px';
    const exit = clamp((dur - t) / 0.35, 0, 1);
    dom.innerHTML = '<div style="display:flex;flex-direction:column;gap:28px;align-items:center;opacity:' + exit.toFixed(3) + '">'
      + items.map(it => {
          const s = window.YTVFX.ease.outBack(clamp((t - it.delay) / 0.38, 0, 1));
          return '<div style="transform:scale(' + s.toFixed(3) + ');text-align:center">'
            + '<div style="width:82px;height:82px;border-radius:50%;background:rgba(9,9,11,0.85);border:2px solid ' + it.color + ';color:' + it.color + ';display:flex;align-items:center;justify-content:center;font-size:38px;box-shadow:0 0 24px ' + it.color + '66">' + it.icon + '</div>'
            + '<div style="margin-top:6px;font-size:16px;font-weight:800;color:#fff;text-shadow:0 3px 10px rgba(0,0,0,0.9)">' + it.label + '</div></div>';
        }).join('')
      + '</div>';
  }
};
window.__setTime(0, 0, 1, null);
</script>
</body>
</html>`;
}

export async function createVfxAnimation(input: CreateVfxInput): Promise<{
  outputPath: string;
  previewSheetPath?: string;
  format: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  framesRendered: number;
  hasAlpha: boolean;
  audioReactive: boolean;
}> {
  const binary = detectChromiumBrowser();
  if (!binary) {
    throw new Error('No Chromium browser found (Chrome/Helium/Edge/Brave) to render VFX animations.');
  }
  const ffmpeg = await requireFfmpeg();

  const width = Math.max(128, Math.min(3840, Math.round(input.width ?? 1080)));
  const height = Math.max(128, Math.min(3840, Math.round(input.height ?? 1920)));
  const fps = Math.max(12, Math.min(60, Math.round(input.fps ?? 30)));
  const durationSec = Math.max(0.2, Math.min(120, input.durationSec ?? 2.5));
  const totalFrames = Math.max(1, Math.round(durationSec * fps));
  const outFmt = input.outputFormat ?? 'webm_alpha';
  const ext = outFmt === 'mov_alpha' || outFmt === 'prores_alpha' ? '.mov' : outFmt === 'mp4' ? '.mp4' : '.webm';
  const mbSamples = Math.max(1, Math.min(8, Math.round(input.motionBlurSamples ?? 1)));

  // Optional real audio-beat reactivity
  let audioFrames: AudioFrameEnvelope[] | null = null;
  if (input.audioPath) {
    const analysis = await analyzeAudioBeats(input.audioPath, { fps, maxDurationSec: durationSec + 1 });
    audioFrames = analysis.frames;
  }

  const outDir = getStudioSubdir('vfx');
  const fileName = safeFileName(input.outputFileName || `vfx-${input.preset}-${Date.now()}${ext}`, ext);
  const outputPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-vfx-'));
  const html = buildPresetHtml({ ...input, fps }, width, height);

  logEvent('info', 'vfx', 'vfx_start', `Rendering VFX "${input.preset}" (${width}x${height}, ${totalFrames} frames @ ${fps}fps${audioFrames ? ', audio-reactive' : ''}${mbSamples === 1 ? ', piped' : `, ${mbSamples}x motion-blur`}) with ${binary.name}...`, {
    preset: input.preset,
    outputPath,
    outFmt,
    audioReactive: Boolean(audioFrames),
  });

  const buildVfxOutputArgs = async (): Promise<string[]> => {
    if (outFmt === 'mov_alpha') return ['-c:v', 'qtrle', '-pix_fmt', 'argb', outputPath];
    if (outFmt === 'prores_alpha') return ['-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', outputPath];
    if (outFmt === 'mp4') {
      const bg = (input.backgroundColor || '#09090b').replace('#', '');
      const hw = await detectHardwareEncoder();
      return [
        '-f', 'lavfi', '-t', String(durationSec), '-i', `color=c=0x${bg}:s=${width}x${height}:r=${fps}`,
        '-filter_complex', '[1:v][0:v]overlay=0:0,format=yuv420p[outv]',
        '-map', '[outv]',
        ...buildH264EncodeArgs(hw, 'high_bitrate'),
        '-movflags', '+faststart',
        outputPath,
      ];
    }
    return [
      '-c:v', 'libvpx-vp9',
      '-pix_fmt', 'yuva420p',
      '-deadline', 'good',
      '-cpu-used', '4',
      '-row-mt', '1',
      '-threads', '0',
      '-crf', '22',
      '-b:v', '0',
      '-auto-alt-ref', '0',
      outputPath,
    ];
  };

  const launchArgs = ['--no-sandbox', '--disable-dev-shm-usage'];
  if (input.preset === 'custom_shader' || input.preset === 'custom_html') {
    launchArgs.push('--headless=new', '--ignore-gpu-blocklist', '--enable-webgl');
  } else {
    launchArgs.push('--disable-gpu-sandbox');
  }

  const browser = await chromium.launch({
    executablePath: binary.path,
    headless: true,
    args: launchArgs,
  });

  const sampleIndices =
    input.createPreviewSheet !== false && totalFrames >= 4
      ? [
          Math.floor(totalFrames * 0.12),
          Math.floor(totalFrames * 0.38),
          Math.floor(totalFrames * 0.65),
          Math.min(totalFrames - 1, Math.floor(totalFrames * 0.9)),
        ]
      : [];
  const sampleIdxSet = new Set(sampleIndices);
  const sampleBuffers = new Map<number, Buffer>();
  const usePipe = mbSamples === 1;
  let pipeEnc = usePipe ? startPngPipeEncoder(ffmpeg, fps, await buildVfxOutputArgs(), 300_000) : null;

  try {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith('data:') || url.startsWith('about:') || url.startsWith('blob:')) {
        return route.continue();
      }
      return route.abort();
    });

    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(60);

    const hasSetTime = await page.evaluate(() => {
      return typeof (window as unknown as { __setTime?: unknown }).__setTime === 'function';
    });
    if (!hasSetTime) {
      const detail = pageErrors.length ? ` Page error: ${pageErrors.join('; ')}` : '';
      throw new Error(`VFX HTML did not register window.__setTime(tSec, frame, totalFrames, audio).${detail}`);
    }

    const renderFrames = totalFrames * mbSamples;

    for (let i = 0; i < totalFrames; i++) {
      if (usePipe) {
        const tSec = i / fps;
        const audioSample = audioFrames ? audioFrames[Math.min(i, audioFrames.length - 1)] : null;
        await page.evaluate(
          ({ t, f, total, audio }) => {
            (window as unknown as { __setTime: (a: number, b: number, c: number, d: unknown) => void }).__setTime(t, f, total, audio);
          },
          { t: tSec, f: i, total: totalFrames, audio: audioSample }
        );
        if (pageErrors.length > 0) {
          throw new Error(`VFX script error on frame ${i}: ${pageErrors[0]}`);
        }
        const buf = await page.screenshot({ omitBackground: outFmt !== 'mp4' });
        if (sampleIdxSet.has(i)) sampleBuffers.set(i, buf);
        await pipeEnc!.writeFrame(buf);
      } else {
        const audioSample = audioFrames ? audioFrames[Math.min(i, audioFrames.length - 1)] : null;
        for (let s = 0; s < mbSamples; s++) {
          const shutterFrac = ((s / mbSamples) - 0.5) * 0.5;
          const tSec = Math.max(0, (i + shutterFrac) / fps);
          await page.evaluate(
            ({ t, f, total, audio }) => {
              (window as unknown as { __setTime: (a: number, b: number, c: number, d: unknown) => void }).__setTime(t, f, total, audio);
            },
            { t: tSec, f: i * mbSamples + s, total: renderFrames, audio: audioSample }
          );
          if (pageErrors.length > 0) {
            throw new Error(`VFX script error on frame ${i}: ${pageErrors[0]}`);
          }
          const subPath = path.join(tmpDir, `sub_${String(i).padStart(5, '0')}_${s}.png`);
          await page.screenshot({ path: subPath, omitBackground: outFmt !== 'mp4' });
        }
      }
    }
  } catch (err) {
    pipeEnc?.abort();
    throw err;
  } finally {
    await browser.close();
  }

  try {
    if (usePipe && pipeEnc) {
      const res = await pipeEnc.finish();
      if (res.code !== 0) {
        throw new Error(`FFmpeg piped VFX encode failed: ${res.stderr.slice(-800)}`);
      }
    } else {
      // Blend sub-frames in parallel into silky motion-blurred output frames using FFmpeg tmix
      await runWithConcurrency(
        Array.from({ length: totalFrames }, (_, i) => i),
        4,
        async (i) => {
          const subInputs: string[] = [];
          for (let s = 0; s < mbSamples; s++) {
            subInputs.push('-i', path.join(tmpDir, `sub_${String(i).padStart(5, '0')}_${s}.png`));
          }
          const outFrame = path.join(tmpDir, `frame_${String(i).padStart(5, '0')}.png`);
          const weights = Array.from({ length: mbSamples }, () => '1').join(' ');
          const fcMix =
            Array.from({ length: mbSamples }, (_, s) => `[${s}:v]format=rgba[s${s}]`).join(';') +
            `;${Array.from({ length: mbSamples }, (_, s) => `[s${s}]`).join('')}concat=n=${mbSamples}:v=1:a=0,tmix=frames=${mbSamples}:weights='${weights}',select='eq(n\\,${mbSamples - 1})'[out]`;
          const mr = await runCommand(ffmpeg, ['-y', ...subInputs, '-filter_complex', fcMix, '-map', '[out]', '-frames:v', '1', outFrame], 20_000);
          if (mr.code !== 0) {
            fs.copyFileSync(path.join(tmpDir, `sub_${String(i).padStart(5, '0')}_${Math.floor(mbSamples / 2)}.png`), outFrame);
          }
        }
      );

      const pattern = path.join(tmpDir, 'frame_%05d.png');
      const res = await runCommand(ffmpeg, ['-y', '-framerate', String(fps), '-i', pattern, ...(await buildVfxOutputArgs())], 240_000);
      if (res.code !== 0) {
        throw new Error(`FFmpeg VFX encode failed: ${res.stderr.slice(-800)}`);
      }
    }

    // Optional 4-frame dark studio preview contact sheet so the AI can visually inspect its VFX
    let previewSheetPath: string | undefined;
    if (sampleIndices.length === 4) {
      const previewOut = path.join(getStudioSubdir('frames'), `${path.basename(outputPath, ext)}-preview.png`);
      const inputs: string[] = [];
      for (let k = 0; k < sampleIndices.length; k++) {
        const idx = sampleIndices[k];
        if (usePipe) {
          const p = path.join(tmpDir, `sample_${k}.png`);
          fs.writeFileSync(p, sampleBuffers.get(idx)!);
          inputs.push('-i', p);
        } else {
          inputs.push('-i', path.join(tmpDir, `frame_${String(idx).padStart(5, '0')}.png`));
        }
      }
      const safeArgs = [
        '-y',
        ...inputs,
        '-filter_complex',
        sampleIndices
          .map(
            (_, i) =>
              `color=c=#141418:s=360x360[bg${i}];[${i}:v]scale=360:360:force_original_aspect_ratio=decrease[fg${i}];[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2[t${i}]`
          )
          .join(';') + `;[t0][t1][t2][t3]xstack=inputs=4:layout=0_0|w0_0|0_h0|w0_h0[sheet]`,
        '-map', '[sheet]',
        '-frames:v', '1',
        previewOut,
      ];
      const pr = await runCommand(ffmpeg, safeArgs, 30_000);
      if (pr.code === 0 && fs.existsSync(previewOut)) previewSheetPath = previewOut;
    }

    logEvent('success', 'vfx', 'vfx_complete', `Created VFX overlay ${path.basename(outputPath)} (${totalFrames} frames, ${outFmt}${audioFrames ? ', audio-reactive' : ''}).`, {
      outputPath,
      preset: input.preset,
    });

    return {
      outputPath,
      previewSheetPath,
      format: outFmt,
      width,
      height,
      fps,
      durationSec,
      framesRendered: totalFrames,
      hasAlpha: outFmt !== 'mp4',
      audioReactive: Boolean(audioFrames),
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
  layout?: 'left_bold' | 'center_impact' | 'split_contrast' | 'custom_html';
  customHtml?: string; // Full 1280x720 HTML/CSS/SVG/Canvas thumbnail (supports {{bgDataUrl}} placeholder)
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

    const html =
      layout === 'custom_html' && input.customHtml?.trim()
        ? input.customHtml.replace(/\{\{\s*bgDataUrl\s*\}\}/g, bgDataUrl)
        : `<!doctype html>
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
  const webmDec = path.extname(resolved).toLowerCase() === '.webm' ? ['-c:v', 'libvpx-vp9'] : [];

  const probe = await runCommand(ffmpeg, [...webmDec, '-i', resolved], 10_000);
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

  const extracted = await runWithConcurrency(times, 4, async (ts, i) => {
    const p = path.join(outDir, `${stem}-f${i + 1}.png`);
    const r = await runCommand(ffmpeg, ['-y', '-ss', String(ts), ...webmDec, '-i', resolved, '-frames:v', '1', p], 30_000);
    return r.code === 0 && fs.existsSync(p) ? p : null;
  });
  for (const p of extracted) if (p) frames.push(p);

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
