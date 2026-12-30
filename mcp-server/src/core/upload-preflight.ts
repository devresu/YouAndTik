import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { requireFfmpeg, runCommand } from './media-bin.js';
import type { Platform } from './types.js';
import { inspectVideo, type VideoInspection } from './video.js';

export interface PreflightMediaResult {
  resolvedPath: string;
  sizeBytes: number;
  inspection: VideoInspection;
  warnings: string[];
}

const YOUTUBE_SUPPORTED_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.mpeg', '.mpg', '.wmv', '.flv']);
const TIKTOK_SUPPORTED_EXTS = new Set(['.mp4', '.mov', '.webm']);

/**
 * Validates a video file before opening a browser or initiating an API upload,
 * catching empty/corrupt files, unsupported containers, and platform limits immediately.
 */
export async function preflightUploadMedia(filePath: string, platform: Platform): Promise<PreflightMediaResult> {
  const resolvedPath = path.resolve(filePath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Video file not found: ${resolvedPath}`);
  }
  const stat = fs.statSync(resolvedPath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`Video file is invalid or empty: ${resolvedPath}`);
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const warnings: string[] = [];

  if (platform === 'tiktok' && !TIKTOK_SUPPORTED_EXTS.has(ext)) {
    throw new Error(
      `TikTok supports .mp4, .mov, or .webm videos (got "${ext || 'no extension'}"). Re-encode with edit_video or run_ffmpeg to H.264 MP4 first.`
    );
  }
  if (platform === 'youtube' && ext && !YOUTUBE_SUPPORTED_EXTS.has(ext)) {
    warnings.push(`Unusual container extension "${ext}" for YouTube; H.264 MP4 is recommended.`);
  }

  const inspection = await inspectVideo(resolvedPath);
  if (!inspection.width || !inspection.height || inspection.durationSec <= 0) {
    throw new Error(
      `Video file "${path.basename(resolvedPath)}" has no readable video stream or 0s duration. Re-render before uploading.`
    );
  }

  if (platform === 'tiktok') {
    if (stat.size > 4 * 1024 * 1024 * 1024) {
      throw new Error(`Video is ${(stat.size / (1024 ** 3)).toFixed(2)} GB — exceeds TikTok's 4 GB web/API limit.`);
    }
    if (inspection.durationSec > 600) {
      warnings.push(`Video is ${Math.round(inspection.durationSec)}s long; TikTok web/API posting typically caps uploads at 10 minutes (600s).`);
    }
    if (inspection.videoCodec && !/h264|hevc|h265|vp8|vp9|av1/i.test(inspection.videoCodec)) {
      warnings.push(`Video codec "${inspection.videoCodec}" may be rejected by TikTok; H.264 (yuv420p) MP4 is recommended.`);
    }
  } else {
    if (stat.size > 256 * 1024 * 1024 * 1024) {
      throw new Error('Video exceeds YouTube 256 GB upload limit.');
    }
  }

  return { resolvedPath, sizeBytes: stat.size, inspection, warnings };
}

/**
 * Validates and (when > maxBytes, e.g. YouTube's strict 2 MB thumbnail cap) automatically
 * compresses a thumbnail image to a crisp 1280x720 JPEG temp file.
 */
export async function prepareUploadThumbnail(
  thumbnailPath: string,
  maxBytes = 1_950_000
): Promise<{ path: string; compressed: boolean; cleanup: () => void }> {
  const resolved = path.resolve(thumbnailPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Thumbnail file not found: ${resolved}`);
  }
  if (!/\.(png|jpe?g|webp)$/i.test(resolved)) {
    throw new Error('Thumbnail must be a .png, .jpg, .jpeg, or .webp image.');
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`Thumbnail file is empty: ${resolved}`);
  }
  if (stat.size <= maxBytes) {
    return { path: resolved, compressed: false, cleanup: () => {} };
  }

  // Auto-compress oversized thumbnail so YouTube API/Studio never rejects with 400 (>2 MB)
  const ffmpeg = await requireFfmpeg();
  const tmpFile = path.join(os.tmpdir(), `yt-thumb-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`);
  const r = await runCommand(
    ffmpeg,
    [
      '-y',
      '-i', resolved,
      '-vf', "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease",
      '-q:v', '4',
      '-frames:v', '1',
      tmpFile,
    ],
    20_000
  );
  if (r.code !== 0 || !fs.existsSync(tmpFile)) {
    throw new Error(
      `Thumbnail is ${(stat.size / (1024 * 1024)).toFixed(2)} MB (exceeds 2 MB limit) and auto-compression failed.`
    );
  }
  return {
    path: tmpFile,
    compressed: true,
    cleanup: () => {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
    },
  };
}

/**
 * Sanitizes YouTube tags per YouTube Data API v3 rules:
 * strips leading "#", removes forbidden "<" / ">", deduplicates, and stays within the 500-char total limit.
 */
export function sanitizeYouTubeTags(tags?: string[]): string[] | undefined {
  if (!tags || tags.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  let totalChars = 0;

  for (const raw of tags) {
    const clean = String(raw ?? '')
      .replace(/^[#\s]+/, '')
      .replace(/[<>]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    const addedLen = clean.includes(' ') ? clean.length + 2 : clean.length;
    if (totalChars + addedLen + (out.length > 0 ? 1 : 0) > 480) break;
    seen.add(key);
    out.push(clean);
    totalChars += addedLen + (out.length > 1 ? 1 : 0);
    if (out.length >= 40) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Fetch wrapper with modern AbortSignal.timeout + exponential backoff retry on transient 429/5xx/network failures.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options?: { maxAttempts?: number; timeoutMs?: number; retryStatuses?: number[] }
): Promise<Response> {
  const maxAttempts = options?.maxAttempts ?? 3;
  const timeoutMs = options?.timeoutMs ?? 90_000;
  const retryStatuses = new Set(options?.retryStatuses ?? [408, 429, 500, 502, 503, 504]);
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!retryStatuses.has(res.status) || attempt === maxAttempts) {
        return res;
      }
      const retryAfter = Number(res.headers.get('retry-after') || '0');
      const delayMs = retryAfter > 0 ? Math.min(15_000, retryAfter * 1000) : 1000 * Math.pow(2, attempt - 1);
      await new Promise((r) => setTimeout(r, delayMs));
    } catch (err) {
      lastErr = err;
      if (attempt === maxAttempts) break;
      await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt - 1)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export function guessVideoMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.mov':
      return 'video/quicktime';
    case '.webm':
      return 'video/webm';
    case '.mkv':
      return 'video/x-matroska';
    case '.avi':
      return 'video/x-msvideo';
    default:
      return 'video/mp4';
  }
}

export function guessImageMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}
