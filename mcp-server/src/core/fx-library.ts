import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDataDir } from './config.js';
import { getStudioSubdir, requireFfmpeg, runCommand, safeFileName } from './media-bin.js';
import { logEvent } from './store.js';
import { create3DModel } from './model3d.js';
import { createTransition } from './transitions.js';
import { createVfxAnimation } from './vfx.js';
import { inspectVideo, type VideoInspection } from './video.js';

export type CustomEffectKind = 'canvas_vfx' | 'glsl_shader' | 'ffmpeg_filter' | 'babylon_3d' | 'transition';

export interface EffectParamDef {
  name: string;
  type: 'string' | 'number' | 'color' | 'boolean';
  default: string | number | boolean;
  description?: string;
}

export interface CustomEffectRecord {
  id: string;
  name: string;
  kind: CustomEffectKind;
  description: string;
  tags: string[];
  params: EffectParamDef[];
  code: string; // HTML/Canvas (canvas_vfx), GLSL fragment shader (glsl_shader), or FFmpeg -vf filter chain (ffmpeg_filter)
  defaultDurationSec: number;
  defaultWidth: number;
  defaultHeight: number;
  defaultFps: number;
  previewPath?: string;
  createdAt: string;
  updatedAt: string;
}

function getEffectsDir(): string {
  const dir = path.join(getDataDir(), 'effects');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function normalizeEffectId(raw: string): string {
  const id = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  if (!id || id.length < 2 || !/^[a-z0-9][a-z0-9_-]{1,47}$/.test(id)) {
    throw new Error(`Invalid effect id "${raw}". Use 2–48 lowercase letters, numbers, dashes, or underscores.`);
  }
  return id;
}

function effectJsonPath(id: string): string {
  const safeId = normalizeEffectId(id);
  const full = path.resolve(getEffectsDir(), `${safeId}.json`);
  // Belt-and-suspenders guard against path traversal
  if (!full.startsWith(path.resolve(getEffectsDir()) + path.sep)) {
    throw new Error('Invalid effect path.');
  }
  return full;
}

function validateFfmpegFilterString(expr: string): string {
  const trimmed = expr.trim();
  if (!trimmed) throw new Error('ffmpeg_filter code cannot be empty.');
  if (/[;|\r\n`]/.test(trimmed)) {
    throw new Error('ffmpeg_filter must be a single linear filter chain (no ";", "|", newlines, or backticks).');
  }
  return trimmed;
}

function substituteParams(
  template: string,
  params: Record<string, string | number | boolean>,
  glslNumbers = false
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => {
    const val = params[key];
    if (val === undefined) return '';
    if (glslNumbers && typeof val === 'number' && Number.isFinite(val)) {
      const s = String(val);
      return /[.eE]/.test(s) ? s : `${s}.0`;
    }
    return String(val);
  });
}

function resolveParams(defs: EffectParamDef[], overrides?: Record<string, string | number | boolean>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const d of defs) {
    out[d.name] = overrides && overrides[d.name] !== undefined ? overrides[d.name] : d.default;
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (!(k in out)) out[k] = v;
    }
  }
  return out;
}

function injectParamsIntoHtml(code: string, params: Record<string, string | number | boolean>): string {
  const safeJson = JSON.stringify(params).replace(/</g, '\\u003c');
  const paramsScript = `<script>window.__PARAMS = ${safeJson};</script>`;
  // Also allow simple {{param}} placeholders inside code
  const replaced = substituteParams(code, params);
  if (/<\/head>/i.test(replaced)) {
    return replaced.replace(/<\/head>/i, `${paramsScript}</head>`);
  }
  if (/<body/i.test(replaced)) {
    return replaced.replace(/<body/i, `${paramsScript}<body`);
  }
  return `${paramsScript}${replaced}`;
}

export interface CraftEffectInput {
  id: string;
  name: string;
  kind: CustomEffectKind;
  description: string;
  tags?: string[];
  params?: EffectParamDef[];
  code: string;
  defaultDurationSec?: number;
  defaultWidth?: number;
  defaultHeight?: number;
  defaultFps?: number;
  validateRender?: boolean; // default true — test-renders a real preview to catch errors immediately!
}

export async function craftEffect(input: CraftEffectInput): Promise<{
  effect: CustomEffectRecord;
  validated: boolean;
  previewPath?: string;
}> {
  const id = normalizeEffectId(input.id);
  const code = input.kind === 'ffmpeg_filter' ? validateFfmpegFilterString(input.code) : input.code.trim();
  if (!code) throw new Error('Effect code cannot be empty.');

  const params = input.params ?? [];
  const defaultDurationSec = Math.max(0.2, Math.min(120, input.defaultDurationSec ?? 2.0));
  const defaultWidth = Math.max(128, Math.min(3840, Math.round(input.defaultWidth ?? 1080)));
  const defaultHeight = Math.max(128, Math.min(3840, Math.round(input.defaultHeight ?? 1920)));
  const defaultFps = Math.max(12, Math.min(60, Math.round(input.defaultFps ?? 30)));

  const resolvedDefaults = resolveParams(params);
  let previewPath: string | undefined;
  let validated = false;

  if (input.validateRender !== false) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-craft-'));
    try {
      if (input.kind === 'ffmpeg_filter') {
        const ffmpeg = await requireFfmpeg();
        const expanded = validateFfmpegFilterString(substituteParams(code, resolvedDefaults));
        const destPreview = path.join(getStudioSubdir('frames'), `effect-${id}-preview.png`);
        const r = await runCommand(
          ffmpeg,
          [
            '-y',
            '-f', 'lavfi', '-i', 'testsrc=size=480x270:rate=1:duration=1',
            '-vf', expanded,
            '-frames:v', '1',
            destPreview,
          ],
          20_000
        );
        if (r.code !== 0) {
          throw new Error(`FFmpeg filter validation failed: ${r.stderr.slice(-600)}`);
        }
        previewPath = destPreview;
        validated = true;
      } else if (input.kind === 'babylon_3d') {
        const rendered = await create3DModel({
          engine: 'babylon',
          customJs: substituteParams(code, resolvedDefaults),
          params: resolvedDefaults,
          width: 360,
          height: 360,
          outputFormat: 'png_alpha',
          createPreviewSheet: true,
          outputPath: path.join(tmp, `${id}.png`),
        });
        previewPath = rendered.previewSheetPath;
        validated = true;
      } else if (input.kind === 'transition') {
        const aspect = defaultHeight > defaultWidth ? { w: 270, h: 480 } : { w: 480, h: 270 };
        const valParams: Record<string, string | number | boolean> = {
          width: aspect.w,
          height: aspect.h,
          durationSec: 0.6,
          fps: 15,
          ...resolvedDefaults,
        };
        const isGlsl = /\bvoid\s+main\s*\(/.test(code) && !/<(html|canvas|script|div)/i.test(code);
        const trMode = valParams.mode === 'luma_matte' ? 'luma_matte' : 'stinger';
        const rendered = await createTransition({
          mode: trMode,
          preset: isGlsl ? 'custom_shader' : 'custom_html',
          width: aspect.w,
          height: aspect.h,
          fps: 15,
          durationSec: 0.6,
          accentColor: typeof valParams.color === 'string' ? valParams.color : '#00F5FF',
          fragmentShader: isGlsl ? substituteParams(code, valParams, true) : undefined,
          customHtml: !isGlsl ? injectParamsIntoHtml(code, valParams) : undefined,
          includeSfx: false,
          createPreviewSheet: true,
          outputPath: path.join(tmp, `${id}.${trMode === 'luma_matte' ? 'mp4' : 'webm'}`),
        });
        previewPath = rendered.previewSheetPath;
        validated = true;
      } else {
        const aspect = defaultHeight > defaultWidth ? { w: 270, h: 480 } : { w: 480, h: 270 };
        const valParams: Record<string, string | number | boolean> = {
          width: aspect.w,
          height: aspect.h,
          durationSec: 0.5,
          fps: 10,
          ...resolvedDefaults,
        };
        const rendered = await createVfxAnimation({
          preset: input.kind === 'glsl_shader' ? 'custom_shader' : 'custom_html',
          width: aspect.w,
          height: aspect.h,
          fps: 10,
          durationSec: 0.5,
          outputFormat: 'webm_alpha',
          accentColor: typeof valParams.color === 'string' ? valParams.color : '#00F5FF',
          fragmentShader: input.kind === 'glsl_shader' ? substituteParams(code, valParams, true) : undefined,
          customHtml: input.kind === 'canvas_vfx' ? injectParamsIntoHtml(code, valParams) : undefined,
          createPreviewSheet: true,
          outputPath: path.join(tmp, `${id}.webm`),
        });
        previewPath = rendered.previewSheetPath;
        validated = true;
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  const now = new Date().toISOString();
  const jsonPath = effectJsonPath(id);
  const existing = fs.existsSync(jsonPath)
    ? (JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as CustomEffectRecord)
    : undefined;

  const record: CustomEffectRecord = {
    id,
    name: input.name.trim() || id,
    kind: input.kind,
    description: input.description.trim(),
    tags: input.tags ?? [],
    params,
    code,
    defaultDurationSec,
    defaultWidth,
    defaultHeight,
    defaultFps,
    previewPath: previewPath ?? existing?.previewPath,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  fs.writeFileSync(jsonPath, JSON.stringify(record, null, 2), 'utf8');
  logEvent('success', 'vfx', 'effect_crafted', `Crafted & saved custom ${input.kind} effect "${record.name}" (${id})${validated ? ' [validated]' : ''}.`, {
    id,
    kind: input.kind,
    previewPath,
  });
  return { effect: record, validated, previewPath };
}

export function listCustomEffects(kind?: CustomEffectKind): CustomEffectRecord[] {
  const dir = getEffectsDir();
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  const items: CustomEffectRecord[] = [];
  for (const f of files) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as CustomEffectRecord;
      if (kind && rec.kind !== kind) continue;
      items.push(rec);
    } catch {
      // skip malformed entry
    }
  }
  return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getCustomEffect(id: string): CustomEffectRecord {
  const jsonPath = effectJsonPath(id);
  if (!fs.existsSync(jsonPath)) {
    throw new Error(`Custom effect "${id}" not found. Call list_custom_effects to see saved effects.`);
  }
  return JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as CustomEffectRecord;
}

export function deleteCustomEffect(id: string): { deleted: boolean; id: string } {
  const safeId = normalizeEffectId(id);
  const jsonPath = effectJsonPath(safeId);
  if (!fs.existsSync(jsonPath)) return { deleted: false, id: safeId };
  const rec = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as CustomEffectRecord;
  fs.unlinkSync(jsonPath);
  if (rec.previewPath && fs.existsSync(rec.previewPath)) {
    try {
      fs.unlinkSync(rec.previewPath);
    } catch {
      // ignore
    }
  }
  logEvent('info', 'vfx', 'effect_deleted', `Deleted custom effect "${safeId}".`, { id: safeId });
  return { deleted: true, id: safeId };
}

export async function renderCustomEffect(input: {
  id: string;
  params?: Record<string, string | number | boolean>;
  durationSec?: number;
  width?: number;
  height?: number;
  fps?: number;
  outputFormat?: 'webm_alpha' | 'mov_alpha' | 'prores_alpha' | 'mp4';
  backgroundColor?: string;
  audioPath?: string;
  motionBlurSamples?: number;
  createPreviewSheet?: boolean;
  inputVideoPath?: string; // Required when applying an ffmpeg_filter effect
  outputFileName?: string;
  outputPath?: string;
}): Promise<{
  effectId: string;
  kind: CustomEffectKind;
  outputPath: string;
  previewSheetPath?: string;
  inspection?: VideoInspection;
  paramsUsed: Record<string, string | number | boolean>;
}> {
  const rec = getCustomEffect(input.id);
  const renderW = input.width ?? rec.defaultWidth;
  const renderH = input.height ?? rec.defaultHeight;
  const renderDur = input.durationSec ?? rec.defaultDurationSec;
  const renderFps = input.fps ?? rec.defaultFps;
  const paramsUsed: Record<string, string | number | boolean> = {
    width: renderW,
    height: renderH,
    durationSec: renderDur,
    fps: renderFps,
    ...resolveParams(rec.params, input.params),
  };

  if (rec.kind === 'ffmpeg_filter') {
    if (!input.inputVideoPath) {
      throw new Error(`Effect "${rec.id}" is an ffmpeg_filter and requires inputVideoPath.`);
    }
    const src = path.resolve(input.inputVideoPath);
    if (!fs.existsSync(src)) throw new Error(`Input video not found: ${src}`);
    const ffmpeg = await requireFfmpeg();
    const expanded = validateFfmpegFilterString(substituteParams(rec.code, paramsUsed));
    const outDir = getStudioSubdir('edits');
    const fileName = safeFileName(input.outputFileName || `${rec.id}-${Date.now()}.mp4`, '.mp4');
    const outputPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const srcExt = path.extname(src).toLowerCase();
    const webmDec = srcExt === '.webm' ? ['-c:v', 'libvpx-vp9'] : [];
    const audioArgs =
      srcExt === '.mp4' || srcExt === '.mov' || srcExt === '.m4v'
        ? ['-c:a', 'copy']
        : ['-c:a', 'aac', '-b:a', '192k'];

    const r = await runCommand(
      ffmpeg,
      [
        '-y',
        ...webmDec,
        '-i', src,
        '-vf', `${expanded},format=yuv420p`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
        ...audioArgs,
        '-movflags', '+faststart',
        outputPath,
      ],
      240_000
    );
    if (r.code !== 0) {
      throw new Error(`Custom ffmpeg_filter "${rec.id}" failed: ${r.stderr.slice(-800)}`);
    }
    const inspection = await inspectVideo(outputPath);
    logEvent('success', 'vfx', 'effect_applied', `Applied custom filter "${rec.name}" -> ${path.basename(outputPath)}`, {
      id: rec.id,
      outputPath,
    });
    return { effectId: rec.id, kind: rec.kind, outputPath, inspection, paramsUsed };
  }

  if (rec.kind === 'transition') {
    const isGlsl = /\bvoid\s+main\s*\(/.test(rec.code) && !/<(html|canvas|script|div)/i.test(rec.code);
    const trMode = paramsUsed.mode === 'luma_matte' ? 'luma_matte' : 'stinger';
    const rendered = await createTransition({
      mode: trMode,
      preset: isGlsl ? 'custom_shader' : 'custom_html',
      durationSec: renderDur,
      width: renderW,
      height: renderH,
      fps: renderFps,
      outputFormat: input.outputFormat ?? (trMode === 'luma_matte' ? 'mp4' : 'webm_alpha'),
      accentColor: typeof paramsUsed.color === 'string' ? paramsUsed.color : '#00F5FF',
      fragmentShader: isGlsl ? substituteParams(rec.code, paramsUsed, true) : undefined,
      customHtml: !isGlsl ? injectParamsIntoHtml(rec.code, paramsUsed) : undefined,
      includeSfx: paramsUsed.includeSfx !== false,
      createPreviewSheet: input.createPreviewSheet ?? true,
      outputFileName: input.outputFileName || `${rec.id}-${Date.now()}`,
      outputPath: input.outputPath,
    });
    return {
      effectId: rec.id,
      kind: rec.kind,
      outputPath: rendered.outputPath,
      previewSheetPath: rendered.previewSheetPath,
      paramsUsed,
    };
  }

  if (rec.kind === 'babylon_3d') {
    const rendered = await create3DModel({
      engine: 'babylon',
      customJs: substituteParams(rec.code, paramsUsed),
      params: paramsUsed,
      durationSec: renderDur,
      width: renderW,
      height: renderH,
      fps: renderFps,
      outputFormat: input.outputFormat === 'prores_alpha' ? 'mov_alpha' : (input.outputFormat ?? 'webm_alpha'),
      backgroundColor: input.backgroundColor,
      accentColor: typeof paramsUsed.color === 'string' ? paramsUsed.color : '#00F5FF',
      createPreviewSheet: input.createPreviewSheet ?? true,
      outputFileName: input.outputFileName || `${rec.id}-${Date.now()}`,
      outputPath: input.outputPath,
    });
    return {
      effectId: rec.id,
      kind: rec.kind,
      outputPath: rendered.outputPath,
      previewSheetPath: rendered.previewSheetPath,
      paramsUsed,
    };
  }

  const rendered = await createVfxAnimation({
    preset: rec.kind === 'glsl_shader' ? 'custom_shader' : 'custom_html',
    durationSec: input.durationSec ?? rec.defaultDurationSec,
    width: input.width ?? rec.defaultWidth,
    height: input.height ?? rec.defaultHeight,
    fps: input.fps ?? rec.defaultFps,
    outputFormat: input.outputFormat ?? 'webm_alpha',
    backgroundColor: input.backgroundColor,
    accentColor: typeof paramsUsed.color === 'string' ? paramsUsed.color : '#00F5FF',
    audioPath: input.audioPath,
    motionBlurSamples: input.motionBlurSamples,
    createPreviewSheet: input.createPreviewSheet ?? true,
    fragmentShader: rec.kind === 'glsl_shader' ? substituteParams(rec.code, paramsUsed, true) : undefined,
    customHtml: rec.kind === 'canvas_vfx' ? injectParamsIntoHtml(rec.code, paramsUsed) : undefined,
    outputFileName: input.outputFileName || `${rec.id}-${Date.now()}`,
    outputPath: input.outputPath,
  });

  return {
    effectId: rec.id,
    kind: rec.kind,
    outputPath: rendered.outputPath,
    previewSheetPath: rendered.previewSheetPath,
    paramsUsed,
  };
}
