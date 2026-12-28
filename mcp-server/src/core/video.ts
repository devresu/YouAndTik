import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getSettings, logEvent } from './store.js';

const require = createRequire(import.meta.url);

function resolveBundledBinary(pkg: 'ffmpeg-static' | 'ffprobe-static'): string | undefined {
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

function runCommand(bin: string, args: string[], timeoutMs = 180_000): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`Command timed out after ${timeoutMs / 1000}s: ${path.basename(bin)}`));
    }, timeoutMs);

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

async function resolveExecutable(name: 'ffmpeg' | 'ffprobe'): Promise<{ path: string; source: 'system' | 'bundled' } | null> {
  // Prefer system PATH first
  try {
    const res = await runCommand(name, ['-version'], 5000);
    if (res.code === 0) return { path: name, source: 'system' };
  } catch {
    // fall through to bundled
  }
  const bundled = resolveBundledBinary(name === 'ffmpeg' ? 'ffmpeg-static' : 'ffprobe-static');
  if (bundled) return { path: bundled, source: 'bundled' };
  return null;
}

export interface VideoToolsStatus {
  ffmpegAvailable: boolean;
  ffmpegPath?: string;
  ffmpegSource?: 'system' | 'bundled';
  ffmpegVersion?: string;
  ffprobeAvailable: boolean;
  ffprobePath?: string;
  ffprobeSource?: 'system' | 'bundled';
  outputDirectory: string;
}

export async function checkVideoTools(): Promise<VideoToolsStatus> {
  const [ffmpeg, ffprobe] = await Promise.all([
    resolveExecutable('ffmpeg'),
    resolveExecutable('ffprobe'),
  ]);
  let ffmpegVersion: string | undefined;
  if (ffmpeg) {
    try {
      const r = await runCommand(ffmpeg.path, ['-version'], 5000);
      ffmpegVersion = r.stdout.split(/\r?\n/)[0]?.trim();
    } catch {
      // ignore
    }
  }
  return {
    ffmpegAvailable: Boolean(ffmpeg),
    ffmpegPath: ffmpeg?.path,
    ffmpegSource: ffmpeg?.source,
    ffmpegVersion,
    ffprobeAvailable: Boolean(ffprobe),
    ffprobePath: ffprobe?.path,
    ffprobeSource: ffprobe?.source,
    outputDirectory: getSettings().outputDirectory,
  };
}

export interface VideoInspection {
  filePath: string;
  fileSizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  aspectRatio: string;
  videoCodec?: string;
  audioCodec?: string;
  fps?: number;
  warnings: string[];
  compatibleWith: {
    youtube: boolean;
    youtubeShorts: boolean;
    tiktok: boolean;
  };
}

export async function inspectVideo(filePath: string): Promise<VideoInspection> {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Video file not found: ${resolved}`);
  }
  const ffprobe = await resolveExecutable('ffprobe');
  if (!ffprobe) {
    throw new Error('ffprobe is not available. Reinstall mcp-server dependencies or install FFmpeg.');
  }
  const res = await runCommand(
    ffprobe.path,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', resolved],
    30_000
  );
  if (res.code !== 0) {
    throw new Error(`ffprobe failed: ${res.stderr || 'Unknown error'}`);
  }
  const info = JSON.parse(res.stdout) as {
    format?: { duration?: string; size?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
    }>;
  };
  const vStream = info.streams?.find((s) => s.codec_type === 'video');
  const aStream = info.streams?.find((s) => s.codec_type === 'audio');
  const width = vStream?.width ?? 0;
  const height = vStream?.height ?? 0;
  const durationSec = Number(info.format?.duration ?? 0);
  const fileSizeBytes = Number(info.format?.size ?? fs.statSync(resolved).size);

  let fps: number | undefined;
  if (vStream?.r_frame_rate && vStream.r_frame_rate.includes('/')) {
    const [num, den] = vStream.r_frame_rate.split('/').map(Number);
    if (den > 0) fps = Math.round((num / den) * 100) / 100;
  }

  const ratio = height > 0 ? width / height : 0;
  const isVertical = ratio > 0 && ratio <= 0.75;
  const warnings: string[] = [];
  if (durationSec <= 0) warnings.push('Video duration appears to be 0 seconds.');
  if (!aStream) warnings.push('No audio track detected (silent video).');
  if (vStream?.codec_name && vStream.codec_name !== 'h264') {
    warnings.push(`Video codec is "${vStream.codec_name}". H.264 (.mp4) gives the best compatibility on YouTube and TikTok.`);
  }
  if (!isVertical) {
    warnings.push('Video is not vertical (9:16). YouTube Shorts and TikTok perform best with 1080x1920 vertical video.');
  }
  if (durationSec > 180) {
    warnings.push('Video exceeds 3 minutes, which is above YouTube Shorts maximum length.');
  }

  return {
    filePath: resolved,
    fileSizeBytes,
    durationSec: Math.round(durationSec * 100) / 100,
    width,
    height,
    aspectRatio: width && height ? `${width}:${height}` : 'unknown',
    videoCodec: vStream?.codec_name,
    audioCodec: aStream?.codec_name,
    fps,
    warnings,
    compatibleWith: {
      youtube: durationSec > 0 && width > 0 && height > 0,
      youtubeShorts: durationSec > 0 && durationSec <= 180 && isVertical,
      tiktok: durationSec >= 1 && durationSec <= 600 && fileSizeBytes <= 4 * 1024 * 1024 * 1024,
    },
  };
}

export interface VideoSceneInput {
  imagePath?: string;
  durationSec: number;
  text?: string;
  subtext?: string;
  backgroundColor?: string;
  textColor?: string;
  zoom?: boolean;
}

export interface CreateVideoInput {
  outputFileName?: string;
  outputPath?: string;
  format?: 'vertical_9x16' | 'landscape_16x9' | 'square_1x1';
  fps?: number;
  sourceVideoPath?: string;
  trimStartSec?: number;
  trimDurationSec?: number;
  overlayText?: string;
  audioPath?: string;
  scenes?: VideoSceneInput[];
}

function findSystemFont(): string | undefined {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Windows\\Fonts\\segoeuib.ttf',
          'C:\\Windows\\Fonts\\segoeui.ttf',
          'C:\\Windows\\Fonts\\arialbd.ttf',
          'C:\\Windows\\Fonts\\arial.ttf',
        ]
      : process.platform === 'darwin'
      ? [
          '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
          '/System/Library/Fonts/Helvetica.ttc',
        ]
      : [
          '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
          '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
        ];
  return candidates.find((p) => fs.existsSync(p));
}

/** Escapes a path for FFmpeg filter options (single-quoted value context). */
function escapeFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function sanitizeColor(input: string | undefined, fallback: string): string {
  if (!input) return fallback;
  const cleaned = input.trim();
  if (/^#?[0-9a-fA-F]{6}$/.test(cleaned)) {
    return cleaned.startsWith('#') ? cleaned : `#${cleaned}`;
  }
  if (/^[a-zA-Z]+$/.test(cleaned)) return cleaned;
  return fallback;
}

function wrapText(text: string, maxChars: number): string {
  const words = text.trim().split(/\s+/);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    if (!line) {
      line = w;
    } else if (line.length + 1 + w.length <= maxChars) {
      line += ` ${w}`;
    } else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines.join('\n');
}

function dimensionsForFormat(format: CreateVideoInput['format']): { width: number; height: number } {
  switch (format) {
    case 'landscape_16x9':
      return { width: 1920, height: 1080 };
    case 'square_1x1':
      return { width: 1080, height: 1080 };
    default:
      return { width: 1080, height: 1920 };
  }
}

export async function createVideo(input: CreateVideoInput): Promise<{
  outputPath: string;
  inspection: VideoInspection;
  renderedFrom: 'source_video' | 'scenes';
}> {
  const ffmpeg = await resolveExecutable('ffmpeg');
  if (!ffmpeg) {
    throw new Error('ffmpeg is not available. Reinstall mcp-server dependencies or install FFmpeg.');
  }

  const settings = getSettings();
  const { width, height } = dimensionsForFormat(input.format);
  const fps = Math.max(15, Math.min(60, Math.round(input.fps ?? 30)));
  const fileName = (input.outputFileName || `youandtik-${Date.now()}.mp4`).replace(/[<>:"/\\|?*]+/g, '_');
  const finalFileName = fileName.toLowerCase().endsWith('.mp4') ? fileName : `${fileName}.mp4`;
  const outputPath = input.outputPath
    ? path.resolve(input.outputPath)
    : path.join(settings.outputDirectory, finalFileName);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const fontPath = findSystemFont();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'youandtik-vid-'));

  logEvent('info', 'video', 'render_start', `Rendering ${width}x${height} MP4 video -> ${path.basename(outputPath)}`, {
    outputPath,
    format: input.format ?? 'vertical_9x16',
    sceneCount: input.scenes?.length ?? 0,
    hasSourceVideo: Boolean(input.sourceVideoPath),
  });

  try {
    let renderedFrom: 'source_video' | 'scenes' = 'scenes';

    if (input.sourceVideoPath) {
      renderedFrom = 'source_video';
      const src = path.resolve(input.sourceVideoPath);
      if (!fs.existsSync(src)) {
        throw new Error(`Source video not found: ${src}`);
      }

      const vfParts: string[] = [
        `scale=${width}:${height}:force_original_aspect_ratio=increase`,
        `crop=${width}:${height}`,
        'setsar=1',
        `fps=${fps}`,
        'format=yuv420p',
      ];

      if (input.overlayText && fontPath) {
        const textFile = path.join(tmpDir, 'overlay.txt');
        fs.writeFileSync(textFile, wrapText(input.overlayText, width > height ? 42 : 24), 'utf8');
        vfParts.push(
          `drawtext=fontfile='${escapeFilterPath(fontPath)}':textfile='${escapeFilterPath(textFile)}':fontcolor=white:fontsize=${Math.round(height * 0.036)}:box=1:boxcolor=black@0.55:boxborderw=18:line_spacing=12:x=(w-text_w)/2:y=h*0.12`
        );
      }

      const args: string[] = ['-y'];
      if (input.trimStartSec !== undefined && input.trimStartSec > 0) {
        args.push('-ss', String(input.trimStartSec));
      }
      args.push('-i', src);
      if (input.audioPath) {
        const audio = path.resolve(input.audioPath);
        if (!fs.existsSync(audio)) throw new Error(`Audio file not found: ${audio}`);
        args.push('-i', audio);
      }
      if (input.trimDurationSec !== undefined && input.trimDurationSec > 0) {
        args.push('-t', String(input.trimDurationSec));
      }
      args.push('-vf', vfParts.join(','));
      if (input.audioPath) {
        args.push('-map', '0:v:0', '-map', '1:a:0', '-shortest');
      }
      args.push(
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-crf', '22',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-movflags', '+faststart',
        outputPath
      );

      const res = await runCommand(ffmpeg.path, args, 240_000);
      if (res.code !== 0) {
        throw new Error(`FFmpeg render failed: ${res.stderr.slice(-1000)}`);
      }
    } else {
      const scenes = input.scenes ?? [];
      if (scenes.length === 0) {
        throw new Error('Provide either "sourceVideoPath" or at least one item in "scenes".');
      }

      const clipPaths: string[] = [];
      for (let i = 0; i < scenes.length; i++) {
        const scene = scenes[i];
        const duration = Math.max(1, Math.min(120, scene.durationSec || 3));
        const bg = sanitizeColor(scene.backgroundColor, '#09090b');
        const fg = sanitizeColor(scene.textColor, '#fafafa');
        const clipPath = path.join(tmpDir, `clip-${i}.mp4`);

        const args: string[] = ['-y'];
        let vfParts: string[] = [];

        if (scene.imagePath) {
          const imgPath = path.resolve(scene.imagePath);
          if (!fs.existsSync(imgPath)) {
            throw new Error(`Scene ${i + 1} image not found: ${imgPath}`);
          }
          args.push('-loop', '1', '-t', String(duration), '-i', imgPath);
          const totalFrames = Math.ceil(duration * fps);
          if (scene.zoom !== false) {
            // Subtle Ken Burns zoom-in
            vfParts.push(
              `scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase`,
              `crop=${width * 2}:${height * 2}`,
              `zoompan=z='min(zoom+0.0008,1.12)':d=${totalFrames}:s=${width}x${height}:fps=${fps}`,
              'setsar=1'
            );
          } else {
            vfParts.push(
              `scale=${width}:${height}:force_original_aspect_ratio=increase`,
              `crop=${width}:${height}`,
              'setsar=1',
              `fps=${fps}`
            );
          }
        } else {
          args.push('-f', 'lavfi', '-i', `color=c=${bg}:s=${width}x${height}:r=${fps}:d=${duration}`);
          vfParts.push('setsar=1');
        }

        if (scene.text && fontPath) {
          const mainFile = path.join(tmpDir, `scene-${i}-main.txt`);
          fs.writeFileSync(mainFile, wrapText(scene.text, width > height ? 34 : 20), 'utf8');
          const mainSize = Math.round((width > height ? height : width) * 0.068);
          const boxPart = scene.imagePath ? ':box=1:boxcolor=black@0.55:boxborderw=22' : '';
          vfParts.push(
            `drawtext=fontfile='${escapeFilterPath(fontPath)}':textfile='${escapeFilterPath(mainFile)}':fontcolor=${fg}:fontsize=${mainSize}${boxPart}:line_spacing=14:x=(w-text_w)/2:y=${scene.subtext ? '(h-text_h)/2-40' : '(h-text_h)/2'}`
          );
        }

        if (scene.subtext && fontPath) {
          const subFile = path.join(tmpDir, `scene-${i}-sub.txt`);
          fs.writeFileSync(subFile, wrapText(scene.subtext, width > height ? 54 : 30), 'utf8');
          const subSize = Math.round((width > height ? height : width) * 0.036);
          const subColor = scene.imagePath ? '#e4e4e7' : '#a1a1aa';
          vfParts.push(
            `drawtext=fontfile='${escapeFilterPath(fontPath)}':textfile='${escapeFilterPath(subFile)}':fontcolor=${subColor}:fontsize=${subSize}:line_spacing=10:x=(w-text_w)/2:y=(h/2)+80`
          );
        }

        // Add subtle fade in/out for crisp polish
        const fadeDur = Math.min(0.35, duration / 4);
        vfParts.push(`fade=t=in:st=0:d=${fadeDur}`, `fade=t=out:st=${Math.max(0, duration - fadeDur)}:d=${fadeDur}`);
        vfParts.push('format=yuv420p');

        // Silent stereo audio track so concat always keeps consistent streams
        args.push('-f', 'lavfi', '-t', String(duration), '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
        args.push(
          '-vf', vfParts.join(','),
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'libx264',
          '-preset', 'veryfast',
          '-crf', '22',
          '-c:a', 'aac',
          '-b:a', '128k',
          '-shortest',
          clipPath
        );

        const res = await runCommand(ffmpeg.path, args, 180_000);
        if (res.code !== 0) {
          throw new Error(`FFmpeg failed on scene ${i + 1}: ${res.stderr.slice(-1000)}`);
        }
        clipPaths.push(clipPath);
      }

      const concatListPath = path.join(tmpDir, 'concat.txt');
      fs.writeFileSync(
        concatListPath,
        clipPaths.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'),
        'utf8'
      );

      const concatArgs = ['-y', '-f', 'concat', '-safe', '0', '-i', concatListPath];
      if (input.audioPath) {
        const audio = path.resolve(input.audioPath);
        if (!fs.existsSync(audio)) throw new Error(`Audio file not found: ${audio}`);
        concatArgs.push(
          '-i', audio,
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-c:a', 'aac',
          '-b:a', '128k',
          '-shortest',
          '-movflags', '+faststart',
          outputPath
        );
      } else {
        concatArgs.push('-c', 'copy', '-movflags', '+faststart', outputPath);
      }

      const concatRes = await runCommand(ffmpeg.path, concatArgs, 180_000);
      if (concatRes.code !== 0) {
        throw new Error(`FFmpeg concat failed: ${concatRes.stderr.slice(-1000)}`);
      }
    }

    const inspection = await inspectVideo(outputPath);
    logEvent(
      'success',
      'video',
      'render_complete',
      `Created ${path.basename(outputPath)} (${inspection.durationSec}s, ${inspection.width}x${inspection.height}, ${(inspection.fileSizeBytes / (1024 * 1024)).toFixed(2)} MB).`,
      { outputPath, durationSec: inspection.durationSec, width: inspection.width, height: inspection.height }
    );
    return { outputPath, inspection, renderedFrom };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

export function getSampleOutputFilename(prefix = 'clip'): string {
  const id = crypto.randomBytes(3).toString('hex');
  return `${prefix}-${Date.now()}-${id}.mp4`;
}
