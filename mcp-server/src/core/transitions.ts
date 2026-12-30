import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { generateProceduralAudio, type SfxPreset } from './audio.js';
import { detectChromiumBrowser } from './browser.js';
import {
  buildH264EncodeArgs,
  buildRec709ColorArgs,
  detectHardwareEncoder,
  getStudioSubdir,
  requireFfmpeg,
  requireFfprobe,
  runCommand,
  safeFileName,
  sanitizeHexColor,
  startPngPipeEncoder,
} from './media-bin.js';
import { logEvent } from './store.js';
import { YTVFX_RUNTIME_JS } from './vfx-runtime.js';
import { extractFrames } from './vfx.js';

export type TransitionMode = 'stinger' | 'luma_matte' | 'shader_blend';

export type StingerTransitionPreset =
  | 'liquid_ink'
  | 'neon_slash'
  | 'shutter_blades'
  | 'glitch_tear'
  | 'light_leak_burn'
  | 'geometric_tiles'
  | 'branded_wipe'
  | 'zoom_tunnel'
  | 'smoke_billow'
  | 'comic_halftone'
  | 'glass_shatter'
  | 'whip_streak'
  | 'custom_html'
  | 'custom_shader';

export type LumaMattePreset =
  | 'ink_bleed'
  | 'brush_sweep'
  | 'radial_burst'
  | 'diagonal_stripes'
  | 'liquid_wave'
  | 'pixel_blocks'
  | 'diamond_grid'
  | 'film_burn_matte'
  | 'glitch_blocks'
  | 'iris_portal'
  | 'custom_html'
  | 'custom_shader';

export type ShaderTransitionPreset =
  | 'whip_blur'
  | 'zoom_through'
  | 'liquid_morph'
  | 'rgb_glitch_warp'
  | 'swirl_vortex'
  | 'flash_bloom'
  | 'cube_3d'
  | 'ripple_wave'
  | 'film_burn'
  | 'radial_blur'
  | 'cross_warp'
  | 'dream_dissolve'
  | 'custom_shader';

export interface CreateTransitionInput {
  mode?: TransitionMode;
  preset?: string;
  direction?: 'left' | 'right' | 'up' | 'down' | 'in' | 'out';
  durationSec?: number;
  fps?: number;
  width?: number;
  height?: number;
  cutPoint?: number; // 0.25..0.75 (default 0.5) — midpoint where stinger covers 100% of frame
  primaryColor?: string;
  secondaryColor?: string;
  accentColor?: string;
  title?: string;
  subtitle?: string;
  logoPath?: string;
  intensity?: number; // 0.3..2.0
  outputFormat?: 'webm_alpha' | 'mov_alpha' | 'prores_alpha' | 'mp4';
  customHtml?: string;
  fragmentShader?: string;
  // Required for mode="shader_blend" (true 2-clip WebGL2 GL-Transitions renderer)
  clipAPath?: string;
  clipBPath?: string;
  joinFullClips?: boolean; // default true for shader_blend: joins full Clip A -> transition -> full Clip B with crossfaded audio
  includeSfx?: boolean; // auto-generate synced transition SFX WAV (default true for stinger/luma_matte)
  sfxPreset?: SfxPreset;
  createPreviewSheet?: boolean;
  outputFileName?: string;
  outputPath?: string;
}

export interface CreateTransitionResult {
  mode: TransitionMode;
  preset: string;
  outputPath: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  cutPoint: number;
  cutOffsetSec: number;
  sfxPath?: string;
  sfxPreset?: string;
  previewSheetPath?: string;
  usageHint: string;
}

const DEFAULT_SFX_BY_PRESET: Record<string, SfxPreset> = {
  liquid_ink: 'splash',
  neon_slash: 'sword_slash',
  shutter_blades: 'camera_shutter',
  glitch_tear: 'glitch',
  light_leak_burn: 'camera_flash',
  geometric_tiles: 'swipe_fast',
  branded_wipe: 'whoosh',
  zoom_tunnel: 'riser',
  smoke_billow: 'whoosh',
  comic_halftone: 'pop',
  glass_shatter: 'glass_shatter',
  whip_streak: 'swipe_fast',
  ink_bleed: 'whoosh',
  brush_sweep: 'swipe_fast',
  radial_burst: 'impact_boom',
  diagonal_stripes: 'swipe_fast',
  liquid_wave: 'water_drop',
  pixel_blocks: 'glitch',
  diamond_grid: 'click',
  film_burn_matte: 'sweep_up',
  glitch_blocks: 'glitch',
  iris_portal: 'power_up',
  whip_blur: 'swipe_fast',
  zoom_through: 'whoosh',
  liquid_morph: 'splash',
  rgb_glitch_warp: 'glitch',
  swirl_vortex: 'riser',
  flash_bloom: 'camera_flash',
  cube_3d: 'whoosh',
  ripple_wave: 'water_drop',
  film_burn: 'sweep_up',
  radial_blur: 'swipe_fast',
  cross_warp: 'whoosh',
  dream_dissolve: 'sparkle_chime',
};

function dirAngle(dir: CreateTransitionInput['direction']): number {
  switch (dir) {
    case 'right': return 0;
    case 'left': return Math.PI;
    case 'down': return Math.PI / 2;
    case 'up': return -Math.PI / 2;
    default: return 0;
  }
}

function fileToDataUrl(filePath: string): string | undefined {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) return undefined;
  const ext = path.extname(resolved).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.svg' ? 'image/svg+xml' : 'image/jpeg';
  return `data:${mime};base64,${fs.readFileSync(resolved).toString('base64')}`;
}

/* ==========================================================================
 * 1. Stinger Transition HTML Generator (12 AAA Alpha Overlays)
 * ========================================================================== */

function buildStingerHtml(
  preset: string,
  width: number,
  height: number,
  durationSec: number,
  cutPoint: number,
  primary: string,
  secondary: string,
  accent: string,
  direction: NonNullable<CreateTransitionInput['direction']>,
  intensity: number,
  title?: string,
  subtitle?: string,
  logoDataUrl?: string
): string {
  const cfg = JSON.stringify({
    preset,
    width,
    height,
    durationSec,
    cutPoint,
    primary,
    secondary,
    accent,
    direction,
    angle: dirAngle(direction),
    intensity,
    title: title || '',
    subtitle: subtitle || '',
    logoDataUrl: logoDataUrl || '',
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; overflow: hidden; background: transparent; }
  canvas { display: block; width: ${width}px; height: ${height}px; }
</style>
</head>
<body>
<canvas id="c" width="${width}" height="${height}"></canvas>
<script>${YTVFX_RUNTIME_JS}</script>
<script>
const CFG = ${cfg};
const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');
const W = CFG.width, H = CFG.height, CP = CFG.cutPoint, K = CFG.intensity;
let logoImg = null;
if (CFG.logoDataUrl) {
  logoImg = new Image();
  logoImg.src = CFG.logoDataUrl;
}

// Smooth in-out envelope that guarantees FULL 100% coverage around progress === CP
function coverPhase(p) {
  if (p <= CP) return YTVFX.ease.inOutCubic(YTVFX.clamp(p / Math.max(0.05, CP), 0, 1));
  return 1 - YTVFX.ease.inOutCubic(YTVFX.clamp((p - CP) / Math.max(0.05, 1 - CP), 0, 1));
}
function enterExit(p) {
  const enter = YTVFX.ease.outExpo(YTVFX.clamp(p / Math.max(0.08, CP * 0.92), 0, 1));
  const exit = YTVFX.ease.inExpo(YTVFX.clamp((p - CP * 1.05) / Math.max(0.08, 1 - CP * 1.05), 0, 1));
  return { enter, exit };
}

window.__setTime = (tSec, frame, totalFrames) => {
  const p = totalFrames > 1 ? frame / (totalFrames - 1) : 0.5;
  ctx.clearRect(0, 0, W, H);
  const { enter, exit } = enterExit(p);
  const cov = coverPhase(p);
  const peak = Math.exp(-Math.pow((p - CP) / 0.14, 2));
  const isHoriz = CFG.direction === 'left' || CFG.direction === 'right';
  const sign = CFG.direction === 'left' || CFG.direction === 'up' ? -1 : 1;

  if (CFG.preset === 'neon_slash') {
    // Diagonal katana cyber-slash + glowing plasma sweep covering 100% at midpoint
    const diag = Math.hypot(W, H);
    ctx.save();
    ctx.translate(W / 2, H / 2);
    ctx.rotate(sign > 0 ? -0.48 : 0.48);
    const bandW = diag * 1.25 * cov;
    if (bandW > 2) {
      const grad = ctx.createLinearGradient(0, -bandW / 2, 0, bandW / 2);
      grad.addColorStop(0, CFG.accent);
      grad.addColorStop(0.14, CFG.secondary);
      grad.addColorStop(0.5, CFG.primary);
      grad.addColorStop(0.86, CFG.secondary);
      grad.addColorStop(1, CFG.accent);
      ctx.fillStyle = grad;
      ctx.fillRect(-diag, -bandW / 2, diag * 2, bandW);
    }
    // High-energy katana core blade sweeping across
    const bladeY = (p - 0.5) * diag * 1.4;
    ctx.globalCompositeOperation = 'lighter';
    ctx.shadowColor = CFG.accent;
    ctx.shadowBlur = 45 * K;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(-diag, bladeY - 9, diag * 2, 18);
    // Electric lightning arcs along the slash
    if (peak > 0.15) {
      YTVFX.lightningBolt(ctx, -diag * 0.55, bladeY - 25, diag * 0.55, bladeY + 25, 19 + frame * 7, { color: CFG.accent, width: 5 * K, jitter: 52 });
    }
    ctx.restore();
    // Flying cyber sparks
    const em = YTVFX.createEmitter({ seed: 77, count: Math.round(70 * K), originX: W / 2, originY: H / 2, colors: ['#FFFFFF', CFG.accent, CFG.secondary], shape: 'spark', minSpeed: 300, maxSpeed: 1300, life: CFG.durationSec * 0.7, emitWindow: CFG.durationSec * 0.25, gravity: 120 });
    em.draw(ctx, Math.max(0, tSec - CFG.durationSec * 0.15));
    if (peak > 0.2) YTVFX.anamorphicFlare(ctx, W * p, H * (1 - p), { color: CFG.accent, radius: Math.min(W, H) * 0.34, alpha: peak * 0.95 });
    return;
  }

  if (CFG.preset === 'shutter_blades') {
    const blades = 7;
    ctx.save();
    for (let i = 0; i < blades; i++) {
      const stagger = (i / blades) * 0.16;
      const inP = YTVFX.ease.outCubic(YTVFX.clamp((p - stagger * 0.5) / Math.max(0.08, CP - stagger * 0.4), 0, 1));
      const outP = YTVFX.ease.inCubic(YTVFX.clamp((p - CP - stagger * 0.4) / Math.max(0.08, 1 - CP - stagger * 0.4), 0, 1));
      if (isHoriz) {
        const bh = Math.ceil(H / blades) + 2;
        const y = Math.floor((i / blades) * H);
        const x0 = sign > 0 ? (outP * W) : (1 - inP) * W;
        const x1 = sign > 0 ? (inP * W) : (1 - outP) * W;
        const bw = Math.max(0, x1 - x0);
        if (bw > 0) {
          ctx.fillStyle = i % 2 === 0 ? CFG.primary : CFG.secondary;
          ctx.fillRect(x0, y, bw, bh);
          ctx.fillStyle = CFG.accent;
          ctx.fillRect(sign > 0 ? x1 - 8 : x0, y, 8, bh);
        }
      } else {
        const bw = Math.ceil(W / blades) + 2;
        const x = Math.floor((i / blades) * W);
        const y0 = sign > 0 ? (outP * H) : (1 - inP) * H;
        const y1 = sign > 0 ? (inP * H) : (1 - outP) * H;
        const bh = Math.max(0, y1 - y0);
        if (bh > 0) {
          ctx.fillStyle = i % 2 === 0 ? CFG.primary : CFG.secondary;
          ctx.fillRect(x, y0, bw, bh);
          ctx.fillStyle = CFG.accent;
          ctx.fillRect(x, sign > 0 ? y1 - 8 : y0, bw, 8);
        }
      }
    }
    ctx.restore();
    return;
  }

  if (CFG.preset === 'liquid_ink') {
    // Multi-layered fluid ink wave sweeping across screen with viscous crests & droplets
    const layers = [
      { col: CFG.accent, lead: 0.08 },
      { col: CFG.secondary, lead: 0.04 },
      { col: CFG.primary, lead: 0.0 },
    ];
    for (const L of layers) {
      const lp = YTVFX.clamp(p + L.lead * (p < CP ? 1 : -1), 0, 1);
      const { enter: eL, exit: xL } = enterExit(lp);
      ctx.save();
      ctx.fillStyle = L.col;
      ctx.beginPath();
      const segs = 48;
      if (isHoriz) {
        const frontX = sign > 0 ? eL * (W + 180) - 90 : W - eL * (W + 180) + 90;
        const backX = sign > 0 ? xL * (W + 180) - 90 : W - xL * (W + 180) + 90;
        for (let i = 0; i <= segs; i++) {
          const u = i / segs;
          const y = u * H;
          const wave = (YTVFX.fbm(u * 4.5 + L.lead * 9, p * 3.5, 3) - 0.5) * 260 * Math.sin(eL * Math.PI) * K;
          const x = frontX + wave;
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        for (let i = segs; i >= 0; i--) {
          const u = i / segs;
          const y = u * H;
          const wave = (YTVFX.fbm(u * 4.5 + 7.2, p * 3.5 + 2, 3) - 0.5) * 260 * Math.sin(xL * Math.PI) * K;
          ctx.lineTo(backX + wave, y);
        }
      } else {
        const frontY = sign > 0 ? eL * (H + 180) - 90 : H - eL * (H + 180) + 90;
        const backY = sign > 0 ? xL * (H + 180) - 90 : H - xL * (H + 180) + 90;
        for (let i = 0; i <= segs; i++) {
          const u = i / segs;
          const x = u * W;
          const wave = (YTVFX.fbm(u * 4.5 + L.lead * 9, p * 3.5, 3) - 0.5) * 260 * Math.sin(eL * Math.PI) * K;
          if (i === 0) ctx.moveTo(x, frontY + wave); else ctx.lineTo(x, frontY + wave);
        }
        for (let i = segs; i >= 0; i--) {
          const u = i / segs;
          const x = u * W;
          const wave = (YTVFX.fbm(u * 4.5 + 7.2, p * 3.5 + 2, 3) - 0.5) * 260 * Math.sin(xL * Math.PI) * K;
          ctx.lineTo(x, backY + wave);
        }
      }
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
    return;
  }

  if (CFG.preset === 'glitch_tear') {
    const r = YTVFX.rng(909 + frame * 53);
    const density = Math.pow(cov, 0.72);
    if (density > 0.78) {
      ctx.fillStyle = CFG.primary;
      ctx.globalAlpha = YTVFX.clamp((density - 0.72) / 0.25, 0, 1);
      ctx.fillRect(0, 0, W, H);
      ctx.globalAlpha = 1;
    }
    const strips = Math.round(48 * density * K);
    const palette = [CFG.primary, CFG.secondary, CFG.accent, '#FF0055', '#00F5FF', '#FFFFFF'];
    for (let i = 0; i < strips; i++) {
      const sh = Math.max(6, Math.floor((0.015 + r() * 0.085) * H));
      const sy = Math.floor(r() * H);
      const sw = Math.floor(W * (0.28 + r() * 0.9 * density));
      const sx = Math.floor((r() - 0.2) * W);
      ctx.fillStyle = palette[Math.floor(r() * palette.length)];
      ctx.globalAlpha = YTVFX.clamp(0.45 + density * 0.55, 0, 1);
      ctx.fillRect(sx, sy, sw, sh);
    }
    // High-contrast RGB chromatic scan flashes
    if (peak > 0.3) {
      ctx.globalCompositeOperation = 'lighter';
      ctx.fillStyle = YTVFX.hexToRgba('#00F5FF', peak * 0.4);
      ctx.fillRect(0, Math.floor(r() * H * 0.8), W, Math.floor(H * 0.14));
      ctx.fillStyle = YTVFX.hexToRgba('#FF0055', peak * 0.4);
      ctx.fillRect(0, Math.floor(r() * H * 0.8), W, Math.floor(H * 0.14));
    }
    return;
  }

  if (CFG.preset === 'light_leak_burn') {
    // Warm 35mm organic film light leak + overexposure bloom peaking right at cutPoint
    const flare = Math.pow(peak, 0.78);
    ctx.save();
    if (flare > 0.02) {
      const g1 = ctx.createRadialGradient(W * (0.2 + p * 0.6), H * (0.3 + Math.sin(p * 3) * 0.2), 10, W * 0.5, H * 0.5, Math.hypot(W, H) * 0.85);
      g1.addColorStop(0, YTVFX.hexToRgba('#FFFFFF', Math.min(1, flare * 1.18)));
      g1.addColorStop(0.32, YTVFX.hexToRgba(CFG.accent, Math.min(1, flare * 1.05)));
      g1.addColorStop(0.68, YTVFX.hexToRgba(CFG.secondary, flare * 0.88));
      g1.addColorStop(1, YTVFX.hexToRgba(CFG.primary, flare * 0.35));
      ctx.fillStyle = g1;
      ctx.fillRect(0, 0, W, H);
    }
    if (flare > 0.45) {
      ctx.fillStyle = YTVFX.hexToRgba('#FFF8E7', YTVFX.clamp((flare - 0.45) / 0.45, 0, 0.98));
      ctx.fillRect(0, 0, W, H);
    }
    YTVFX.anamorphicFlare(ctx, W * (0.1 + p * 0.8), H * 0.5, { color: CFG.accent, radius: Math.min(W, H) * 0.55, alpha: flare });
    ctx.restore();
    return;
  }

  if (CFG.preset === 'geometric_tiles') {
    const cols = W >= H ? 8 : 5;
    const rows = W >= H ? 5 : 9;
    const cw = Math.ceil(W / cols) + 1, ch = Math.ceil(H / rows) + 1;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const order = ((c / Math.max(1, cols - 1)) + (r / Math.max(1, rows - 1))) * 0.5;
        const localIn = YTVFX.ease.outBack(YTVFX.clamp((p - order * 0.18) / Math.max(0.08, CP - order * 0.14), 0, 1));
        const localOut = YTVFX.ease.inCubic(YTVFX.clamp((p - CP - order * 0.18) / Math.max(0.08, 1 - CP - order * 0.16), 0, 1));
        const sc = YTVFX.clamp(localIn * (1 - localOut), 0, 1.05);
        if (sc <= 0.01) continue;
        const cx = (c + 0.5) * (W / cols), cy = (r + 0.5) * (H / rows);
        ctx.save();
        ctx.translate(cx, cy);
        ctx.scale(sc, sc);
        ctx.fillStyle = (r + c) % 3 === 0 ? CFG.accent : (r + c) % 2 === 0 ? CFG.primary : CFG.secondary;
        ctx.fillRect(-cw / 2, -ch / 2, cw, ch);
        ctx.restore();
      }
    }
    return;
  }

  if (CFG.preset === 'branded_wipe') {
    // Sleek 3-layer angled cinema wipe with optional title, subtitle, or logo at midpoint
    const layers = [
      { col: CFG.accent, lead: 0.09 },
      { col: CFG.secondary, lead: 0.045 },
      { col: CFG.primary, lead: 0 },
    ];
    const skew = Math.round(W * 0.16);
    for (const L of layers) {
      const lp = YTVFX.clamp(p + L.lead * (p < CP ? 1 : -1), 0, 1);
      const { enter: eL, exit: xL } = enterExit(lp);
      const xStart = sign > 0 ? (xL * (W + skew * 2) - skew) : (W - eL * (W + skew * 2) + skew);
      const xEnd = sign > 0 ? (eL * (W + skew * 2) - skew) : (W - xL * (W + skew * 2) + skew);
      if (Math.abs(xEnd - xStart) < 2) continue;
      ctx.save();
      ctx.fillStyle = L.col;
      ctx.beginPath();
      ctx.moveTo(xStart + skew, 0);
      ctx.lineTo(xEnd + skew, 0);
      ctx.lineTo(xEnd - skew, H);
      ctx.lineTo(xStart - skew, H);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
    if (peak > 0.15) {
      ctx.save();
      ctx.globalAlpha = YTVFX.clamp((peak - 0.15) / 0.55, 0, 1);
      const sc = 0.86 + 0.14 * YTVFX.ease.outBack(peak);
      ctx.translate(W / 2, H / 2);
      ctx.scale(sc, sc);
      if (logoImg && logoImg.complete && logoImg.naturalWidth > 0) {
        const ls = Math.min(W, H) * 0.24;
        ctx.drawImage(logoImg, -ls / 2, -ls / 2 - (CFG.title ? 70 : 0), ls, ls);
      }
      if (CFG.title) {
        YTVFX.glowText(ctx, CFG.title.toUpperCase(), 0, logoImg ? 75 : 0, {
          size: Math.round(Math.min(W, H) * 0.088),
          color: '#FFFFFF',
          glowColor: CFG.accent,
          blur: 28,
          strokeWidth: 4,
        });
      }
      if (CFG.subtitle) {
        YTVFX.glowText(ctx, CFG.subtitle, 0, (logoImg ? 145 : 74), {
          size: Math.round(Math.min(W, H) * 0.036),
          color: CFG.accent,
          glowColor: CFG.accent,
          blur: 14,
          font: '"Segoe UI", sans-serif',
        });
      }
      ctx.restore();
    }
    return;
  }

  if (CFG.preset === 'zoom_tunnel') {
    const maxR = Math.hypot(W, H) * 0.72;
    const rings = 9;
    ctx.save();
    if (cov > 0.55) {
      ctx.fillStyle = CFG.primary;
      ctx.globalAlpha = YTVFX.clamp((cov - 0.55) / 0.35, 0, 1);
      ctx.fillRect(0, 0, W, H);
      ctx.globalAlpha = 1;
    }
    for (let i = 0; i < rings; i++) {
      const rp = YTVFX.clamp(cov * 1.35 - i * 0.08, 0, 1);
      if (rp <= 0.01) continue;
      const rad = rp * maxR;
      ctx.strokeStyle = i % 3 === 0 ? CFG.accent : i % 2 === 0 ? CFG.secondary : CFG.primary;
      ctx.lineWidth = (maxR / rings) * 1.35 * rp;
      ctx.shadowColor = CFG.accent;
      ctx.shadowBlur = 24;
      ctx.beginPath();
      ctx.arc(W / 2, H / 2, rad, 0, Math.PI * 2);
      ctx.stroke();
    }
    YTVFX.godRays(ctx, W / 2, H / 2, 24, maxR, CFG.accent, tSec * 4, peak * 0.55);
    ctx.restore();
    return;
  }

  if (CFG.preset === 'smoke_billow') {
    const r = YTVFX.rng(555);
    const puffs = 56;
    ctx.save();
    for (let i = 0; i < puffs; i++) {
      const bx = r() * W, by = r() * H;
      const drift = (p - 0.5) * (isHoriz ? W * 0.7 * sign : H * 0.7 * sign);
      const px = isHoriz ? bx + drift : bx + Math.sin(p * 4 + i) * 60;
      const py = isHoriz ? by + Math.cos(p * 4 + i) * 60 : by + drift;
      const rad = Math.min(W, H) * (0.28 + r() * 0.28) * Math.pow(cov, 0.55);
      if (rad < 2) continue;
      const col = i % 3 === 0 ? CFG.secondary : CFG.primary;
      const g = ctx.createRadialGradient(px, py, rad * 0.1, px, py, rad);
      g.addColorStop(0, YTVFX.hexToRgba(col, Math.min(1, cov * 1.2)));
      g.addColorStop(0.6, YTVFX.hexToRgba(col, cov * 0.85));
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(px, py, rad, 0, Math.PI * 2); ctx.fill();
    }
    if (cov > 0.78) {
      ctx.fillStyle = YTVFX.hexToRgba(CFG.primary, YTVFX.clamp((cov - 0.78) / 0.18, 0, 1));
      ctx.fillRect(0, 0, W, H);
    }
    ctx.restore();
    return;
  }

  if (CFG.preset === 'comic_halftone') {
    const spacing = Math.round(Math.min(W, H) / 14);
    const maxR = spacing * 0.85;
    for (let y = spacing / 2; y < H + spacing; y += spacing) {
      for (let x = spacing / 2; x < W + spacing; x += spacing) {
        const order = isHoriz ? (sign > 0 ? x / W : 1 - x / W) : (sign > 0 ? y / H : 1 - y / H);
        const inP = YTVFX.ease.outCubic(YTVFX.clamp((p - order * 0.22) / Math.max(0.08, CP - order * 0.18), 0, 1));
        const outP = YTVFX.ease.inCubic(YTVFX.clamp((p - CP - order * 0.22) / Math.max(0.08, 1 - CP - order * 0.18), 0, 1));
        const rad = maxR * YTVFX.clamp(inP * (1 - outP), 0, 1);
        if (rad < 1) continue;
        ctx.fillStyle = ((Math.floor(x / spacing) + Math.floor(y / spacing)) % 2 === 0) ? CFG.accent : CFG.primary;
        ctx.beginPath();
        ctx.arc(x, y, rad, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    return;
  }

  if (CFG.preset === 'glass_shatter') {
    const r = YTVFX.rng(2026);
    const shards = 42;
    ctx.save();
    for (let i = 0; i < shards; i++) {
      const cx0 = r() * W, cy0 = r() * H;
      const sz = Math.min(W, H) * (0.14 + r() * 0.16);
      const ang0 = r() * Math.PI * 2;
      const fly = (1 - cov) * Math.hypot(W, H) * (0.5 + r() * 0.4);
      const dirA = Math.atan2(cy0 - H / 2, cx0 - W / 2) + (p > CP ? 0.35 : -0.35);
      const px = cx0 + Math.cos(dirA) * fly;
      const py = cy0 + Math.sin(dirA) * fly;
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(ang0 + (1 - cov) * (r() - 0.5) * 4);
      ctx.globalAlpha = YTVFX.clamp(cov * 1.4, 0, 1);
      ctx.fillStyle = i % 3 === 0 ? CFG.accent : i % 2 === 0 ? CFG.secondary : CFG.primary;
      ctx.beginPath();
      ctx.moveTo(0, -sz);
      ctx.lineTo(sz * 0.85, sz * 0.4);
      ctx.lineTo(-sz * 0.75, sz * 0.8);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.65)';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.restore();
    }
    if (cov > 0.8) {
      ctx.fillStyle = YTVFX.hexToRgba(CFG.primary, YTVFX.clamp((cov - 0.8) / 0.15, 0, 1));
      ctx.fillRect(0, 0, W, H);
    }
    ctx.restore();
    return;
  }

  // Default: whip_streak — directional motion-blur color streaks + bright flash at cutPoint
  const r = YTVFX.rng(808);
  ctx.save();
  if (cov > 0.55) {
    ctx.fillStyle = CFG.primary;
    ctx.globalAlpha = YTVFX.clamp((cov - 0.55) / 0.35, 0, 1);
    ctx.fillRect(0, 0, W, H);
    ctx.globalAlpha = 1;
  }
  const bands = 34;
  for (let i = 0; i < bands; i++) {
    const pos = r();
    const thickness = Math.max(8, Math.round((isHoriz ? H : W) * (0.015 + r() * 0.065)));
    const travel = ((p * 1.9 - 0.45 + (r() - 0.5) * 0.35) * sign);
    const col = i % 3 === 0 ? CFG.accent : i % 2 === 0 ? CFG.secondary : '#FFFFFF';
    ctx.fillStyle = YTVFX.hexToRgba(col, YTVFX.clamp(cov * 0.95, 0, 0.95));
    if (isHoriz) {
      const len = W * (0.55 + cov * 0.75);
      ctx.fillRect(W * 0.5 + travel * W - len / 2, pos * H, len, thickness);
    } else {
      const len = H * (0.55 + cov * 0.75);
      ctx.fillRect(pos * W, H * 0.5 + travel * H - len / 2, thickness, len);
    }
  }
  if (peak > 0.25) YTVFX.anamorphicFlare(ctx, W / 2, H / 2, { color: CFG.accent, radius: Math.min(W, H) * 0.42, alpha: peak * 0.9 });
  ctx.restore();
};
</script>
</body>
</html>`;
}

/* ==========================================================================
 * 2. Luma Matte HTML Generator (10 Grayscale 0->255 Wipe Mattes for maskedmerge)
 * ========================================================================== */

function buildLumaMatteHtml(
  preset: string,
  width: number,
  height: number,
  direction: NonNullable<CreateTransitionInput['direction']>,
  intensity: number
): string {
  const cfg = JSON.stringify({ preset, width, height, direction, intensity }).replace(/</g, '\\u003c');
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; overflow: hidden; background: #000; }
  canvas { display: block; width: ${width}px; height: ${height}px; }
</style>
</head>
<body>
<canvas id="c" width="${width}" height="${height}"></canvas>
<script>${YTVFX_RUNTIME_JS}</script>
<script>
const CFG = ${cfg};
const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');
const W = CFG.width, H = CFG.height, K = CFG.intensity;
const isHoriz = CFG.direction === 'left' || CFG.direction === 'right';
const sign = CFG.direction === 'left' || CFG.direction === 'up' ? -1 : 1;

// Precompute low-res organic noise field once for ultra-fast smooth luma wipes
const NW = 160, NH = Math.max(90, Math.round(160 * (H / W)));
const nCanvas = document.createElement('canvas');
nCanvas.width = NW; nCanvas.height = NH;
const nCtx = nCanvas.getContext('2d');
const field = new Float32Array(NW * NH);
for (let y = 0; y < NH; y++) {
  for (let x = 0; x < NW; x++) {
    const u = x / NW, v = y / NH;
    let val = 0;
    if (CFG.preset === 'ink_bleed') {
      const dist = Math.hypot((u - 0.5) * 1.4, (v - 0.5) * 1.4);
      val = dist * 0.65 + YTVFX.fbm(u * 6.5, v * 6.5, 4) * 0.55;
    } else if (CFG.preset === 'film_burn_matte') {
      const sweep = isHoriz ? (sign > 0 ? u : 1 - u) : (sign > 0 ? v : 1 - v);
      val = sweep * 0.55 + YTVFX.fbm(u * 8.0 + 3.1, v * 8.0, 4) * 0.62;
    } else if (CFG.preset === 'liquid_wave') {
      const sweep = isHoriz ? (sign > 0 ? u : 1 - u) : (sign > 0 ? v : 1 - v);
      const wave = Math.sin((isHoriz ? v : u) * Math.PI * 3.5) * 0.14 + (YTVFX.fbm(u * 4, v * 4, 3) - 0.5) * 0.24;
      val = sweep * 0.78 + wave + 0.12;
    } else {
      val = YTVFX.fbm(u * 5, v * 5, 3);
    }
    field[y * NW + x] = val;
  }
}
// Normalize field to 0..1
let fMin = 1e9, fMax = -1e9;
for (let i = 0; i < field.length; i++) { if (field[i] < fMin) fMin = field[i]; if (field[i] > fMax) fMax = field[i]; }
for (let i = 0; i < field.length; i++) field[i] = (field[i] - fMin) / Math.max(0.0001, fMax - fMin);

window.__setTime = (tSec, frame, totalFrames) => {
  const rawP = totalFrames > 1 ? frame / (totalFrames - 1) : 0.5;
  const p = YTVFX.ease.inOutCubic(rawP);
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, W, H);
  if (rawP <= 0.001) return;
  if (rawP >= 0.999) { ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, W, H); return; }

  if (CFG.preset === 'ink_bleed' || CFG.preset === 'film_burn_matte' || CFG.preset === 'liquid_wave') {
    const img = nCtx.createImageData(NW, NH);
    const d = img.data;
    const edge = 0.08 * K;
    const thresh = p * (1 + edge * 2) - edge;
    for (let i = 0; i < field.length; i++) {
      const m = YTVFX.clamp((thresh - field[i]) / Math.max(0.01, edge), 0, 1);
      const v = Math.round(m * 255);
      const o = i * 4;
      d[o] = d[o + 1] = d[o + 2] = v;
      d[o + 3] = 255;
    }
    nCtx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(nCanvas, 0, 0, W, H);
    return;
  }

  if (CFG.preset === 'brush_sweep') {
    const strokes = 9;
    ctx.fillStyle = '#FFFFFF';
    for (let i = 0; i < strokes; i++) {
      const delay = (i % 3) * 0.09 + (i / strokes) * 0.14;
      const lp = YTVFX.ease.outExpo(YTVFX.clamp((rawP - delay) / Math.max(0.12, 1 - delay), 0, 1));
      const band = Math.ceil((isHoriz ? H : W) / strokes) + 18;
      if (isHoriz) {
        const y = (i / strokes) * H - 9;
        const bw = lp * (W + 120);
        const x = sign > 0 ? -60 : W + 60 - bw;
        ctx.beginPath();
        ctx.roundRect(x, y, bw, band, band * 0.45);
        ctx.fill();
      } else {
        const x = (i / strokes) * W - 9;
        const bh = lp * (H + 120);
        const y = sign > 0 ? -60 : H + 60 - bh;
        ctx.beginPath();
        ctx.roundRect(x, y, band, bh, band * 0.45);
        ctx.fill();
      }
    }
    return;
  }

  if (CFG.preset === 'radial_burst' || CFG.preset === 'iris_portal') {
    const maxR = Math.hypot(W, H) * 0.68;
    const rad = p * maxR;
    const feather = CFG.preset === 'iris_portal' ? Math.max(18, maxR * 0.08 * K) : 4;
    const g = ctx.createRadialGradient(W / 2, H / 2, Math.max(0, rad - feather), W / 2, H / 2, rad + feather);
    g.addColorStop(0, '#FFFFFF');
    g.addColorStop(1, '#000000');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    return;
  }

  if (CFG.preset === 'diagonal_stripes') {
    const stripes = 10;
    const diag = Math.hypot(W, H);
    ctx.save();
    ctx.translate(W / 2, H / 2);
    ctx.rotate(-0.62);
    ctx.fillStyle = '#FFFFFF';
    const step = (diag * 1.2) / stripes;
    for (let i = 0; i < stripes; i++) {
      const y = -diag * 0.6 + i * step;
      const delay = (i / stripes) * 0.25;
      const lp = YTVFX.ease.inOutCubic(YTVFX.clamp((rawP - delay) / Math.max(0.1, 1 - delay), 0, 1));
      ctx.fillRect(-diag, y - 2, diag * 2, (step + 4) * lp);
    }
    ctx.restore();
    return;
  }

  if (CFG.preset === 'pixel_blocks' || CFG.preset === 'glitch_blocks') {
    const cols = 14, rows = Math.max(8, Math.round(14 * (H / W)));
    const cw = Math.ceil(W / cols) + 1, ch = Math.ceil(H / rows) + 1;
    const r = YTVFX.rng(CFG.preset === 'glitch_blocks' ? 404 : 101);
    ctx.fillStyle = '#FFFFFF';
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const order = CFG.preset === 'glitch_blocks'
          ? r() * 0.85
          : ((x / cols) * 0.5 + (y / rows) * 0.3 + r() * 0.25);
        if (p >= order * 0.92) {
          ctx.fillRect(Math.floor((x / cols) * W), Math.floor((y / rows) * H), cw, ch);
        }
      }
    }
    return;
  }

  // diamond_grid
  const cols = 8, rows = Math.max(5, Math.round(8 * (H / W)));
  const cw = W / cols, ch = H / rows;
  const maxS = Math.hypot(cw, ch) * 0.72;
  ctx.fillStyle = '#FFFFFF';
  for (let y = 0; y <= rows; y++) {
    for (let x = 0; x <= cols; x++) {
      const order = ((x / cols) + (y / rows)) * 0.5;
      const lp = YTVFX.ease.inOutCubic(YTVFX.clamp((rawP - order * 0.25) / Math.max(0.1, 0.75), 0, 1));
      const s = maxS * lp;
      if (s < 1) continue;
      ctx.save();
      ctx.translate(x * cw, y * ch);
      ctx.rotate(Math.PI / 4);
      ctx.fillRect(-s, -s, s * 2, s * 2);
      ctx.restore();
    }
  }
};
</script>
</body>
</html>`;
}

/* ==========================================================================
 * 3. True 2-Clip WebGL2 GL-Transitions Shaders (`mode: "shader_blend"`)
 * ========================================================================== */

const GL_TRANSITION_SHADERS: Record<string, string> = {
  whip_blur: `
    vec4 transition(vec2 uv) {
      float p = u_progress;
      float e = p < 0.5 ? 4.0*p*p*p : 1.0 - pow(-2.0*p + 2.0, 3.0) / 2.0;
      float blur = sin(p * 3.14159) * 0.095 * u_intensity;
      vec2 dir = u_dir;
      vec4 col = vec4(0.0);
      for (int i = -6; i <= 6; i++) {
        float off = float(i) / 6.0 * blur;
        vec2 uA = uv + dir * (e + off);
        vec2 uB = uv + dir * (e - 1.0 + off);
        bool inA = uA.x >= 0.0 && uA.x <= 1.0 && uA.y >= 0.0 && uA.y <= 1.0;
        vec4 s = inA ? texture(u_from, clamp(uA, 0.0, 1.0)) : texture(u_to, clamp(uB, 0.0, 1.0));
        col += s;
      }
      return col / 13.0;
    }
  `,
  zoom_through: `
    vec4 transition(vec2 uv) {
      float p = u_progress;
      float e = p < 0.5 ? 2.0*p*p : 1.0 - pow(-2.0*p + 2.0, 2.0) / 2.0;
      float blurAmt = sin(p * 3.14159) * 0.045 * u_intensity;
      vec2 c = uv - 0.5;
      vec4 acc = vec4(0.0);
      for (int i = 0; i < 8; i++) {
        float k = float(i) / 7.0;
        float scA = 1.0 / (1.0 + e * 2.2 * u_intensity + k * blurAmt * 4.0);
        float scB = 1.0 / (0.35 + e * 0.65 - k * blurAmt * 2.0);
        vec4 a = texture(u_from, clamp(c * scA + 0.5, 0.0, 1.0));
        vec4 b = texture(u_to, clamp(c * scB + 0.5, 0.0, 1.0));
        acc += mix(a, b, smoothstep(0.32, 0.68, p));
      }
      return acc / 8.0;
    }
  `,
  liquid_morph: `
    float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float noise(vec2 p){
      vec2 i = floor(p), f = fract(p);
      f = f*f*(3.0-2.0*f);
      return mix(mix(hash(i), hash(i+vec2(1,0)), f.x), mix(hash(i+vec2(0,1)), hash(i+vec2(1,1)), f.x), f.y);
    }
    vec4 transition(vec2 uv) {
      float p = u_progress;
      float wave = sin(p * 3.14159) * 0.14 * u_intensity;
      float n1 = noise(uv * 7.0 + vec2(p * 3.2, -p * 2.1)) - 0.5;
      float n2 = noise(uv * 11.0 + vec2(-p * 2.7, p * 3.4)) - 0.5;
      vec2 disp = vec2(n1, n2) * wave;
      vec4 a = texture(u_from, clamp(uv + disp * (1.0 + p), 0.0, 1.0));
      vec4 b = texture(u_to, clamp(uv - disp * (2.0 - p), 0.0, 1.0));
      float mask = smoothstep(p - 0.22, p + 0.22, noise(uv * 4.5) * 0.6 + uv.x * 0.4);
      return mix(b, a, mask);
    }
  `,
  rgb_glitch_warp: `
    float h1(float x){ return fract(sin(x * 43758.5453)); }
    vec4 transition(vec2 uv) {
      float p = u_progress;
      float peak = sin(p * 3.14159);
      float band = floor(uv.y * 22.0 + floor(p * 18.0));
      float shift = (h1(band) - 0.5) * 0.18 * peak * u_intensity;
      float ca = 0.028 * peak * u_intensity;
      vec2 u = vec2(fract(uv.x + shift), uv.y);
      bool useTo = p > 0.5 || (peak > 0.45 && h1(band + 13.7) < p);
      vec4 c;
      if (!useTo) {
        c.r = texture(u_from, clamp(u + vec2(ca, 0.0), 0.0, 1.0)).r;
        c.g = texture(u_from, clamp(u, 0.0, 1.0)).g;
        c.b = texture(u_from, clamp(u - vec2(ca, 0.0), 0.0, 1.0)).b;
        c.a = 1.0;
      } else {
        c.r = texture(u_to, clamp(u + vec2(ca, 0.0), 0.0, 1.0)).r;
        c.g = texture(u_to, clamp(u, 0.0, 1.0)).g;
        c.b = texture(u_to, clamp(u - vec2(ca, 0.0), 0.0, 1.0)).b;
        c.a = 1.0;
      }
      return c;
    }
  `,
  swirl_vortex: `
    vec4 transition(vec2 uv) {
      float p = u_progress;
      float peak = sin(p * 3.14159);
      vec2 d = uv - 0.5;
      float dist = length(d);
      float ang = (1.0 - smoothstep(0.0, 0.85, dist)) * peak * 5.2 * u_intensity;
      float s = sin(ang), c = cos(ang);
      vec2 ruv = vec2(d.x * c - d.y * s, d.x * s + d.y * c) + 0.5;
      vec4 a = texture(u_from, clamp(ruv, 0.0, 1.0));
      vec4 b = texture(u_to, clamp(ruv, 0.0, 1.0));
      return mix(a, b, smoothstep(0.25, 0.75, p));
    }
  `,
  flash_bloom: `
    vec4 transition(vec2 uv) {
      float p = u_progress;
      float peak = pow(sin(p * 3.14159), 1.5);
      vec4 a = texture(u_from, uv);
      vec4 b = texture(u_to, uv);
      vec4 base = mix(a, b, smoothstep(0.35, 0.65, p));
      vec3 flash = mix(u_accent, vec3(1.0, 0.98, 0.94), peak);
      return vec4(clamp(base.rgb + flash * peak * 1.15 * u_intensity, 0.0, 1.0), 1.0);
    }
  `,
  cube_3d: `
    vec4 transition(vec2 uv) {
      float p = u_progress;
      float e = p < 0.5 ? 2.0*p*p : 1.0 - pow(-2.0*p + 2.0, 2.0) / 2.0;
      float split = 1.0 - e;
      if (uv.x < split) {
        float x = uv.x / max(0.001, split);
        float persp = 1.0 + (1.0 - x) * e * 0.25;
        vec2 u = vec2(x, (uv.y - 0.5) * persp + 0.5);
        if (u.y < 0.0 || u.y > 1.0) return vec4(0.03, 0.03, 0.05, 1.0);
        return texture(u_from, u) * (1.0 - e * 0.35);
      } else {
        float x = (uv.x - split) / max(0.001, 1.0 - split);
        float persp = 1.0 + x * (1.0 - e) * 0.25;
        vec2 u = vec2(x, (uv.y - 0.5) * persp + 0.5);
        if (u.y < 0.0 || u.y > 1.0) return vec4(0.03, 0.03, 0.05, 1.0);
        return texture(u_to, u) * (0.65 + e * 0.35);
      }
    }
  `,
  ripple_wave: `
    vec4 transition(vec2 uv) {
      float p = u_progress;
      vec2 d = uv - 0.5;
      float dist = length(d);
      vec2 off = d * sin(dist * 28.0 - p * 14.0) * 0.045 * sin(p * 3.14159) * u_intensity;
      vec4 a = texture(u_from, clamp(uv + off, 0.0, 1.0));
      vec4 b = texture(u_to, clamp(uv - off, 0.0, 1.0));
      return mix(a, b, smoothstep(0.2, 0.8, p));
    }
  `,
  film_burn: `
    float h(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float n(vec2 p){
      vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
      return mix(mix(h(i), h(i+vec2(1,0)), f.x), mix(h(i+vec2(0,1)), h(i+vec2(1,1)), f.x), f.y);
    }
    vec4 transition(vec2 uv) {
      float p = u_progress;
      float map = n(uv * 6.0) * 0.55 + n(uv * 13.0) * 0.25 + uv.x * 0.25;
      float edge = smoothstep(p - 0.14, p + 0.14, map);
      float ember = exp(-pow((map - p) / 0.06, 2.0));
      vec4 a = texture(u_from, uv);
      vec4 b = texture(u_to, uv);
      vec3 col = mix(b.rgb, a.rgb, edge) + vec3(1.0, 0.45, 0.08) * ember * 1.45 * u_intensity;
      return vec4(clamp(col, 0.0, 1.0), 1.0);
    }
  `,
  radial_blur: `
    vec4 transition(vec2 uv) {
      float p = u_progress;
      float peak = sin(p * 3.14159);
      vec2 c = uv - 0.5;
      vec4 a = vec4(0.0), b = vec4(0.0);
      for (int i = 0; i < 10; i++) {
        float t = float(i) / 9.0;
        float sc = 1.0 - t * 0.18 * peak * u_intensity;
        a += texture(u_from, clamp(c * sc + 0.5, 0.0, 1.0));
        b += texture(u_to, clamp(c * (2.0 - sc) + 0.5, 0.0, 1.0));
      }
      return mix(a, b, smoothstep(0.28, 0.72, p)) / 10.0;
    }
  `,
  cross_warp: `
    vec4 transition(vec2 uv) {
      float p = u_progress;
      float x = smoothstep(0.0, 1.0, (p * 2.0 + uv.x - 1.0));
      vec4 a = texture(u_from, clamp((uv - 0.5) * (1.0 - x) + 0.5, 0.0, 1.0));
      vec4 b = texture(u_to, clamp((uv - 0.5) * x + 0.5, 0.0, 1.0));
      return mix(a, b, x);
    }
  `,
  dream_dissolve: `
    vec4 transition(vec2 uv) {
      float p = u_progress;
      float peak = sin(p * 3.14159);
      vec2 sh = vec2(sin(uv.y * 12.0 + p * 8.0), cos(uv.x * 12.0 - p * 8.0)) * 0.014 * peak * u_intensity;
      vec4 a = texture(u_from, clamp(uv + sh, 0.0, 1.0));
      vec4 b = texture(u_to, clamp(uv - sh, 0.0, 1.0));
      vec4 m = mix(a, b, smoothstep(0.1, 0.9, p));
      return vec4(clamp(m.rgb + u_accent * 0.18 * peak, 0.0, 1.0), 1.0);
    }
  `,
};

function buildShaderBlendHtml(
  shaderBody: string,
  width: number,
  height: number,
  accentHex: string,
  direction: NonNullable<CreateTransitionInput['direction']>,
  intensity: number
): string {
  const isFullGlsl3 = /#version\s+300\s+es/.test(shaderBody);
  const fullFrag = isFullGlsl3
    ? shaderBody
    : `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_from;
uniform sampler2D u_to;
uniform float u_progress;
uniform float u_time;
uniform float u_intensity;
uniform vec2 u_resolution;
uniform vec2 u_dir;
uniform vec3 u_accent;
${shaderBody}
void main() {
  outColor = transition(v_uv);
}`;

  const hex = accentHex.replace('#', '');
  const ar = (parseInt(hex.slice(0, 2), 16) || 0) / 255;
  const ag = (parseInt(hex.slice(2, 4), 16) || 245) / 255;
  const ab = (parseInt(hex.slice(4, 6), 16) || 255) / 255;
  const dx = direction === 'left' ? 1 : direction === 'right' ? -1 : 0;
  const dy = direction === 'up' ? 1 : direction === 'down' ? -1 : 0;
  const cfg = JSON.stringify({
    frag: fullFrag,
    width,
    height,
    accent: [ar, ag, ab],
    dir: [dx || 1, dy],
    intensity,
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>html,body{margin:0;padding:0;width:${width}px;height:${height}px;overflow:hidden;background:#000;}canvas{display:block;width:${width}px;height:${height}px;}</style>
</head>
<body>
<canvas id="c" width="${width}" height="${height}"></canvas>
<script>
const CFG = ${cfg};
const canvas = document.getElementById('c');
const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true, premultipliedAlpha: false });
if (!gl) throw new Error('WebGL2 context unavailable.');
const vsSrc = \`#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = vec2((a_pos.x + 1.0) * 0.5, 1.0 - (a_pos.y + 1.0) * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}\`;
function compile(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('GLSL error: ' + gl.getShaderInfoLog(s));
  return s;
}
const prog = gl.createProgram();
gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, CFG.frag));
gl.linkProgram(prog);
if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('GLSL link error: ' + gl.getProgramInfoLog(prog));
gl.useProgram(prog);

const buf = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, buf);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, -1,1, 1,-1, 1,1]), gl.STATIC_DRAW);
const loc = gl.getAttribLocation(prog, 'a_pos');
gl.enableVertexAttribArray(loc);
gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

function makeTex(unit) {
  const t = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return t;
}
const texA = makeTex(0), texB = makeTex(1);
gl.uniform1i(gl.getUniformLocation(prog, 'u_from'), 0);
gl.uniform1i(gl.getUniformLocation(prog, 'u_to'), 1);
gl.uniform2f(gl.getUniformLocation(prog, 'u_resolution'), CFG.width, CFG.height);
gl.uniform2f(gl.getUniformLocation(prog, 'u_dir'), CFG.dir[0], CFG.dir[1]);
gl.uniform3f(gl.getUniformLocation(prog, 'u_accent'), CFG.accent[0], CFG.accent[1], CFG.accent[2]);
gl.uniform1f(gl.getUniformLocation(prog, 'u_intensity'), CFG.intensity);

function loadImg(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed loading transition frame image'));
    img.src = url;
  });
}

window.__renderPair = async (fromDataUrl, toDataUrl, progress, tSec) => {
  const [imgA, imgB] = await Promise.all([loadImg(fromDataUrl), loadImg(toDataUrl)]);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texA);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, imgA);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, texB);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, imgB);
  gl.uniform1f(gl.getUniformLocation(prog, 'u_progress'), progress);
  gl.uniform1f(gl.getUniformLocation(prog, 'u_time'), tSec);
  gl.viewport(0, 0, CFG.width, CFG.height);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
};
</script>
</body>
</html>`;
}

function wrapCustomShaderAsOverlay(
  fragmentShader: string,
  width: number,
  height: number,
  accentHex: string
): string {
  const hex = accentHex.replace('#', '');
  const ar = (parseInt(hex.slice(0, 2), 16) || 0) / 255;
  const ag = (parseInt(hex.slice(2, 4), 16) || 245) / 255;
  const ab = (parseInt(hex.slice(4, 6), 16) || 255) / 255;
  const isGlsl3 = /#version\s+300\s+es/.test(fragmentShader);
  const vs = isGlsl3
    ? '#version 300 es\nin vec2 a_pos; out vec2 v_uv; void main(){ v_uv=(a_pos+1.0)*0.5; gl_Position=vec4(a_pos,0.0,1.0); }'
    : 'attribute vec2 a_pos; varying vec2 v_uv; void main(){ v_uv=(a_pos+1.0)*0.5; gl_Position=vec4(a_pos,0.0,1.0); }';
  const cfg = JSON.stringify({ vs, fs: fragmentShader, width, height, accent: [ar, ag, ab] }).replace(/</g, '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8" /><style>html,body{margin:0;padding:0;width:${width}px;height:${height}px;overflow:hidden;background:transparent;}canvas{display:block;width:${width}px;height:${height}px;}</style></head><body><canvas id="c" width="${width}" height="${height}"></canvas><script>
const CFG = ${cfg};
const c = document.getElementById('c');
const gl = c.getContext('webgl2', { alpha: true, premultipliedAlpha: false, preserveDrawingBuffer: true }) || c.getContext('webgl', { alpha: true, premultipliedAlpha: false, preserveDrawingBuffer: true });
if (!gl) throw new Error('WebGL unavailable');
function sh(t, s){ const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error('GLSL compile error: ' + gl.getShaderInfoLog(o)); return o; }
const p = gl.createProgram();
gl.attachShader(p, sh(gl.VERTEX_SHADER, CFG.vs));
gl.attachShader(p, sh(gl.FRAGMENT_SHADER, CFG.fs));
gl.linkProgram(p);
if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('GLSL link error: ' + gl.getProgramInfoLog(p));
gl.useProgram(p);
const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]), gl.STATIC_DRAW);
const loc = gl.getAttribLocation(p, 'a_pos'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
window.__setTime = (tSec, frame, totalFrames) => {
  const prog = totalFrames > 1 ? frame / (totalFrames - 1) : 0.5;
  gl.viewport(0, 0, CFG.width, CFG.height);
  gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
  const uRes = gl.getUniformLocation(p, 'u_resolution'); if (uRes) gl.uniform2f(uRes, CFG.width, CFG.height);
  const uT = gl.getUniformLocation(p, 'u_time'); if (uT) gl.uniform1f(uT, tSec);
  const uP = gl.getUniformLocation(p, 'u_progress'); if (uP) gl.uniform1f(uP, prog);
  const uF = gl.getUniformLocation(p, 'u_frame'); if (uF) gl.uniform1f(uF, frame);
  const uA = gl.getUniformLocation(p, 'u_accent'); if (uA) gl.uniform3f(uA, CFG.accent[0], CFG.accent[1], CFG.accent[2]);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
};
</script></body></html>`;
}

async function probeMedia(ffprobe: string, filePath: string): Promise<{ durationSec: number; width: number; height: number; hasAudio: boolean }> {
  const r = await runCommand(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath], 20_000);
  if (r.code !== 0) throw new Error(`FFprobe failed on ${filePath}`);
  const parsed = JSON.parse(r.stdout) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
  };
  const v = parsed.streams?.find((s) => s.codec_type === 'video');
  return {
    durationSec: Number(parsed.format?.duration ?? 0),
    width: v?.width ?? 1080,
    height: v?.height ?? 1920,
    hasAudio: Boolean(parsed.streams?.some((s) => s.codec_type === 'audio')),
  };
}

/* ==========================================================================
 * Main Entry: createTransition
 * ========================================================================== */

export async function createTransition(input: CreateTransitionInput): Promise<CreateTransitionResult> {
  const mode: TransitionMode = input.mode ?? (input.clipAPath && input.clipBPath ? 'shader_blend' : 'stinger');
  const preset =
    input.preset ??
    (mode === 'luma_matte' ? 'ink_bleed' : mode === 'shader_blend' ? 'whip_blur' : 'neon_slash');
  const direction = input.direction ?? 'right';
  const durationSec = Math.max(0.2, Math.min(4.0, input.durationSec ?? (mode === 'shader_blend' ? 0.6 : 0.85)));
  const fps = Math.max(15, Math.min(60, Math.round(input.fps ?? 30)));
  const cutPoint = Math.max(0.25, Math.min(0.75, input.cutPoint ?? 0.5));
  const intensity = Math.max(0.3, Math.min(2.0, input.intensity ?? 1.0));
  const primaryColor = sanitizeHexColor(input.primaryColor, '#09090b');
  const secondaryColor = sanitizeHexColor(input.secondaryColor, '#1e293b');
  const accentColor = sanitizeHexColor(input.accentColor, '#00F5FF');

  const binary = detectChromiumBrowser();
  if (!binary) throw new Error('No Chromium browser found (Chrome, Edge, Brave, or Helium) to render transitions.');
  const ffmpeg = await requireFfmpeg();
  const ffprobe = await requireFfprobe();

  const outDir = getStudioSubdir('transitions');

  // Auto-generate matched transition SFX WAV if requested
  let sfxPath: string | undefined;
  let chosenSfxPreset: SfxPreset | undefined;
  const wantSfx = input.includeSfx ?? mode !== 'shader_blend';
  if (wantSfx) {
    chosenSfxPreset = input.sfxPreset ?? DEFAULT_SFX_BY_PRESET[preset] ?? 'whoosh';
    try {
      const sfxRes = await generateProceduralAudio({
        kind: 'sfx',
        preset: chosenSfxPreset,
        durationSec: Math.max(0.3, Math.min(2.0, durationSec)),
        intensity: Math.min(1.4, intensity),
        outputFileName: `tr-sfx-${preset}-${Date.now()}.wav`,
      });
      sfxPath = sfxRes.audioPath;
    } catch {
      // non-fatal
    }
  }

  /* ---------- MODE A: True 2-Clip WebGL2 Shader Blend ---------- */
  if (mode === 'shader_blend') {
    if (!input.clipAPath || !input.clipBPath) {
      throw new Error('mode="shader_blend" requires both clipAPath and clipBPath.');
    }
    const clipA = path.resolve(input.clipAPath);
    const clipB = path.resolve(input.clipBPath);
    if (!fs.existsSync(clipA)) throw new Error(`clipAPath not found: ${clipA}`);
    if (!fs.existsSync(clipB)) throw new Error(`clipBPath not found: ${clipB}`);

    const metaA = await probeMedia(ffprobe, clipA);
    const metaB = await probeMedia(ffprobe, clipB);
    const width = Math.max(128, Math.round(input.width ?? metaA.width) - (Math.round(input.width ?? metaA.width) % 2));
    const height = Math.max(128, Math.round(input.height ?? metaA.height) - (Math.round(input.height ?? metaA.height) % 2));
    const trDur = Math.min(durationSec, Math.max(0.2, metaA.durationSec * 0.45), Math.max(0.2, metaB.durationSec * 0.45));
    const totalFrames = Math.max(4, Math.round(trDur * fps));

    const shaderBody =
      preset === 'custom_shader' && input.fragmentShader?.trim()
        ? input.fragmentShader.trim()
        : GL_TRANSITION_SHADERS[preset] ?? GL_TRANSITION_SHADERS.whip_blur;

    const fileName = safeFileName(input.outputFileName || `transition-${preset}-${Date.now()}.mp4`, '.mp4');
    const outputPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-tr-shader-'));
    logEvent('info', 'vfx', 'transition_start', `Rendering 2-clip WebGL2 transition "${preset}" (${width}x${height}, ${totalFrames}f @ ${fps}fps)...`, {
      mode,
      preset,
      outputPath,
    });

    try {
      const framesADir = path.join(tmpDir, 'a');
      const framesBDir = path.join(tmpDir, 'b');
      fs.mkdirSync(framesADir);
      fs.mkdirSync(framesBDir);

      const startA = Math.max(0, metaA.durationSec - trDur);
      const scaleFilter = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=${fps}`;
      const [extA, extB] = await Promise.all([
        runCommand(ffmpeg, ['-y', '-ss', startA.toFixed(3), '-i', clipA, '-t', trDur.toFixed(3), '-vf', scaleFilter, '-frames:v', String(totalFrames), '-q:v', '3', path.join(framesADir, 'f%04d.jpg')], 60_000),
        runCommand(ffmpeg, ['-y', '-i', clipB, '-t', trDur.toFixed(3), '-vf', scaleFilter, '-frames:v', String(totalFrames), '-q:v', '3', path.join(framesBDir, 'f%04d.jpg')], 60_000),
      ]);
      if (extA.code !== 0) throw new Error(`Failed extracting Clip A transition frames: ${extA.stderr.slice(-500)}`);
      if (extB.code !== 0) throw new Error(`Failed extracting Clip B transition frames: ${extB.stderr.slice(-500)}`);

      const filesA = fs.readdirSync(framesADir).filter((f) => f.endsWith('.jpg')).sort();
      const filesB = fs.readdirSync(framesBDir).filter((f) => f.endsWith('.jpg')).sort();
      if (filesA.length === 0 || filesB.length === 0) {
        throw new Error('Could not extract overlapping transition frames from clips.');
      }

      const transOnlyPath = path.join(tmpDir, 'trans_only.mp4');
      const hwEnc = await detectHardwareEncoder();
      const html = buildShaderBlendHtml(shaderBody, width, height, accentColor, direction, intensity);
      const browser = await chromium.launch({
        executablePath: binary.path,
        headless: true,
        args: ['--no-sandbox', '--disable-gpu-sandbox', '--use-gl=angle'],
      });
      const pipe = startPngPipeEncoder(
        ffmpeg,
        fps,
        [...buildH264EncodeArgs('libx264', 'high_bitrate'), ...buildRec709ColorArgs(), '-video_track_timescale', '90000', transOnlyPath],
        180_000
      );
      try {
        const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
        const pageErrors: string[] = [];
        page.on('pageerror', (e) => pageErrors.push(e.message));
        await page.setContent(html, { waitUntil: 'domcontentloaded' });
        if (pageErrors.length > 0) throw new Error(`Shader transition init failed: ${pageErrors.join(' | ')}`);

        for (let f = 0; f < totalFrames; f++) {
          const fa = path.join(framesADir, filesA[Math.min(f, filesA.length - 1)]);
          const fb = path.join(framesBDir, filesB[Math.min(f, filesB.length - 1)]);
          const urlA = `data:image/jpeg;base64,${fs.readFileSync(fa).toString('base64')}`;
          const urlB = `data:image/jpeg;base64,${fs.readFileSync(fb).toString('base64')}`;
          const prog = totalFrames > 1 ? f / (totalFrames - 1) : 0.5;
          await page.evaluate(
            ({ a, b, p, t }) => (window as unknown as { __renderPair: (a: string, b: string, p: number, t: number) => Promise<void> }).__renderPair(a, b, p, t),
            { a: urlA, b: urlB, p: prog, t: f / fps }
          );
          const png = await page.screenshot({ type: 'png' });
          await pipe.writeFrame(png);
        }
        const enc = await pipe.finish();
        if (enc.code !== 0) throw new Error(`Transition encode failed: ${enc.stderr.slice(-700)}`);
      } catch (err) {
        pipe.abort();
        throw err;
      } finally {
        await browser.close();
      }

      if (input.joinFullClips === false) {
        fs.copyFileSync(transOnlyPath, outputPath);
      } else {
        // Stitch Clip A body + WebGL2 transition bridge + Clip B body with smooth qsin audio crossfade!
        const aHeadDur = Math.max(0, metaA.durationSec - trDur);
        const normA = path.join(tmpDir, 'normA.mp4');
        const normB = path.join(tmpDir, 'normB.mp4');
        const audioA = metaA.hasAudio ? `[0:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a]` : `[1:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a]`;
        const audioB = metaB.hasAudio ? `[0:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a]` : `[1:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a]`;

        const argsA = ['-y', '-i', clipA, ...(!metaA.hasAudio ? ['-f', 'lavfi', '-t', String(metaA.durationSec), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000'] : []), '-filter_complex', `[0:v]${scaleFilter},setsar=1,format=yuv420p[v];${audioA}`, '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-video_track_timescale', '90000', '-c:a', 'aac', '-b:a', '192k', '-shortest', normA];
        const argsB = ['-y', '-i', clipB, ...(!metaB.hasAudio ? ['-f', 'lavfi', '-t', String(metaB.durationSec), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000'] : []), '-filter_complex', `[0:v]${scaleFilter},setsar=1,format=yuv420p[v];${audioB}`, '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-video_track_timescale', '90000', '-c:a', 'aac', '-b:a', '192k', '-shortest', normB];
        const [rA, rB] = await Promise.all([runCommand(ffmpeg, argsA, 120_000), runCommand(ffmpeg, argsB, 120_000)]);
        if (rA.code !== 0 || rB.code !== 0) throw new Error(`Clip normalization failed: ${(rA.stderr || rB.stderr).slice(-600)}`);

        const fc =
          aHeadDur > 0.05
            ? `[0:v]trim=0:${aHeadDur.toFixed(3)},setpts=PTS-STARTPTS[va];[1:v]setpts=PTS-STARTPTS[vt];[2:v]trim=${trDur.toFixed(3)},setpts=PTS-STARTPTS[vb];[va][vt][vb]concat=n=3:v=1:a=0[vout];[0:a][2:a]acrossfade=d=${trDur.toFixed(3)}:c1=qsin:c2=qsin[aout]`
            : `[1:v]setpts=PTS-STARTPTS[vt];[2:v]trim=${trDur.toFixed(3)},setpts=PTS-STARTPTS[vb];[vt][vb]concat=n=2:v=1:a=0[vout];[0:a][2:a]acrossfade=d=${trDur.toFixed(3)}:c1=qsin:c2=qsin[aout]`;

        const joinArgs = ['-y', '-i', normA, '-i', transOnlyPath, '-i', normB, '-filter_complex', fc, '-map', '[vout]', '-map', '[aout]'];
        const tailArgs = [...buildRec709ColorArgs(), '-c:a', 'aac', '-ar', '48000', '-b:a', '192k', '-movflags', '+faststart', outputPath];
        let jr = await runCommand(ffmpeg, [...joinArgs, ...buildH264EncodeArgs(hwEnc, 'youtube_1080p'), ...tailArgs], 180_000);
        if (jr.code !== 0 && hwEnc !== 'libx264') {
          jr = await runCommand(ffmpeg, [...joinArgs, ...buildH264EncodeArgs('libx264', 'youtube_1080p'), ...tailArgs], 180_000);
        }
        if (jr.code !== 0) throw new Error(`Shader transition stitch failed: ${jr.stderr.slice(-800)}`);
      }

      let previewSheetPath: string | undefined;
      if (input.createPreviewSheet !== false) {
        const frames = await extractFrames({ videoPath: outputPath, count: 4, createContactSheet: true }).catch(() => null);
        previewSheetPath = frames?.contactSheetPath;
      }

      logEvent('success', 'vfx', 'transition_complete', `Created 2-clip WebGL2 "${preset}" transition -> ${path.basename(outputPath)}.`, { outputPath, mode, preset });
      return {
        mode,
        preset,
        outputPath,
        width,
        height,
        fps,
        durationSec: Math.round(trDur * 100) / 100,
        cutPoint: 0.5,
        cutOffsetSec: Math.round((trDur * 0.5) * 1000) / 1000,
        sfxPath,
        sfxPreset: chosenSfxPreset,
        previewSheetPath,
        usageHint: 'Joined video is ready to use directly as a clip in edit_video (or standalone).',
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /* ---------- MODE B & C: Alpha Stinger Overlay OR Luma Matte ---------- */
  const width = Math.max(128, Math.min(3840, Math.round(input.width ?? 1080) - (Math.round(input.width ?? 1080) % 2)));
  const height = Math.max(128, Math.min(3840, Math.round(input.height ?? 1920) - (Math.round(input.height ?? 1920) % 2)));
  const totalFrames = Math.max(4, Math.round(durationSec * fps));
  const outFmt =
    mode === 'luma_matte'
      ? 'mp4'
      : input.outputFormat ?? 'webm_alpha';
  const ext = outFmt === 'mp4' ? '.mp4' : outFmt === 'mov_alpha' || outFmt === 'prores_alpha' ? '.mov' : '.webm';
  const fileName = safeFileName(input.outputFileName || `${mode}-${preset}-${Date.now()}${ext}`, ext);
  const outputPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  let html: string;
  if (preset === 'custom_html' && input.customHtml?.trim()) {
    const rawHtml = input.customHtml.trim();
    const runtimeTag = `<script>${YTVFX_RUNTIME_JS}</script>`;
    html = /<\/head>/i.test(rawHtml)
      ? rawHtml.replace(/<\/head>/i, `${runtimeTag}</head>`)
      : `${runtimeTag}${rawHtml}`;
  } else if (preset === 'custom_shader' && input.fragmentShader?.trim()) {
    html = wrapCustomShaderAsOverlay(input.fragmentShader.trim(), width, height, accentColor);
  } else if (mode === 'luma_matte') {
    html = buildLumaMatteHtml(preset, width, height, direction, intensity);
  } else {
    const logoDataUrl = input.logoPath ? fileToDataUrl(input.logoPath) : undefined;
    html = buildStingerHtml(
      preset,
      width,
      height,
      durationSec,
      cutPoint,
      primaryColor,
      secondaryColor,
      accentColor,
      direction,
      intensity,
      input.title,
      input.subtitle,
      logoDataUrl
    );
  }

  logEvent('info', 'vfx', 'transition_start', `Rendering ${mode} transition "${preset}" (${width}x${height}, ${totalFrames}f @ ${fps}fps)...`, {
    mode,
    preset,
    outputPath,
    outFmt,
  });

  const encArgs =
    outFmt === 'mp4'
      ? [...buildH264EncodeArgs('libx264', 'high_bitrate'), ...buildRec709ColorArgs(), '-movflags', '+faststart', outputPath]
      : outFmt === 'prores_alpha'
      ? ['-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-vendor', 'apl0', outputPath]
      : outFmt === 'mov_alpha'
      ? ['-c:v', 'png', '-pix_fmt', 'rgba', outputPath]
      : ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-b:v', '0', '-crf', '22', '-deadline', 'realtime', '-cpu-used', '4', outputPath];

  const browser = await chromium.launch({
    executablePath: binary.path,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu-sandbox', '--use-gl=angle'],
  });
  const pipe = startPngPipeEncoder(ffmpeg, fps, encArgs, 180_000);
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const hasHook = await page.evaluate(async () => {
      const imgs = Array.from(document.images);
      await Promise.all(imgs.map((im) => (im.complete ? Promise.resolve() : new Promise((r) => { im.onload = r; im.onerror = r; }))));
      return typeof (window as unknown as { __setTime?: unknown }).__setTime === 'function';
    });
    if (!hasHook) {
      throw new Error(`Transition HTML did not define window.__setTime(tSec, frame, totalFrames).${pageErrors.length ? ' Errors: ' + pageErrors.join(' | ') : ''}`);
    }

    for (let f = 0; f < totalFrames; f++) {
      const tSec = f / fps;
      await page.evaluate(
        ({ t, fr, tot }) => (window as unknown as { __setTime: (t: number, f: number, n: number) => void }).__setTime(t, fr, tot),
        { t: tSec, fr: f, tot: totalFrames }
      );
      const png = await page.screenshot({ type: 'png', omitBackground: mode === 'stinger' && outFmt !== 'mp4' });
      await pipe.writeFrame(png);
    }
    const enc = await pipe.finish();
    if (enc.code !== 0) throw new Error(`Transition encode failed: ${enc.stderr.slice(-800)}`);
  } catch (err) {
    pipe.abort();
    throw err;
  } finally {
    await browser.close();
  }

  let previewSheetPath: string | undefined;
  if (input.createPreviewSheet !== false) {
    const frames = await extractFrames({ videoPath: outputPath, count: 4, createContactSheet: true }).catch(() => null);
    previewSheetPath = frames?.contactSheetPath;
  }

  const cutOffsetSec = Math.round(durationSec * cutPoint * 1000) / 1000;
  logEvent('success', 'vfx', 'transition_complete', `Created ${mode} transition "${preset}" -> ${path.basename(outputPath)} (cut @ ${cutOffsetSec}s).`, {
    outputPath,
    mode,
    preset,
    sfxPath,
  });

  return {
    mode,
    preset,
    outputPath,
    width,
    height,
    fps,
    durationSec,
    cutPoint,
    cutOffsetSec,
    sfxPath,
    sfxPreset: chosenSfxPreset,
    previewSheetPath,
    usageHint:
      mode === 'luma_matte'
        ? `Pass transitionMattePath="${outputPath}" (and optional transitionSfx="${sfxPath ?? 'auto'}") on any clip in edit_video.`
        : `Pass transitionStingerPath="${outputPath}", transitionCutPoint=${cutPoint} (and optional transitionSfx="${sfxPath ?? 'auto'}") on any clip in edit_video.`,
  };
}
