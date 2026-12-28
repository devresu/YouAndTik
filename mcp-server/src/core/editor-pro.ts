import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WordTimestamp } from './audio.js';
import {
  escapeFilterPath,
  findSystemFont,
  getStudioSubdir,
  requireFfmpeg,
  requireFfprobe,
  runCommand,
  safeFileName,
  sanitizeHexColor,
} from './media-bin.js';
import { logEvent } from './store.js';
import { buildAssCaptions, type CaptionOptions, type CaptionSegment } from './vfx.js';
import { inspectVideo, type VideoInspection } from './video.js';

export interface SplitScreenInput {
  layout: 'side_by_side' | 'top_bottom' | 'triple_stack' | 'grid_2x2';
  videos: Array<{
    path: string;
    label?: string;
    startSec?: number;
    endSec?: number;
  }>;
  format?: 'vertical_9x16' | 'landscape_16x9' | 'square_1x1';
  width?: number;
  height?: number;
  fps?: number;
  dividerPx?: number;
  dividerColor?: string;
  audioFromIndex?: number; // which input supplies audio (default 0)
  outputFileName?: string;
  outputPath?: string;
}

async function probeDurationAndAudio(ffprobe: string, filePath: string): Promise<{ durationSec: number; hasAudio: boolean }> {
  const r = await runCommand(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath], 15_000);
  if (r.code !== 0) return { durationSec: 0, hasAudio: false };
  const parsed = JSON.parse(r.stdout) as { format?: { duration?: string }; streams?: Array<{ codec_type?: string }> };
  return {
    durationSec: Number(parsed.format?.duration ?? 0),
    hasAudio: Boolean(parsed.streams?.some((s) => s.codec_type === 'audio')),
  };
}

export async function createSplitScreen(input: SplitScreenInput): Promise<{
  outputPath: string;
  inspection: VideoInspection;
  layout: string;
}> {
  const requiredCount = input.layout === 'grid_2x2' ? 4 : input.layout === 'triple_stack' ? 3 : 2;
  if (!input.videos || input.videos.length < requiredCount) {
    throw new Error(`Layout "${input.layout}" requires ${requiredCount} videos (got ${input.videos?.length ?? 0}).`);
  }

  const ffmpeg = await requireFfmpeg();
  const ffprobe = await requireFfprobe();

  const W = input.width
    ? Math.max(256, Math.round(input.width) - (Math.round(input.width) % 2))
    : input.format === 'landscape_16x9'
    ? 1920
    : input.format === 'square_1x1'
    ? 1080
    : 1080;
  const H = input.height
    ? Math.max(256, Math.round(input.height) - (Math.round(input.height) % 2))
    : input.format === 'landscape_16x9'
    ? 1080
    : input.format === 'square_1x1'
    ? 1080
    : 1920;
  const fps = Math.max(15, Math.min(60, Math.round(input.fps ?? 30)));
  const div = Math.max(0, Math.min(20, Math.round(input.dividerPx ?? 6)));
  const divColor = sanitizeHexColor(input.dividerColor, '#09090b');
  const fontPath = findSystemFont(true);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-split-'));

  const outDir = getStudioSubdir('edits');
  const fileName = safeFileName(input.outputFileName || `split-${input.layout}-${Date.now()}.mp4`, '.mp4');
  const outputPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  try {
    const used = input.videos.slice(0, requiredCount);
    const metas = await Promise.all(
      used.map(async (v) => {
        const p = path.resolve(v.path);
        if (!fs.existsSync(p)) throw new Error(`Video not found: ${p}`);
        return { ...v, path: p, ...(await probeDurationAndAudio(ffprobe, p)) };
      })
    );

    // Build slot coordinates
    let slots: Array<{ x: number; y: number; w: number; h: number }> = [];
    if (input.layout === 'side_by_side') {
      const slotW = Math.floor((W - div) / 2);
      const evenW = slotW - (slotW % 2);
      slots = [
        { x: 0, y: 0, w: evenW, h: H },
        { x: W - evenW, y: 0, w: evenW, h: H },
      ];
    } else if (input.layout === 'top_bottom') {
      const slotH = Math.floor((H - div) / 2);
      const evenH = slotH - (slotH % 2);
      slots = [
        { x: 0, y: 0, w: W, h: evenH },
        { x: 0, y: H - evenH, w: W, h: evenH },
      ];
    } else if (input.layout === 'triple_stack') {
      const topH = Math.floor((H - div) / 2) & ~1;
      const botH = H - topH - div;
      const halfW = Math.floor((W - div) / 2) & ~1;
      slots = [
        { x: 0, y: 0, w: W, h: topH },
        { x: 0, y: H - botH, w: halfW, h: botH },
        { x: W - halfW, y: H - botH, w: halfW, h: botH },
      ];
    } else {
      const cw = Math.floor((W - div) / 2) & ~1;
      const ch = Math.floor((H - div) / 2) & ~1;
      slots = [
        { x: 0, y: 0, w: cw, h: ch },
        { x: W - cw, y: 0, w: cw, h: ch },
        { x: 0, y: H - ch, w: cw, h: ch },
        { x: W - cw, y: H - ch, w: cw, h: ch },
      ];
    }

    const args: string[] = ['-y'];
    metas.forEach((m) => {
      if (m.startSec && m.startSec > 0) args.push('-ss', String(m.startSec));
      args.push('-i', m.path);
      if (m.endSec && m.endSec > (m.startSec ?? 0)) {
        args.push('-t', String(m.endSec - (m.startSec ?? 0)));
      }
    });

    const fc: string[] = [];
    const prepLabels: string[] = [];
    for (let i = 0; i < metas.length; i++) {
      const s = slots[i];
      const lbl = `p${i}`;
      let chain = `[${i}:v]scale=${s.w}:${s.h}:force_original_aspect_ratio=increase,crop=${s.w}:${s.h},setsar=1,fps=${fps}`;
      if (metas[i].label && fontPath) {
        const tf = path.join(tmpDir, `lbl-${i}.txt`);
        fs.writeFileSync(tf, metas[i].label!, 'utf8');
        chain += `,drawtext=fontfile='${escapeFilterPath(fontPath)}':textfile='${escapeFilterPath(tf)}':fontcolor=white:fontsize=${Math.max(24, Math.round(Math.min(s.w, s.h) * 0.06))}:box=1:boxcolor=black@0.65:boxborderw=12:x=24:y=24`;
      }
      fc.push(`${chain}[${lbl}]`);
      prepLabels.push(lbl);
    }

    const minDur = Math.max(0.5, Math.min(...metas.map((m) => {
      const end = m.endSec ?? m.durationSec;
      return Math.max(0.5, end - (m.startSec ?? 0));
    })));
    fc.push(`color=c=${divColor}:s=${W}x${H}:r=${fps}:d=${minDur.toFixed(3)}[canvas]`);
    let prev = 'canvas';
    for (let i = 0; i < slots.length; i++) {
      const out = i === slots.length - 1 ? 'vout' : `c${i}`;
      fc.push(`[${prev}][${prepLabels[i]}]overlay=${slots[i].x}:${slots[i].y}:shortest=1[${out}]`);
      prev = out;
    }

    const audioIdx = Math.max(0, Math.min(metas.length - 1, input.audioFromIndex ?? 0));
    const hasAudio = metas[audioIdx].hasAudio;
    if (!hasAudio) {
      args.push('-f', 'lavfi', '-t', minDur.toFixed(3), '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
    }

    args.push(
      '-filter_complex', fc.join(';'),
      '-map', '[vout]',
      '-map', hasAudio ? `${audioIdx}:a:0` : `${metas.length}:a:0`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k',
      '-shortest', '-movflags', '+faststart',
      outputPath
    );

    const res = await runCommand(ffmpeg, args, 240_000);
    if (res.code !== 0) {
      throw new Error(`Split-screen render failed: ${res.stderr.slice(-900)}`);
    }
    const inspection = await inspectVideo(outputPath);
    logEvent('success', 'video', 'split_screen_created', `Created ${input.layout} split-screen -> ${path.basename(outputPath)} (${inspection.durationSec}s).`, {
      outputPath,
      layout: input.layout,
    });
    return { outputPath, inspection, layout: input.layout };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/* ==========================================================================
 * Subtitle Exporter (.srt / .vtt / .ass) & YouTube Chapter Generator
 * ========================================================================== */

function formatSrtTime(sec: number, sep: ',' | '.'): string {
  const c = Math.max(0, sec);
  const h = Math.floor(c / 3600);
  const m = Math.floor((c % 3600) / 60);
  const s = Math.floor(c % 60);
  const ms = Math.min(999, Math.round((c - Math.floor(c)) * 1000));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(ms).padStart(3, '0')}`;
}

function groupWordsIntoCues(words: WordTimestamp[], maxWords = 7): CaptionSegment[] {
  const cues: CaptionSegment[] = [];
  let buf: WordTimestamp[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    buf.push(w);
    const next = words[i + 1];
    if (buf.length >= maxWords || /[.!?]$/.test(w.text) || (next && next.startMs - w.endMs > 500)) {
      cues.push({
        startSec: buf[0].startMs / 1000,
        endSec: Math.max(buf[0].startMs / 1000 + 0.3, buf[buf.length - 1].endMs / 1000),
        text: buf.map((b) => b.text).join(' '),
      });
      buf = [];
    }
  }
  if (buf.length) {
    cues.push({
      startSec: buf[0].startMs / 1000,
      endSec: Math.max(buf[0].startMs / 1000 + 0.3, buf[buf.length - 1].endMs / 1000),
      text: buf.map((b) => b.text).join(' '),
    });
  }
  return cues;
}

export function exportSubtitlesFile(input: {
  format: 'srt' | 'vtt' | 'ass';
  captions: CaptionOptions;
  width?: number;
  height?: number;
  outputFileName?: string;
  outputPath?: string;
}): { subtitlePath: string; format: string; cueCount: number } {
  const outDir = getStudioSubdir('vfx');
  const ext = `.${input.format}`;
  const dest = input.outputPath
    ? path.resolve(input.outputPath)
    : path.join(outDir, safeFileName(input.outputFileName || `subtitles-${Date.now()}${ext}`, ext));
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  if (input.format === 'ass') {
    const out = buildAssCaptions(input.captions, input.width ?? 1080, input.height ?? 1920, dest);
    if (!out) throw new Error('No caption text/timestamps provided.');
    return { subtitlePath: out, format: 'ass', cueCount: input.captions.segments?.length ?? input.captions.words?.length ?? 0 };
  }

  let cues: CaptionSegment[] = [];
  if (input.captions.segments?.length) {
    cues = input.captions.segments;
  } else if (input.captions.words?.length) {
    cues = groupWordsIntoCues(input.captions.words, input.captions.maxWordsPerGroup ?? 7);
  } else if (input.captions.wordsJsonPath && fs.existsSync(input.captions.wordsJsonPath)) {
    const words = JSON.parse(fs.readFileSync(input.captions.wordsJsonPath, 'utf8')) as WordTimestamp[];
    cues = groupWordsIntoCues(words, input.captions.maxWordsPerGroup ?? 7);
  } else if (input.captions.scriptText && input.captions.totalDurationSec) {
    const toks = input.captions.scriptText.trim().split(/\s+/).filter(Boolean);
    const step = (input.captions.totalDurationSec * 1000) / Math.max(1, toks.length);
    const words = toks.map((text, i) => ({ text, startMs: Math.round(i * step), endMs: Math.round((i + 1) * step) }));
    cues = groupWordsIntoCues(words, input.captions.maxWordsPerGroup ?? 7);
  }

  if (cues.length === 0) throw new Error('No caption text/timestamps provided.');

  const sep: ',' | '.' = input.format === 'srt' ? ',' : '.';
  const body = cues
    .map((c, idx) => `${input.format === 'srt' ? `${idx + 1}\n` : ''}${formatSrtTime(c.startSec, sep)} --> ${formatSrtTime(c.endSec, sep)}\n${c.text.trim()}`)
    .join('\n\n');
  const content = input.format === 'vtt' ? `WEBVTT\n\n${body}\n` : `${body}\n`;
  fs.writeFileSync(dest, content, 'utf8');
  return { subtitlePath: dest, format: input.format, cueCount: cues.length };
}

export function generateYouTubeChapters(chapters: Array<{ startSec: number; title: string }>): {
  formatted: string;
  chapterCount: number;
  warnings: string[];
} {
  if (!chapters || chapters.length === 0) {
    throw new Error('Provide at least one chapter.');
  }
  const sorted = [...chapters].sort((a, b) => a.startSec - b.startSec);
  const warnings: string[] = [];
  if (sorted[0].startSec > 0) {
    warnings.push('YouTube requires the first chapter to start at 00:00 — adjusted first timestamp to 00:00.');
    sorted[0] = { ...sorted[0], startSec: 0 };
  }
  if (sorted.length < 3) {
    warnings.push('YouTube requires at least 3 chapters to activate interactive timeline chapters.');
  }
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].startSec - sorted[i - 1].startSec < 10) {
      warnings.push(`Chapter "${sorted[i].title}" is less than 10 seconds after the previous chapter.`);
    }
  }
  const fmt = (sec: number) => {
    const t = Math.max(0, Math.floor(sec));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };
  return {
    formatted: sorted.map((c) => `${fmt(c.startSec)} ${c.title.trim()}`).join('\n'),
    chapterCount: sorted.length,
    warnings,
  };
}
