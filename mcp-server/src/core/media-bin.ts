import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getSettings } from './store.js';

const require = createRequire(import.meta.url);

export function resolveBundledBinary(pkg: 'ffmpeg-static' | 'ffprobe-static'): string | undefined {
  try {
    if (pkg === 'ffmpeg-static') {
      const mod = require('ffmpeg-static') as string | null;
      if (mod && fs.existsSync(mod)) return mod;
    } else {
      const mod = require('ffprobe-static') as { path?: string } | null;
      if (mod?.path && fs.existsSync(mod.path)) return mod.path;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

export function runCommand(
  bin: string,
  args: string[],
  timeoutMs = 240_000,
  stdinData?: string
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s: ${path.basename(bin)}`));
    }, timeoutMs);

    if (stdinData !== undefined && proc.stdin) {
      proc.stdin.write(stdinData);
      proc.stdin.end();
    }

    proc.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? -1 });
    });
  });
}

export async function resolveExecutable(
  name: 'ffmpeg' | 'ffprobe'
): Promise<{ path: string; source: 'system' | 'bundled' } | null> {
  try {
    const res = await runCommand(name, ['-version'], 5000);
    if (res.code === 0) return { path: name, source: 'system' };
  } catch {
    // fall through
  }
  const bundled = resolveBundledBinary(name === 'ffmpeg' ? 'ffmpeg-static' : 'ffprobe-static');
  if (bundled) return { path: bundled, source: 'bundled' };
  return null;
}

export async function requireFfmpeg(): Promise<string> {
  const found = await resolveExecutable('ffmpeg');
  if (!found) {
    throw new Error('FFmpeg is not available. Reinstall mcp-server dependencies or install FFmpeg.');
  }
  return found.path;
}

export async function requireFfprobe(): Promise<string> {
  const found = await resolveExecutable('ffprobe');
  if (!found) {
    throw new Error('FFprobe is not available. Reinstall mcp-server dependencies or install FFmpeg.');
  }
  return found.path;
}

export async function resolvePython(): Promise<string | null> {
  const candidates = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    try {
      const r = await runCommand(cmd, ['--version'], 4000);
      if (r.code === 0) return cmd;
    } catch {
      // try next
    }
  }
  return null;
}

export function getStudioSubdir(
  subdir: 'audio' | 'vfx' | 'transitions' | 'recordings' | 'edits' | 'thumbnails' | 'frames' | 'models' | 'reactions' | 'broll' | 'sfx_library'
): string {
  const base = getSettings().outputDirectory;
  const dir = path.join(base, subdir);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function safeFileName(raw: string, ext: string): string {
  const cleaned = raw.replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').trim() || `asset-${Date.now()}`;
  return cleaned.toLowerCase().endsWith(ext.toLowerCase()) ? cleaned : `${cleaned}${ext}`;
}

export function findSystemFont(bold = true): string | undefined {
  const candidates =
    process.platform === 'win32'
      ? bold
        ? [
            'C:\\Windows\\Fonts\\impact.ttf',
            'C:\\Windows\\Fonts\\segoeuib.ttf',
            'C:\\Windows\\Fonts\\arialbd.ttf',
            'C:\\Windows\\Fonts\\segoeui.ttf',
            'C:\\Windows\\Fonts\\arial.ttf',
          ]
        : [
            'C:\\Windows\\Fonts\\segoeui.ttf',
            'C:\\Windows\\Fonts\\arial.ttf',
            'C:\\Windows\\Fonts\\calibri.ttf',
          ]
      : process.platform === 'darwin'
      ? bold
        ? [
            '/System/Library/Fonts/Supplemental/Impact.ttf',
            '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
            '/System/Library/Fonts/Helvetica.ttc',
          ]
        : [
            '/System/Library/Fonts/Supplemental/Arial.ttf',
            '/System/Library/Fonts/Helvetica.ttc',
          ]
      : [
          '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
          '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
        ];
  return candidates.find((p) => fs.existsSync(p));
}

export function escapeFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

export function sanitizeHexColor(input: string | undefined, fallback: string): string {
  if (!input) return fallback;
  const cleaned = input.trim();
  if (/^#?[0-9a-fA-F]{6}$/.test(cleaned)) {
    return cleaned.startsWith('#') ? cleaned : `#${cleaned}`;
  }
  return fallback;
}

export type HwVideoEncoder = 'h264_nvenc' | 'h264_qsv' | 'h264_amf' | 'h264_videotoolbox' | 'libx264';

let cachedHwEncoder: HwVideoEncoder | null = null;

/**
 * Probes real GPU H.264 hardware encoders once per process (NVENC -> QSV -> AMF -> VideoToolbox)
 * and falls back cleanly to libx264 CPU if no hardware encoder passes a real test render.
 */
export async function detectHardwareEncoder(force = false): Promise<HwVideoEncoder> {
  if (cachedHwEncoder && !force) return cachedHwEncoder;
  if (process.env.YOUANDTIK_DISABLE_HWACCEL === '1') {
    cachedHwEncoder = 'libx264';
    return cachedHwEncoder;
  }
  const ffmpeg = await requireFfmpeg();
  const candidates: HwVideoEncoder[] =
    process.platform === 'darwin'
      ? ['h264_videotoolbox']
      : ['h264_nvenc', 'h264_qsv', 'h264_amf'];

  for (const enc of candidates) {
    try {
      const r = await runCommand(
        ffmpeg,
        ['-y', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.15:r=24', '-pix_fmt', 'yuv420p', '-c:v', enc, '-f', 'null', '-'],
        6000
      );
      if (r.code === 0) {
        cachedHwEncoder = enc;
        return enc;
      }
    } catch {
      // try next
    }
  }
  cachedHwEncoder = 'libx264';
  return cachedHwEncoder;
}

export function buildRec709ColorArgs(): string[] {
  return [
    '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-color_range', 'tv',
  ];
}

export function buildH264EncodeArgs(
  encoder: HwVideoEncoder,
  quality: 'draft_fast' | 'shorts_tiktok' | 'youtube_1080p' | 'youtube_4k' | 'high_bitrate' | 'cinema_master' = 'shorts_tiktok'
): string[] {
  const crf =
    quality === 'draft_fast'
      ? 26
      : quality === 'cinema_master'
      ? 14
      : quality === 'high_bitrate' || quality === 'youtube_4k'
      ? 17
      : 20;

  switch (encoder) {
    case 'h264_nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', quality === 'draft_fast' ? 'p1' : quality === 'cinema_master' ? 'p6' : 'p4', '-rc', 'vbr', '-cq', String(crf), '-b:v', '0'];
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-preset', quality === 'draft_fast' ? 'veryfast' : 'faster', '-global_quality', String(crf)];
    case 'h264_amf':
      return ['-c:v', 'h264_amf', '-quality', quality === 'draft_fast' ? 'speed' : 'balanced', '-rc', 'cqp', '-qp_i', String(crf), '-qp_p', String(crf)];
    case 'h264_videotoolbox':
      return ['-c:v', 'h264_videotoolbox', '-q:v', quality === 'draft_fast' ? '50' : quality === 'cinema_master' ? '82' : '68'];
    case 'libx264':
    default: {
      const preset = quality === 'draft_fast' ? 'ultrafast' : quality === 'cinema_master' ? 'slow' : quality === 'high_bitrate' || quality === 'youtube_4k' ? 'medium' : 'veryfast';
      return ['-c:v', 'libx264', '-preset', preset, '-crf', String(crf)];
    }
  }
}

export async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results: R[] = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => next()));
  return results;
}

export interface FfmpegFramePipe {
  writeFrame: (pngBuffer: Buffer) => Promise<void>;
  finish: () => Promise<CommandResult>;
  abort: () => void;
}

/**
 * Streams in-memory PNG frame buffers straight into FFmpeg stdin (`image2pipe`),
 * encoding frames in parallel with rendering and eliminating temp frame disk I/O!
 */
export function startPngPipeEncoder(
  ffmpegPath: string,
  fps: number,
  outputArgs: string[],
  timeoutMs = 300_000
): FfmpegFramePipe {
  const args = ['-y', '-f', 'image2pipe', '-vcodec', 'png', '-framerate', String(fps), '-i', 'pipe:0', ...outputArgs];
  const proc = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let closed = false;
  let exitCode = -1;
  let spawnErr: Error | null = null;

  const timer = setTimeout(() => {
    try { proc.kill('SIGKILL'); } catch {}
  }, timeoutMs);

  const donePromise = new Promise<CommandResult>((resolve, reject) => {
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.stdin.on('error', () => {
      // Handled by process close/stderr
    });
    proc.on('error', (err) => {
      spawnErr = err;
      closed = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      closed = true;
      exitCode = code ?? -1;
      clearTimeout(timer);
      resolve({ stdout, stderr, code: exitCode });
    });
  });

  return {
    async writeFrame(pngBuffer: Buffer) {
      if (spawnErr) throw spawnErr;
      if (closed) throw new Error(`FFmpeg pipe closed early (code ${exitCode}): ${stderr.slice(-500)}`);
      const ok = proc.stdin.write(pngBuffer);
      if (!ok) {
        await new Promise<void>((resolve) => {
          const onDrain = () => { cleanup(); resolve(); };
          const onClose = () => { cleanup(); resolve(); };
          const cleanup = () => {
            proc.stdin.off('drain', onDrain);
            proc.off('close', onClose);
          };
          proc.stdin.on('drain', onDrain);
          proc.on('close', onClose);
        });
      }
    },
    async finish() {
      try { proc.stdin.end(); } catch {}
      return donePromise;
    },
    abort() {
      clearTimeout(timer);
      try { proc.stdin.destroy(); } catch {}
      try { proc.kill('SIGKILL'); } catch {}
    },
  };
}
