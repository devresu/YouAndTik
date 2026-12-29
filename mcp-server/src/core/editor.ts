import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeAudioBeats } from './beats.js';
import { mixAudioTracks, type MixAudioTrack } from './audio.js';
import {
  buildH264EncodeArgs,
  detectHardwareEncoder,
  escapeFilterPath,
  getStudioSubdir,
  requireFfmpeg,
  requireFfprobe,
  runCommand,
  runWithConcurrency,
  safeFileName,
  sanitizeHexColor,
} from './media-bin.js';
import { detectSilence } from './recorder.js';
import { logEvent } from './store.js';
import { buildAssCaptions, type CaptionOptions } from './vfx.js';
import { inspectVideo, type VideoInspection } from './video.js';

export type ColorGradePreset =
  | 'none'
  | 'auto_enhance'
  | 'cinematic_teal_orange'
  | 'moody_dark'
  | 'crisp_bright'
  | 'vintage_film'
  | 'warm_golden'
  | 'cyberpunk_neon'
  | 'noir_bw'
  | 'duotone_bw_red'
  | 'sunset_glow'
  | 'arctic_cool'
  | 'pastel_soft'
  | 'high_contrast_punch';

export type TransitionType =
  | 'none'
  | 'fade'
  | 'fadeblack'
  | 'fadewhite'
  | 'wipeleft'
  | 'wiperight'
  | 'wipeup'
  | 'wipedown'
  | 'slideleft'
  | 'slideright'
  | 'circleopen'
  | 'circleclose'
  | 'pixelize'
  | 'radial'
  | 'smoothleft'
  | 'zoomin'
  | 'dissolve'
  | 'hblur';

export interface TimelineClip {
  path?: string; // video or image; omit for solid color card
  durationSec?: number; // required for images/color cards
  backgroundColor?: string;
  startSec?: number; // trim start (video)
  endSec?: number; // trim end (video)
  speed?: number; // 0.1..8.0
  reverse?: boolean;
  flipH?: boolean;
  flipV?: boolean;
  rotateDeg?: 0 | 90 | 180 | 270;
  mute?: boolean;
  volume?: number; // 0..3
  kenBurns?: boolean; // gentle zoom for still images
  opticalFlowFps?: number; // Smooth minterpolate optical-flow slow-mo / frame interpolation
  freezeAtSec?: number; // Dramatic freeze-frame hold inside this clip (seconds from clip start)
  freezeDurationSec?: number; // Duration to hold the freeze frame (default 1.2s)
  crop?: { x: number; y: number; width: number; height: number };
  removeSilence?: boolean | { thresholdDb?: number; minSilenceSec?: number; paddingSec?: number };
  transitionOut?: TransitionType;
  transitionDurationSec?: number;
}

export interface OverlayKeyframe {
  t: number; // timeline seconds
  x?: number;
  y?: number;
  rotationDeg?: number;
}

export interface TimelineOverlay {
  path: string;
  startSec?: number;
  endSec?: number;
  x?: number | string; // pixels or FFmpeg expr like "(W-w)/2"
  y?: number | string; // pixels or FFmpeg expr like "H-h-60"
  width?: number;
  height?: number;
  opacity?: number; // 0..1
  rotationDeg?: number; // static or keyframed rotation
  keyframes?: OverlayKeyframe[]; // piecewise-linear animated position/rotation keyframes!
  motion?: 'none' | 'slide_in_left' | 'slide_in_right' | 'slide_in_bottom' | 'float_bob' | 'pop_in' | 'bounce' | 'shake_funny';
  chromaKey?: { color?: string; similarity?: number; blend?: number };
  blendMode?: 'normal' | 'screen' | 'add' | 'multiply' | 'overlay';
  loop?: boolean;
}

export interface PrivacyBlurRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  startSec?: number;
  endSec?: number;
  sigma?: number; // blur strength (default 20)
}

export interface SpotlightRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  startSec?: number;
  endSec?: number;
  dim?: number; // darkness around spotlight 0.1..0.9
  borderColor?: string;
}

export interface AutoBeatSyncConfig {
  audioPath?: string; // defaults to musicPath
  effect: 'zoom_punch' | 'flash_white' | 'camera_shake' | 'rgb_glitch';
  strongDropsOnly?: boolean;
  pulseDurationSec?: number;
  intensity?: number;
  maxHits?: number;
}

export interface TimedVfxEvent {
  type: 'zoom_punch' | 'camera_shake' | 'rgb_glitch' | 'vhs_retro' | 'flash_white' | 'flash_black' | 'blur_soft' | 'glow_bloom' | 'motion_trail';
  startSec: number;
  endSec: number;
  intensity?: number; // 0.2..2.0
}

export interface SfxCue {
  path: string;
  atSec: number;
  volume?: number;
}

export interface EditVideoInput {
  clips: TimelineClip[];
  outputFileName?: string;
  outputPath?: string;
  format?: 'vertical_9x16' | 'landscape_16x9' | 'square_1x1' | 'portrait_4x5' | 'custom';
  width?: number;
  height?: number;
  fps?: number;
  fitMode?: 'crop_center' | 'blur_background' | 'fit_pad';
  padColor?: string;
  colorGrade?: ColorGradePreset;
  lutPath?: string; // Optional real 3D LUT (.cube / .3dl) cinema color grading
  customVideoFilter?: string; // Optional raw FFmpeg video filter chain applied after color grade
  customAudioFilter?: string; // Optional raw FFmpeg audio filter chain applied to final audio
  hwAccel?: boolean; // Auto-use GPU H.264 encoder (NVENC/QSV/AMF/VideoToolbox) with libx264 fallback (default true)
  brightness?: number; // -0.5..0.5
  contrast?: number; // 0.5..2.0
  saturation?: number; // 0..3.0
  gamma?: number; // 0.5..2.0
  sharpness?: number; // 0..2.0
  vignette?: boolean;
  filmGrain?: number; // 0..40
  anamorphicBars?: boolean; // 2.39:1 cinema letterbox bars
  privacyBlurs?: PrivacyBlurRegion[];
  spotlights?: SpotlightRegion[];
  autoBeatSync?: AutoBeatSyncConfig;
  vfxEvents?: TimedVfxEvent[];
  overlays?: TimelineOverlay[];
  captions?: CaptionOptions;
  progressBar?: { enabled: boolean; color?: string; heightPx?: number; position?: 'top' | 'bottom' };
  waveform?: { enabled: boolean; color?: string; heightPx?: number; position?: 'top' | 'bottom' | 'center'; mode?: 'line' | 'p2p' | 'cline' };
  voiceoverPath?: string;
  voiceoverVolume?: number;
  musicPath?: string;
  musicVolume?: number;
  musicLoop?: boolean;
  duckMusic?: boolean;
  sfxEvents?: SfxCue[];
  denoiseOriginalAudio?: boolean;
  normalizeAudio?: boolean;
  quality?: 'draft_fast' | 'shorts_tiktok' | 'youtube_1080p' | 'youtube_4k' | 'high_bitrate' | 'cinema_master';
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

function resolveDimensions(input: EditVideoInput): { width: number; height: number } {
  if (input.width && input.height) {
    return {
      width: Math.max(128, Math.round(input.width) - (Math.round(input.width) % 2)),
      height: Math.max(128, Math.round(input.height) - (Math.round(input.height) % 2)),
    };
  }
  switch (input.format) {
    case 'landscape_16x9':
      return input.quality === 'youtube_4k' ? { width: 3840, height: 2160 } : { width: 1920, height: 1080 };
    case 'square_1x1':
      return { width: 1080, height: 1080 };
    case 'portrait_4x5':
      return { width: 1080, height: 1350 };
    default:
      return { width: 1080, height: 1920 };
  }
}

async function probeHasAudio(ffprobe: string, filePath: string): Promise<{ hasAudio: boolean; durationSec: number }> {
  const r = await runCommand(
    ffprobe,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    20_000
  );
  if (r.code !== 0) return { hasAudio: false, durationSec: 0 };
  const parsed = JSON.parse(r.stdout) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string }>;
  };
  return {
    hasAudio: Boolean(parsed.streams?.some((s) => s.codec_type === 'audio')),
    durationSec: Number(parsed.format?.duration ?? 0),
  };
}

function buildFitFilter(
  fitMode: NonNullable<EditVideoInput['fitMode']>,
  width: number,
  height: number,
  padColor: string,
  extraTransform = ''
): string {
  const pre = extraTransform ? `${extraTransform},` : '';
  if (fitMode === 'blur_background') {
    // Apply transforms ONCE before splitting into blurred bg + crisp fg (avoids double-reverse/cost).
    return `${pre}split=2[fgsrc][bgsrc];[bgsrc]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=26:4,eq=brightness=-0.12[bg];[fgsrc]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1`;
  }
  if (fitMode === 'fit_pad') {
    return `${pre}scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=${padColor},setsar=1`;
  }
  return `${pre}scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1`;
}

function buildColorGradeFilter(input: EditVideoInput): string[] {
  const f: string[] = [];
  switch (input.colorGrade ?? 'none') {
    case 'auto_enhance':
      f.push('eq=contrast=1.08:saturation=1.14:brightness=0.02:gamma=1.03', 'unsharp=5:5:0.65:5:5:0.0');
      break;
    case 'cinematic_teal_orange':
      f.push('eq=contrast=1.12:saturation=1.18:brightness=-0.02', 'colorbalance=rs=-0.07:gs=-0.02:bs=0.10:rh=0.10:gh=0.02:bh=-0.08');
      break;
    case 'moody_dark':
      f.push('eq=contrast=1.18:brightness=-0.07:saturation=0.82', 'curves=all=0/0 0.25/0.19 0.75/0.72 1/0.94');
      break;
    case 'crisp_bright':
      f.push('eq=contrast=1.08:brightness=0.05:saturation=1.12', 'unsharp=5:5:0.7:5:5:0.0');
      break;
    case 'vintage_film':
      f.push('eq=contrast=0.96:saturation=0.78:brightness=0.03', 'colorbalance=rs=0.08:gs=0.04:bs=-0.08:rh=0.05:gh=0.02:bh=-0.05', 'curves=all=0/0.06 1/0.93');
      break;
    case 'warm_golden':
      f.push('eq=contrast=1.08:saturation=1.16:brightness=0.02', 'colorbalance=rs=0.10:gs=0.04:bs=-0.09:rh=0.12:gh=0.05:bh=-0.10');
      break;
    case 'cyberpunk_neon':
      f.push('eq=contrast=1.24:saturation=1.55:brightness=-0.04', 'colorbalance=rs=-0.10:gs=-0.04:bs=0.16:rh=0.16:gh=-0.08:bh=0.14');
      break;
    case 'noir_bw':
      f.push('hue=s=0', 'eq=contrast=1.35:brightness=-0.04', 'curves=all=0/0 0.3/0.22 0.7/0.78 1/1');
      break;
    case 'duotone_bw_red':
      f.push('hue=s=0', 'eq=contrast=1.28', 'colorbalance=rs=0.22:gs=-0.08:bs=-0.08:rh=0.25:gh=-0.08:bh=-0.08');
      break;
    case 'sunset_glow':
      f.push('eq=contrast=1.10:saturation=1.28:brightness=0.02', 'colorbalance=rs=0.16:gs=-0.02:bs=-0.12:rh=0.18:gh=0.02:bh=-0.14');
      break;
    case 'arctic_cool':
      f.push('eq=contrast=1.08:saturation=0.92:brightness=0.03', 'colorbalance=rs=-0.09:gs=0.02:bs=0.14:rh=-0.06:gh=0.04:bh=0.12');
      break;
    case 'pastel_soft':
      f.push('eq=contrast=0.92:saturation=0.88:brightness=0.06', 'curves=all=0/0.05 1/0.98');
      break;
    case 'high_contrast_punch':
      f.push('eq=contrast=1.26:saturation=1.28:gamma=0.98', 'unsharp=5:5:0.8:5:5:0.0');
      break;
    default:
      break;
  }

  const eqParts: string[] = [];
  if (input.brightness !== undefined && input.brightness !== 0) eqParts.push(`brightness=${input.brightness}`);
  if (input.contrast !== undefined && input.contrast !== 1) eqParts.push(`contrast=${input.contrast}`);
  if (input.saturation !== undefined && input.saturation !== 1) eqParts.push(`saturation=${input.saturation}`);
  if (input.gamma !== undefined && input.gamma !== 1) eqParts.push(`gamma=${input.gamma}`);
  if (eqParts.length) f.push(`eq=${eqParts.join(':')}`);

  if (input.lutPath) {
    const lp = path.resolve(input.lutPath);
    if (!fs.existsSync(lp)) throw new Error(`LUT file not found: ${lp}`);
    f.push(`lut3d='${escapeFilterPath(lp)}'`);
  }
  if (input.sharpness && input.sharpness > 0) {
    f.push(`unsharp=5:5:${Math.min(2.5, input.sharpness)}:5:5:0.0`);
  }
  if (input.filmGrain && input.filmGrain > 0) {
    f.push(`noise=alls=${Math.min(40, Math.round(input.filmGrain))}:allf=t+u`);
  }
  if (input.vignette) {
    f.push('vignette=PI/4');
  }
  if (input.customVideoFilter?.trim()) {
    const cf = input.customVideoFilter.trim();
    if (/[;|\r\n`]/.test(cf)) throw new Error('customVideoFilter must be a linear filter chain without ";", "|", newlines, or backticks.');
    f.push(cf);
  }
  return f;
}

function buildKeyframeExpr(
  keyframes: OverlayKeyframe[] | undefined,
  prop: 'x' | 'y' | 'rotationDeg',
  fallback: string
): string {
  if (!keyframes || keyframes.length === 0) return fallback;
  const pts = keyframes
    .filter((k) => typeof k[prop] === 'number' && Number.isFinite(k[prop]))
    .sort((a, b) => a.t - b.t)
    .map((k) => ({ t: k.t, v: k[prop]! }));
  if (pts.length === 0) return fallback;
  if (pts.length === 1) return String(pts[0].v);
  let expr = String(pts[pts.length - 1].v);
  for (let i = pts.length - 2; i >= 0; i--) {
    const a = pts[i], b = pts[i + 1];
    const dt = Math.max(0.001, b.t - a.t);
    const seg = `${a.v}+(${b.v - a.v})*(t-${a.t.toFixed(3)})/${dt.toFixed(3)}`;
    expr = `if(lt(t,${b.t.toFixed(3)}),${seg},${expr})`;
  }
  return `if(lt(t,${pts[0].t.toFixed(3)}),${pts[0].v},${expr})`;
}

function buildTimedVfxFilters(events: TimedVfxEvent[], width: number, height: number, fps: number): string[] {
  const filters: string[] = [];
  const zoomEvents = events.filter((ev) => ev.type === 'zoom_punch');
  const shakeEvents = events.filter((ev) => ev.type === 'camera_shake');

  // Combine ALL zoom_punch events into ONE zoompan filter (avoids jitter & huge slowdowns on autoBeatSync!)
  if (zoomEvents.length > 0) {
    const terms = zoomEvents.map((ev) => {
      const s = Math.max(0, ev.startSec);
      const e = Math.max(s + 0.05, ev.endSec);
      const k = Math.max(0.2, Math.min(2.0, ev.intensity ?? 1.0));
      const zBoost = Math.min(0.4, 0.16 * k).toFixed(3);
      const span = Math.max(0.05, e - s).toFixed(3);
      return `if(between(in_time,${s.toFixed(3)},${e.toFixed(3)}),${zBoost}*sin(3.14159*(in_time-${s.toFixed(3)})/${span}),0)`;
    });
    filters.push(
      `zoompan=z='1+min(0.45,${terms.join('+')})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${width}x${height}:fps=${fps}`
    );
  }

  // Combine ALL camera_shake events into ONE scale+crop filter with clamped bounds
  if (shakeEvents.length > 0) {
    const maxPx = Math.max(
      ...shakeEvents.map((ev) => Math.max(4, Math.round(14 * Math.max(0.2, Math.min(2.0, ev.intensity ?? 1.0)))))
    );
    const dxTerms = shakeEvents.map((ev) => {
      const s = Math.max(0, ev.startSec);
      const e = Math.max(s + 0.05, ev.endSec);
      const px = Math.max(4, Math.round(14 * Math.max(0.2, Math.min(2.0, ev.intensity ?? 1.0))));
      return `if(between(t,${s.toFixed(3)},${e.toFixed(3)}),${px}*sin(t*73),0)`;
    });
    const dyTerms = shakeEvents.map((ev) => {
      const s = Math.max(0, ev.startSec);
      const e = Math.max(s + 0.05, ev.endSec);
      const px = Math.max(4, Math.round(14 * Math.max(0.2, Math.min(2.0, ev.intensity ?? 1.0))));
      return `if(between(t,${s.toFixed(3)},${e.toFixed(3)}),${px}*cos(t*97),0)`;
    });
    filters.push(
      `scale=${width + maxPx * 2}:${height + maxPx * 2}`,
      `crop=${width}:${height}:x='clip(${maxPx}+${dxTerms.join('+')},0,${maxPx * 2})':y='clip(${maxPx}+${dyTerms.join('+')},0,${maxPx * 2})'`
    );
  }

  for (const ev of events) {
    if (ev.type === 'zoom_punch' || ev.type === 'camera_shake') continue;
    const s = Math.max(0, ev.startSec);
    const e = Math.max(s + 0.05, ev.endSec);
    const en = `between(t,${s.toFixed(3)},${e.toFixed(3)})`;
    const k = Math.max(0.2, Math.min(2.0, ev.intensity ?? 1.0));
    switch (ev.type) {
      case 'vhs_retro': {
        const shift = Math.max(2, Math.round(7 * k));
        filters.push(
          `rgbashift=rh=-${shift}:bh=${shift}:enable='${en}'`,
          `noise=alls=${Math.round(16 * k)}:allf=t+u:enable='${en}'`,
          `eq=contrast=0.95:saturation=0.82:enable='${en}'`
        );
        break;
      }
      case 'rgb_glitch': {
        const shift = Math.max(2, Math.round(12 * k));
        filters.push(`rgbashift=rh=-${shift}:bh=${shift}:rv=${Math.round(shift * 0.3)}:enable='${en}'`);
        break;
      }
      case 'flash_white': {
        filters.push(`eq=brightness=${Math.min(0.85, 0.55 * k)}:enable='${en}'`);
        break;
      }
      case 'flash_black': {
        filters.push(`eq=brightness=-${Math.min(0.95, 0.78 * k)}:enable='${en}'`);
        break;
      }
      case 'blur_soft': {
        filters.push(`gblur=sigma=${Math.min(20, 6 * k)}:enable='${en}'`);
        break;
      }
      case 'motion_trail': {
        filters.push(`tblend=all_mode=average:all_opacity=${Math.min(0.8, 0.45 * k)}:enable='${en}'`);
        break;
      }
      case 'glow_bloom': {
        // Implemented cleanly via brightness/soft unsharp fallback inside single-stream chain
        filters.push(`unsharp=7:7:-${(0.6 * k).toFixed(2)}:7:7:0:enable='${en}'`, `eq=contrast=${(1 + 0.08 * k).toFixed(2)}:brightness=${(0.05 * k).toFixed(2)}:enable='${en}'`);
        break;
      }
      default:
        break;
    }
  }
  return filters;
}

function pushMediaInput(args: string[], filePath: string, preFlags: string[] = []): void {
  const isWebm = path.extname(filePath).toLowerCase() === '.webm';
  args.push(...preFlags);
  // CRITICAL: FFmpeg's native vp9 decoder drops the yuva420p alpha plane!
  // Force libvpx-vp9 before -i so transparent WebM overlays keep full alpha.
  if (isWebm) {
    args.push('-c:v', 'libvpx-vp9');
  }
  args.push('-i', filePath);
}

export async function editVideo(input: EditVideoInput): Promise<{
  outputPath: string;
  inspection: VideoInspection;
  clipCount: number;
  captionsApplied: boolean;
  silenceCutSec: number;
  warnings: string[];
}> {
  if (!input.clips || input.clips.length === 0) {
    throw new Error('Provide at least one clip in "clips" to edit.');
  }
  const ffmpeg = await requireFfmpeg();
  const ffprobe = await requireFfprobe();

  const { width, height } = resolveDimensions(input);
  const fps = Math.max(15, Math.min(120, Math.round(input.fps ?? 30)));
  const fitMode = input.fitMode ?? 'crop_center';
  const padColor = sanitizeHexColor(input.padColor, '#09090b');
  const hwEncoder = input.hwAccel === false ? 'libx264' : await detectHardwareEncoder();

  const outDir = getStudioSubdir('edits');
  const fileName = safeFileName(input.outputFileName || `edit-${Date.now()}.mp4`, '.mp4');
  const outputPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-edit-'));
  let silenceCutSec = 0;

  logEvent('info', 'video', 'edit_start', `Editing ${input.clips.length} clip(s) -> ${width}x${height} ${path.basename(outputPath)}...`, {
    format: input.format ?? 'vertical_9x16',
    fitMode,
    colorGrade: input.colorGrade ?? 'none',
    overlays: input.overlays?.length ?? 0,
    vfxEvents: input.vfxEvents?.length ?? 0,
  });

  try {
    // 1. Expand clips with optional automatic silence removal (jump cuts!)
    const expandedClips: TimelineClip[] = [];
    for (const clip of input.clips) {
      const cExt = clip.path ? path.extname(clip.path).toLowerCase() : '';
      if (clip.path && clip.removeSilence && !IMAGE_EXTS.has(cExt) && cExt !== '.gif') {
        const rsOpts = typeof clip.removeSilence === 'object' ? clip.removeSilence : {};
        const sil = await detectSilence(clip.path, rsOpts.thresholdDb ?? -32, rsOpts.minSilenceSec ?? 0.45, rsOpts.paddingSec ?? 0.08);
        const baseStart = clip.startSec ?? 0;
        const baseEnd = clip.endSec ?? sil.totalDurationSec;
        const keep = sil.speechSegments
          .map((seg) => ({ st: Math.max(baseStart, seg.startSec), en: Math.min(baseEnd, seg.endSec) }))
          .filter((s) => s.en - s.st > 0.14);

        if (keep.length > 0 && sil.silenceRemovedSec > 0.2) {
          silenceCutSec += sil.silenceRemovedSec;
          keep.forEach((seg, idx) => {
            const isLast = idx === keep.length - 1;
            expandedClips.push({
              ...clip,
              startSec: seg.st,
              endSec: seg.en,
              removeSilence: false,
              // Preserve the original clip's transitionOut on the final speech segment!
              transitionOut: isLast ? clip.transitionOut : 'none',
            });
          });
          continue;
        }
      }
      expandedClips.push(clip);
    }

    // 2. Render each normalized clip segment IN PARALLEL (up to 4 workers -> 2.5-3.5x faster multi-clip edits!)
    const renderedClips = await runWithConcurrency(expandedClips, 4, async (clip, i) => {
      const segOut = path.join(tmpDir, `seg-${i}.mp4`);
      const speed = Math.max(0.1, Math.min(8.0, clip.speed ?? 1.0));
      const transforms: string[] = [];
      if (clip.crop) {
        transforms.push(`crop=${clip.crop.width}:${clip.crop.height}:${clip.crop.x}:${clip.crop.y}`);
      }
      if (clip.flipH) transforms.push('hflip');
      if (clip.flipV) transforms.push('vflip');
      if (clip.rotateDeg === 90) transforms.push('transpose=1');
      else if (clip.rotateDeg === 180) transforms.push('transpose=1,transpose=1');
      else if (clip.rotateDeg === 270) transforms.push('transpose=2');
      if (clip.reverse) transforms.push('reverse');
      if (Math.abs(speed - 1) > 0.01) transforms.push(`setpts=${(1 / speed).toFixed(4)}*PTS`);
      if (clip.opticalFlowFps && clip.opticalFlowFps >= 24) {
        const ofps = Math.min(120, Math.round(clip.opticalFlowFps));
        transforms.push(`minterpolate=fps=${ofps}:mi_mode=mci:mc_mode=aobmc:vsbmc=1`);
      }

      const args: string[] = ['-y'];
      let clipDur = clip.durationSec ?? 3;
      let useVideoAudio = false;

      if (!clip.path) {
        const bg = sanitizeHexColor(clip.backgroundColor, '#09090b');
        args.push(
          '-f', 'lavfi', '-i', `color=c=${bg}:s=${width}x${height}:r=${fps}:d=${clipDur}`,
          '-f', 'lavfi', '-t', String(clipDur), '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
          '-filter_complex', `[0:v]format=yuv420p,setsar=1[v];[1:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a]`,
          '-map', '[v]', '-map', '[a]'
        );
      } else {
        const src = path.resolve(clip.path);
        if (!fs.existsSync(src)) throw new Error(`Clip file not found: ${src}`);
        const ext = path.extname(src).toLowerCase();

        if (IMAGE_EXTS.has(ext)) {
          const totalFrames = Math.ceil(clipDur * fps);
          args.push('-loop', '1', '-t', String(clipDur), '-i', src);
          args.push('-f', 'lavfi', '-t', String(clipDur), '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
          const vf =
            clip.kenBurns !== false
              ? `[0:v]scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase,crop=${width * 2}:${height * 2},zoompan=z='min(zoom+0.0009,1.14)':d=${totalFrames}:s=${width}x${height}:fps=${fps},setsar=1,format=yuv420p[v]`
              : `[0:v]${buildFitFilter(fitMode, width, height, padColor, transforms.join(','))},fps=${fps},format=yuv420p[v]`;
          args.push('-filter_complex', `${vf};[1:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a]`, '-map', '[v]', '-map', '[a]');
        } else {
          const meta = await probeHasAudio(ffprobe, src);
          const trimStart = Math.max(0, clip.startSec ?? 0);
          const trimEnd = clip.endSec !== undefined ? Math.min(meta.durationSec || clip.endSec, clip.endSec) : meta.durationSec;
          const rawLen = Math.max(0.2, trimEnd > trimStart ? trimEnd - trimStart : meta.durationSec || clipDur);
          const freezeDur = clip.freezeAtSec !== undefined ? Math.max(0.2, Math.min(10, clip.freezeDurationSec ?? 1.2)) : 0;
          clipDur = rawLen / speed + freezeDur;
          useVideoAudio = meta.hasAudio && !clip.mute;

          const preFlags: string[] = [];
          if (trimStart > 0) preFlags.push('-ss', String(trimStart));
          pushMediaInput(args, src, preFlags);
          if (clip.endSec !== undefined && trimEnd > trimStart) {
            args.push('-t', String(rawLen));
          }

          if (!useVideoAudio) {
            args.push('-f', 'lavfi', '-t', String(clipDur), '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
          }

          const fitChain = buildFitFilter(fitMode, width, height, padColor, transforms.join(','));
          const freezeV = freezeDur > 0 ? `,tpad=stop_mode=clone:stop_duration=${freezeDur.toFixed(3)}` : '';
          let audioChain = '';
          if (useVideoAudio) {
            const aParts: string[] = [];
            if (clip.reverse) aParts.push('areverse');
            let sp = speed;
            while (sp > 2) {
              aParts.push('atempo=2.0');
              sp /= 2;
            }
            while (sp < 0.5) {
              aParts.push('atempo=0.5');
              sp *= 2;
            }
            if (Math.abs(sp - 1) > 0.01) aParts.push(`atempo=${sp.toFixed(4)}`);
            if (input.denoiseOriginalAudio) aParts.push('highpass=f=80', 'afftdn=nf=-24');
            if (freezeDur > 0) aParts.push(`apad=pad_dur=${freezeDur.toFixed(3)}`);
            aParts.push(`volume=${clip.volume ?? 1}`, 'aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo');
            audioChain = `[0:a]${aParts.join(',')}[a]`;
          } else {
            audioChain = '[1:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a]';
          }

          args.push(
            '-filter_complex',
            `[0:v]${fitChain}${freezeV},fps=${fps},format=yuv420p[v];${audioChain}`,
            '-map', '[v]',
            '-map', '[a]'
          );
        }
      }

      args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-c:a', 'aac', '-b:a', '192k', '-shortest', segOut);
      const r = await runCommand(ffmpeg, args, 240_000);
      if (r.code !== 0) {
        throw new Error(`Failed normalizing clip ${i + 1}: ${r.stderr.slice(-900)}`);
      }
      const probed = await probeHasAudio(ffprobe, segOut);
      return {
        path: segOut,
        durationSec: probed.durationSec || clipDur,
        transitionOut: clip.transitionOut ?? 'none',
        transitionDurationSec: Math.max(0.15, Math.min(1.5, clip.transitionDurationSec ?? 0.45)),
      };
    });

    // 3. Join clips (real FFmpeg xfade + acrossfade transitions when requested!)
    let joinedPath = path.join(tmpDir, 'joined.mp4');
    const hasTransitions =
      renderedClips.length > 1 && renderedClips.slice(0, -1).some((c) => c.transitionOut && c.transitionOut !== 'none');

    if (renderedClips.length === 1) {
      joinedPath = renderedClips[0].path;
    } else if (!hasTransitions) {
      const listPath = path.join(tmpDir, 'concat.txt');
      fs.writeFileSync(
        listPath,
        renderedClips.map((c) => `file '${c.path.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'),
        'utf8'
      );
      const r = await runCommand(ffmpeg, ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', joinedPath], 180_000);
      if (r.code !== 0) throw new Error(`Concat failed: ${r.stderr.slice(-700)}`);
    } else {
      const args: string[] = ['-y'];
      for (const c of renderedClips) args.push('-i', c.path);

      const fc: string[] = [];
      let vPrev = '[0:v]';
      let aPrev = '[0:a]';
      let accDur = renderedClips[0].durationSec;

      for (let i = 1; i < renderedClips.length; i++) {
        const trans = renderedClips[i - 1].transitionOut;
        const trDur =
          trans === 'none'
            ? 0.04
            : Math.min(
                renderedClips[i - 1].transitionDurationSec,
                renderedClips[i - 1].durationSec * 0.45,
                renderedClips[i].durationSec * 0.45
              );
        const offset = Math.max(0, accDur - trDur);
        const vOut = i === renderedClips.length - 1 ? '[vjoin]' : `[vx${i}]`;
        const aOut = i === renderedClips.length - 1 ? '[ajoin]' : `[ax${i}]`;
        const xfadeType = trans === 'none' ? 'fade' : trans;

        fc.push(`${vPrev}[${i}:v]xfade=transition=${xfadeType}:duration=${trDur.toFixed(3)}:offset=${offset.toFixed(3)}${vOut}`);
        fc.push(`${aPrev}[${i}:a]acrossfade=d=${trDur.toFixed(3)}:c1=tri:c2=tri${aOut}`);

        vPrev = vOut;
        aPrev = aOut;
        accDur = accDur + renderedClips[i].durationSec - trDur;
      }

      args.push(
        '-filter_complex', fc.join(';'),
        '-map', '[vjoin]', '-map', '[ajoin]',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18',
        '-c:a', 'aac', '-b:a', '192k',
        joinedPath
      );
      const r = await runCommand(ffmpeg, args, 240_000);
      if (r.code !== 0) throw new Error(`Transition join failed: ${r.stderr.slice(-900)}`);
    }

    const joinedMeta = await probeHasAudio(ffprobe, joinedPath);
    const totalDur = Math.max(0.2, joinedMeta.durationSec);
    const editWarnings: string[] = [];

    if (input.voiceoverPath && fs.existsSync(path.resolve(input.voiceoverPath))) {
      const voMeta = await probeHasAudio(ffprobe, path.resolve(input.voiceoverPath));
      if (voMeta.durationSec > totalDur + 0.5) {
        editWarnings.push(
          `Voiceover (${voMeta.durationSec.toFixed(1)}s) is longer than the video timeline (${totalDur.toFixed(1)}s) and will be trimmed to fit. Add/extend clips to preserve the full narration.`
        );
      }
    }

    // 4. Build final mixed audio track (original + voiceover + ducked music + SFX cues + LUFS normalize)
    let finalAudioPath: string | undefined;
    const needsCustomAudio = Boolean(
      input.voiceoverPath ||
        input.musicPath ||
        (input.sfxEvents && input.sfxEvents.length > 0) ||
        input.normalizeAudio
    );

    if (needsCustomAudio) {
      const tracks: MixAudioTrack[] = [];
      if (joinedMeta.hasAudio) {
        tracks.push({ path: joinedPath, role: input.voiceoverPath ? 'bed' : 'voice', volume: 1.0 });
      }
      if (input.voiceoverPath) {
        tracks.push({ path: input.voiceoverPath, role: 'voice', volume: input.voiceoverVolume ?? 1.15 });
      }
      if (input.musicPath) {
        tracks.push({
          path: input.musicPath,
          role: 'music',
          volume: input.musicVolume ?? 0.28,
          loop: input.musicLoop ?? true,
          fadeInSec: 0.6,
          fadeOutSec: 1.4,
        });
      }
      for (const sfx of input.sfxEvents ?? []) {
        tracks.push({ path: sfx.path, role: 'sfx', startSec: sfx.atSec, volume: sfx.volume ?? 0.85 });
      }
      const mixed = await mixAudioTracks({
        tracks,
        durationSec: totalDur,
        duckMusicUnderVoice: input.duckMusic ?? true,
        normalizeLufs: input.normalizeAudio ?? true,
        outputPath: path.join(tmpDir, 'master.m4a'),
      });
      finalAudioPath = mixed.audioPath;
    }

    // 5. Generate animated ASS captions if requested
    let captionsAssPath: string | null = null;
    if (input.captions) {
      captionsAssPath = buildAssCaptions(
        { ...input.captions, totalDurationSec: input.captions.totalDurationSec ?? totalDur },
        width,
        height,
        path.join(tmpDir, 'captions.ass')
      );
    }

    // 6. Final compositing pass: color grade + timed VFX + overlays/PiP + progress bar + waveform + ASS captions
    const finalArgs: string[] = ['-y', '-i', joinedPath];
    let audioInputIdx = 0;
    if (finalAudioPath) {
      finalArgs.push('-i', finalAudioPath);
      audioInputIdx = 1;
    }

    const overlayInputs: Array<{ idx: number; ov: TimelineOverlay; isImage: boolean }> = [];
    let nextInputIdx = finalAudioPath ? 2 : 1;
    for (const ov of input.overlays ?? []) {
      const p = path.resolve(ov.path);
      if (!fs.existsSync(p)) throw new Error(`Overlay not found: ${p}`);
      const ovExt = path.extname(p).toLowerCase();
      const isImage = IMAGE_EXTS.has(ovExt);
      const isGif = ovExt === '.gif';
      const preFlags: string[] = [];
      // Static PNG/JPG/WebP overlays MUST be looped or they disappear after 1 frame;
      // animated GIFs need -ignore_loop 0 (bounded by -t totalDur) so they keep animating cleanly.
      if (isImage) {
        preFlags.push('-loop', '1', '-t', String(totalDur));
      } else if (isGif && ov.loop !== false) {
        preFlags.push('-ignore_loop', '0', '-t', String(totalDur));
      } else if (ov.loop) {
        preFlags.push('-stream_loop', '-1');
      }
      pushMediaInput(finalArgs, p, preFlags);
      overlayInputs.push({ idx: nextInputIdx++, ov, isImage });
    }

    // Expand optional autoBeatSync into real timed VFX punches synced to detected beats/drops!
    const combinedVfxEvents: TimedVfxEvent[] = [...(input.vfxEvents ?? [])];
    if (input.autoBeatSync) {
      const beatSource = input.autoBeatSync.audioPath || input.musicPath;
      if (beatSource && fs.existsSync(path.resolve(beatSource))) {
        const analysis = await analyzeAudioBeats(beatSource, { fps, maxDurationSec: totalDur + 1 });
        const rawTimes = input.autoBeatSync.strongDropsOnly && analysis.strongDropsSec.length > 0
          ? analysis.strongDropsSec
          : analysis.beatTimesSec;
        const hits = rawTimes.filter((t) => t < totalDur - 0.1).slice(0, input.autoBeatSync.maxHits ?? 18);
        const pulse = Math.max(0.08, Math.min(0.45, input.autoBeatSync.pulseDurationSec ?? 0.16));
        for (const ht of hits) {
          combinedVfxEvents.push({
            type: input.autoBeatSync.effect,
            startSec: ht,
            endSec: Math.min(totalDur, ht + pulse),
            intensity: input.autoBeatSync.intensity ?? 0.9,
          });
        }
      }
    }

    const fcParts: string[] = [];
    const baseFilters = [...buildColorGradeFilter(input), ...buildTimedVfxFilters(combinedVfxEvents, width, height, fps)];
    let vLabel = 'vbase';
    if (baseFilters.length > 0) {
      fcParts.push(`[0:v]${baseFilters.join(',')}[${vLabel}]`);
    } else {
      fcParts.push(`[0:v]null[${vLabel}]`);
    }

    // Privacy blur regions (redacts passwords, emails, API keys, faces)
    for (let i = 0; i < (input.privacyBlurs ?? []).length; i++) {
      const b = input.privacyBlurs![i];
      const bx = Math.max(0, Math.min(width - 16, Math.round(b.x)));
      const by = Math.max(0, Math.min(height - 16, Math.round(b.y)));
      const bw = Math.max(16, Math.min(width - bx, Math.round(b.width)));
      const bh = Math.max(16, Math.min(height - by, Math.round(b.height)));
      const sigma = Math.max(4, Math.min(40, Math.min(bw, bh), Math.round(b.sigma ?? 20)));
      const en =
        b.startSec !== undefined || b.endSec !== undefined
          ? `:enable='between(t,${(b.startSec ?? 0).toFixed(3)},${(b.endSec ?? totalDur).toFixed(3)})'`
          : '';
      const mainCopy = `bm${i}`;
      const blurSrc = `bs${i}`;
      const blurDone = `bd${i}`;
      const nextLbl = `vbl${i}`;
      fcParts.push(`[${vLabel}]split=2[${mainCopy}][${blurSrc}]`);
      fcParts.push(`[${blurSrc}]crop=${bw}:${bh}:${bx}:${by},gblur=sigma=${sigma}[${blurDone}]`);
      fcParts.push(`[${mainCopy}][${blurDone}]overlay=${bx}:${by}${en}[${nextLbl}]`);
      vLabel = nextLbl;
    }

    // Spotlight regions (dims around target box with optional crisp border)
    for (let i = 0; i < (input.spotlights ?? []).length; i++) {
      const sp = input.spotlights![i];
      const sx = Math.max(0, Math.min(width - 16, Math.round(sp.x)));
      const sy = Math.max(0, Math.min(height - 16, Math.round(sp.y)));
      const sw = Math.max(16, Math.min(width - sx, Math.round(sp.width)));
      const sh = Math.max(16, Math.min(height - sy, Math.round(sp.height)));
      const dim = Math.max(0.1, Math.min(0.9, sp.dim ?? 0.6));
      const border = sanitizeHexColor(sp.borderColor, '#FFE500').replace('#', '0x');
      const en =
        sp.startSec !== undefined || sp.endSec !== undefined
          ? `:enable='between(t,${(sp.startSec ?? 0).toFixed(3)},${(sp.endSec ?? totalDur).toFixed(3)})'`
          : '';
      const nextLbl = `vsp${i}`;
      const boxes: string[] = [];
      if (sy > 0) boxes.push(`drawbox=x=0:y=0:w=${width}:h=${sy}:color=black@${dim}:t=fill${en}`);
      if (sy + sh < height) boxes.push(`drawbox=x=0:y=${sy + sh}:w=${width}:h=${height - sy - sh}:color=black@${dim}:t=fill${en}`);
      if (sx > 0) boxes.push(`drawbox=x=0:y=${sy}:w=${sx}:h=${sh}:color=black@${dim}:t=fill${en}`);
      if (sx + sw < width) boxes.push(`drawbox=x=${sx + sw}:y=${sy}:w=${width - sx - sw}:h=${sh}:color=black@${dim}:t=fill${en}`);
      boxes.push(`drawbox=x=${sx}:y=${sy}:w=${sw}:h=${sh}:color=${border}@0.95:t=5${en}`);
      fcParts.push(`[${vLabel}]${boxes.join(',')}[${nextLbl}]`);
      vLabel = nextLbl;
    }

    // Composite each overlay (supports alpha WebM/MOV, looped static images, chromaKey green screen, opacity, timed window!)
    for (let i = 0; i < overlayInputs.length; i++) {
      const { idx, ov, isImage } = overlayInputs[i];
      const ovChain: string[] = ['format=rgba'];
      if (ov.width || ov.height) {
        ovChain.push(`scale=${ov.width ?? -1}:${ov.height ?? -1}`);
      }
      if (ov.chromaKey) {
        const ckColor = sanitizeHexColor(ov.chromaKey.color, '#00ff00').replace('#', '0x');
        ovChain.push(`chromakey=${ckColor}:${ov.chromaKey.similarity ?? 0.28}:${ov.chromaKey.blend ?? 0.1}`);
      }
      if (ov.opacity !== undefined && ov.opacity < 1) {
        ovChain.push(`colorchannelmixer=aa=${Math.max(0, Math.min(1, ov.opacity))}`);
      }
      const hasRotKf = Boolean(ov.keyframes?.some((k) => typeof k.rotationDeg === 'number'));
      if (hasRotKf || (ov.rotationDeg && Math.abs(ov.rotationDeg) > 0.01)) {
        const rotExpr = hasRotKf
          ? `(${buildKeyframeExpr(ov.keyframes, 'rotationDeg', '0')})*PI/180`
          : `${((ov.rotationDeg ?? 0) * Math.PI / 180).toFixed(4)}`;
        ovChain.push(`rotate='${rotExpr}':ow=rotw(iw):oh=roth(ih):c=none`);
      }
      if (!isImage && ov.startSec && ov.startSec > 0) {
        ovChain.push(`setpts=PTS+${ov.startSec}/TB`);
      }
      const ovPrep = `ovp${i}`;
      fcParts.push(`[${idx}:v]${ovChain.join(',')}[${ovPrep}]`);

      const nextLabel = `vc${i}`;
      const enableClause =
        ov.startSec !== undefined || ov.endSec !== undefined
          ? `:enable='between(t,${(ov.startSec ?? 0).toFixed(3)},${(ov.endSec ?? totalDur).toFixed(3)})'`
          : '';
      const baseX = buildKeyframeExpr(ov.keyframes, 'x', String(ov.x ?? '(W-w)/2'));
      const baseY = buildKeyframeExpr(ov.keyframes, 'y', String(ov.y ?? '(H-h)/2'));
      const st = ov.startSec ?? 0;
      const x =
        ov.motion === 'slide_in_left'
          ? `if(lt(t-${st},0.45),-w+((${baseX})+w)*((t-${st})/0.45),${baseX})`
          : ov.motion === 'slide_in_right'
          ? `if(lt(t-${st},0.45),W-(W-(${baseX}))*((t-${st})/0.45),${baseX})`
          : ov.motion === 'shake_funny'
          ? `(${baseX})+18*sin(t*68)`
          : baseX;
      const y =
        ov.motion === 'slide_in_bottom'
          ? `if(lt(t-${st},0.45),H-(H-(${baseY}))*((t-${st})/0.45),${baseY})`
          : ov.motion === 'float_bob'
          ? `(${baseY})+12*sin(t*3.2)`
          : ov.motion === 'pop_in'
          ? `if(lt(t-${st},0.22),(${baseY})+90*(1-(t-${st})/0.22),${baseY})`
          : ov.motion === 'bounce'
          ? `(${baseY})-abs(38*sin(t*7.5))`
          : ov.motion === 'shake_funny'
          ? `(${baseY})+14*cos(t*83)`
          : baseY;

      if (ov.blendMode && ov.blendMode !== 'normal') {
        const bm = ov.blendMode === 'add' ? 'addition' : ov.blendMode;
        const ovScaled = `ovs${i}`;
        const baseRgb = `vb${i}`;
        // Use planar RGB (gbrap) instead of rgba so FFmpeg never auto-converts to YUV (which shifts screen/add blends purple!)
        // and leave the base alpha plane untouched (c3_expr=A) so transparent overlay pixels don't corrupt alpha.
        fcParts.push(`[${vLabel}]format=gbrap[${baseRgb}]`);
        fcParts.push(`[${ovPrep}]scale=${width}:${height},format=gbrap[${ovScaled}]`);
        fcParts.push(
          `[${baseRgb}][${ovScaled}]blend=c0_mode=${bm}:c1_mode=${bm}:c2_mode=${bm}:c3_expr=A:all_opacity=${ov.opacity ?? 1}:shortest=0${enableClause}[${nextLabel}]`
        );
      } else {
        fcParts.push(`[${vLabel}][${ovPrep}]overlay=x='${x}':y='${y}':eof_action=pass${enableClause}[${nextLabel}]`);
      }
      vLabel = nextLabel;
    }

    // Reactive audio waveform visualizer
    if (input.waveform?.enabled) {
      const wH = Math.max(40, Math.min(400, input.waveform.heightPx ?? 140));
      const wColor = sanitizeHexColor(input.waveform.color, '#FFFFFF').replace('#', '0x');
      const wMode = input.waveform.mode ?? 'cline';
      const wY =
        input.waveform.position === 'top'
          ? '60'
          : input.waveform.position === 'center'
          ? '(H-h)/2'
          : `H-${wH + Math.round(height * 0.14)}`;
      fcParts.push(`[${audioInputIdx}:a]showwaves=s=${Math.round(width * 0.8)}x${wH}:mode=${wMode}:colors=${wColor}:rate=${fps},format=rgba[wf]`);
      fcParts.push(`[${vLabel}][wf]overlay=(W-w)/2:${wY}:shortest=1[vwf]`);
      vLabel = 'vwf';
    }

    // Animated retention progress bar
    if (input.progressBar?.enabled) {
      const barH = Math.max(4, Math.min(24, input.progressBar.heightPx ?? 10));
      const barColor = sanitizeHexColor(input.progressBar.color, '#FFFFFF').replace('#', '0x');
      const barY = input.progressBar.position === 'bottom' ? height - barH : 0;
      fcParts.push(`color=c=${barColor}:s=${width}x${barH}:d=${totalDur}:r=${fps}[pbar]`);
      fcParts.push(`[${vLabel}][pbar]overlay=x='-W+(W*t/${totalDur.toFixed(3)})':y=${barY}:shortest=1[vpbar]`);
      vLabel = 'vpbar';
    }

    // Cinema 2.39:1 anamorphic letterbox bars
    if (input.anamorphicBars) {
      const targetContentH = Math.round(width / 2.39);
      const barH = Math.max(0, Math.floor((height - targetContentH) / 2));
      if (barH > 12) {
        fcParts.push(
          `[${vLabel}]drawbox=x=0:y=0:w=${width}:h=${barH}:color=black:t=fill,drawbox=x=0:y=${height - barH}:w=${width}:h=${barH}:color=black:t=fill[vbars]`
        );
        vLabel = 'vbars';
      }
    }

    // Burn in animated ASS captions
    if (captionsAssPath) {
      fcParts.push(`[${vLabel}]ass='${escapeFilterPath(captionsAssPath)}'[vcap]`);
      vLabel = 'vcap';
    }

    fcParts.push(`[${vLabel}]format=yuv420p[vfinal]`);

    let finalAudioMap = `${audioInputIdx}:a:0`;
    if (input.customAudioFilter?.trim()) {
      const caf = input.customAudioFilter.trim();
      if (/[;|\r\n`]/.test(caf)) throw new Error('customAudioFilter must be a linear audio filter chain without ";", "|", newlines, or backticks.');
      fcParts.push(`[${audioInputIdx}:a:0]${caf}[afinal]`);
      finalAudioMap = '[afinal]';
    }

    const baseRenderArgs = [
      ...finalArgs,
      '-filter_complex', fcParts.join(';'),
      '-map', '[vfinal]',
      '-map', finalAudioMap,
    ];
    const tailArgs = [
      '-c:a', 'aac', '-b:a', '192k',
      '-shortest',
      '-movflags', '+faststart',
      outputPath,
    ];

    let finalRes = await runCommand(
      ffmpeg,
      [...baseRenderArgs, ...buildH264EncodeArgs(hwEncoder, input.quality), ...tailArgs],
      360_000
    );
    // Automatic zero-failure fallback to CPU libx264 if a GPU driver rejects unusual dimensions/settings
    if (finalRes.code !== 0 && hwEncoder !== 'libx264') {
      finalRes = await runCommand(
        ffmpeg,
        [...baseRenderArgs, ...buildH264EncodeArgs('libx264', input.quality), ...tailArgs],
        360_000
      );
    }
    if (finalRes.code !== 0) {
      throw new Error(`Final edit render failed: ${finalRes.stderr.slice(-1100)}`);
    }

    const inspection = await inspectVideo(outputPath);
    logEvent(
      'success',
      'video',
      'edit_complete',
      `Finished edit ${path.basename(outputPath)} (${inspection.durationSec}s, ${inspection.width}x${inspection.height}, ${(inspection.fileSizeBytes / (1024 * 1024)).toFixed(2)} MB${silenceCutSec > 0 ? `, cut ${silenceCutSec.toFixed(1)}s silence` : ''}).`,
      { outputPath, silenceCutSec, captionsApplied: Boolean(captionsAssPath) }
    );

    return {
      outputPath,
      inspection,
      clipCount: expandedClips.length,
      captionsApplied: Boolean(captionsAssPath),
      silenceCutSec: Math.round(silenceCutSec * 100) / 100,
      warnings: editWarnings,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
