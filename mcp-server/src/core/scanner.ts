import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  escapeFilterPath,
  findSystemFont,
  getStudioSubdir,
  requireFfmpeg,
  requireFfprobe,
  resolvePython,
  runCommand,
} from './media-bin.js';
import { logEvent } from './store.js';

export interface HighlightMoment {
  rank: number;
  startSec: number;
  endSec: number;
  peakSec: number;
  durationSec: number;
  timecode: string;
  score: number; // 0..100
  peakDb: number;
  sceneCutCount: number;
  tags: string[];
  reason: string;
  suggestedAction: string;
  clipPath?: string;
}

export interface ScanLongFootageResult {
  filePath: string;
  totalDurationSec: number;
  totalDurationFormatted: string;
  scanElapsedSec: number;
  speedupVsRealtime: string;
  audioBucketsScanned: number;
  sceneChangesFound: number;
  deadAirRatioPct: number;
  whisperAvailable: boolean;
  topMoments: HighlightMoment[];
  contactSheetPath?: string;
  exportedClipsDir?: string;
  notes: string[];
}

function formatHms(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

async function probeMediaMeta(ffprobe: string, filePath: string): Promise<{ durationSec: number; hasAudio: boolean; hasVideo: boolean }> {
  const r = await runCommand(
    ffprobe,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    20_000
  );
  if (r.code !== 0) return { durationSec: 0, hasAudio: false, hasVideo: false };
  const parsed = JSON.parse(r.stdout) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string }>;
  };
  return {
    durationSec: Number(parsed.format?.duration ?? 0),
    hasAudio: Boolean(parsed.streams?.some((s) => s.codec_type === 'audio')),
    hasVideo: Boolean(parsed.streams?.some((s) => s.codec_type === 'video')),
  };
}

/**
 * Ultra-fast streaming audio scanner: decodes audio at 4 kHz mono s16le via pipe!
 * Processes 1 HOUR of audio in ~3-8 seconds with tiny constant memory!
 */
async function scanAudioEnergyStreaming(
  ffmpeg: string,
  filePath: string,
  bucketSec = 0.5
): Promise<{ rmsDb: Float32Array; peakDb: Float32Array; totalSec: number }> {
  const sampleRate = 4000;
  const bucketSamples = Math.max(400, Math.round(sampleRate * bucketSec));
  const rmsList: number[] = [];
  const peakList: number[] = [];

  await new Promise<void>((resolve, reject) => {
    const proc = spawn(
      ffmpeg,
      ['-hide_banner', '-loglevel', 'error', '-i', filePath, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', 'pipe:1'],
      { windowsHide: true }
    );
    let sumSq = 0;
    let maxAbs = 0;
    let count = 0;
    let leftover: Buffer = Buffer.alloc(0);

    proc.stdout.on('data', (chunk: Buffer) => {
      const data = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
      const sampleCount = Math.floor(data.length / 2);
      const consumedBytes = sampleCount * 2;
      leftover = data.subarray(consumedBytes);

      for (let i = 0; i < sampleCount; i++) {
        const s = data.readInt16LE(i * 2) / 32768;
        const abs = Math.abs(s);
        sumSq += s * s;
        if (abs > maxAbs) maxAbs = abs;
        count += 1;
        if (count >= bucketSamples) {
          const rms = Math.sqrt(sumSq / count);
          rmsList.push(rms > 1e-6 ? 20 * Math.log10(rms) : -90);
          peakList.push(maxAbs > 1e-6 ? 20 * Math.log10(maxAbs) : -90);
          sumSq = 0;
          maxAbs = 0;
          count = 0;
        }
      }
    });
    proc.on('error', reject);
    proc.on('close', () => {
      if (count > 0) {
        const rms = Math.sqrt(sumSq / count);
        rmsList.push(rms > 1e-6 ? 20 * Math.log10(rms) : -90);
        peakList.push(maxAbs > 1e-6 ? 20 * Math.log10(maxAbs) : -90);
      }
      resolve();
    });
  });

  return {
    rmsDb: Float32Array.from(rmsList),
    peakDb: Float32Array.from(peakList),
    totalSec: rmsList.length * bucketSec,
  };
}

/**
 * Ultra-fast keyframe-only scene change detector (-skip_frame nokey jumps I-frame to I-frame!).
 * Scans hours of 1080p/4K footage in a fraction of real time!
 */
async function scanKeyframeSceneChanges(ffmpeg: string, filePath: string, threshold = 0.30): Promise<number[]> {
  const times: number[] = [];
  await new Promise<void>((resolve) => {
    const proc = spawn(
      ffmpeg,
      [
        '-hide_banner',
        '-skip_frame', 'nokey',
        '-i', filePath,
        '-an',
        '-vf', `scale=160:90,select='gt(scene\\,${threshold})',showinfo`,
        '-f', 'null',
        '-',
      ],
      { windowsHide: true }
    );
    let buf = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const m = line.match(/pts_time:\s*([0-9.]+)/);
        if (m) times.push(Number(m[1]));
      }
    });
    proc.on('error', () => resolve());
    proc.on('close', () => resolve());
  });
  return times;
}

export async function scanLongFootage(input: {
  filePath: string;
  maxHighlights?: number;
  clipDurationSec?: number;
  minGapSec?: number;
  scanVideoScenes?: boolean;
  sceneThreshold?: number;
  createContactSheet?: boolean;
  exportTopClipsDir?: string;
}): Promise<ScanLongFootageResult> {
  const resolved = path.resolve(input.filePath);
  if (!fs.existsSync(resolved)) throw new Error(`Footage file not found: ${resolved}`);

  const t0 = Date.now();
  const ffmpeg = await requireFfmpeg();
  const ffprobe = await requireFfprobe();
  const meta = await probeMediaMeta(ffprobe, resolved);
  const maxHighlights = Math.max(1, Math.min(24, input.maxHighlights ?? 12));
  const clipDur = Math.max(4, Math.min(90, input.clipDurationSec ?? 16));
  const minGap = Math.max(2, input.minGapSec ?? Math.max(clipDur * 0.85, 8));
  const bucketSec = 0.5;

  logEvent('info', 'video', 'scan_start', `Fast-scanning ${formatHms(meta.durationSec)} of footage (${path.basename(resolved)})...`);

  // Run audio energy streaming + keyframe scene-cut scan in PARALLEL for max throughput!
  const [audioScan, sceneTimes, whisperAvailable] = await Promise.all([
    meta.hasAudio
      ? scanAudioEnergyStreaming(ffmpeg, resolved, bucketSec)
      : Promise.resolve({ rmsDb: new Float32Array(0), peakDb: new Float32Array(0), totalSec: meta.durationSec }),
    meta.hasVideo && input.scanVideoScenes !== false
      ? scanKeyframeSceneChanges(ffmpeg, resolved, input.sceneThreshold ?? 0.30)
      : Promise.resolve([] as number[]),
    (async () => {
      const py = await resolvePython();
      if (!py) return false;
      const r = await runCommand(py, ['-c', 'import importlib.util as u; print(bool(u.find_spec("faster_whisper") or u.find_spec("whisper")))'], 5000).catch(() => null);
      return Boolean(r?.stdout.includes('True'));
    })(),
  ]);

  const totalSec = Math.max(meta.durationSec, audioScan.totalSec, 1);
  const numBuckets = Math.max(1, Math.ceil(totalSec / bucketSec));

  // Compute baseline median loudness for adaptive spike detection (works for quiet mics AND loud streams!)
  const sortedRms = Array.from(audioScan.rmsDb).filter((v) => v > -70).sort((a, b) => a - b);
  const medianDb = sortedRms.length ? sortedRms[Math.floor(sortedRms.length * 0.5)] : -34;
  const highPctDb = sortedRms.length ? sortedRms[Math.floor(sortedRms.length * 0.90)] : -18;
  let silentBuckets = 0;
  for (let i = 0; i < audioScan.rmsDb.length; i++) {
    if (audioScan.rmsDb[i] < Math.min(-40, medianDb - 14)) silentBuckets++;
  }
  const deadAirRatioPct =
    audioScan.rmsDb.length > 0 ? Math.round((silentBuckets / audioScan.rmsDb.length) * 1000) / 10 : 0;

  // Map keyframe scene changes into 0.5s buckets
  const cutBuckets = new Uint16Array(numBuckets);
  for (const st of sceneTimes) {
    const bi = Math.min(numBuckets - 1, Math.max(0, Math.floor(st / bucketSec)));
    cutBuckets[bi]++;
  }

  // Score every 0.5s bucket combining: loudness above median, sudden jump (laugh/scream/hit!), and scene-cut density
  const rawScores: Array<{ sec: number; score: number; peakDb: number; cuts: number; tags: string[] }> = [];
  for (let i = 0; i < numBuckets; i++) {
    const rms = i < audioScan.rmsDb.length ? audioScan.rmsDb[i] : -60;
    const peak = i < audioScan.peakDb.length ? audioScan.peakDb[i] : -60;
    const prevRms = i > 1 && i - 2 < audioScan.rmsDb.length ? audioScan.rmsDb[i - 2] : rms;
    const jumpDb = rms - prevRms;

    // 4-second local scene cut density
    let cuts = 0;
    for (let j = Math.max(0, i - 4); j <= Math.min(numBuckets - 1, i + 4); j++) cuts += cutBuckets[j];

    let s = 0;
    const tags: string[] = [];
    if (meta.hasAudio) {
      const aboveMedian = Math.max(0, rms - medianDb);
      s += Math.min(45, aboveMedian * 2.8);
      if (rms >= highPctDb) tags.push('high_energy');
      if (jumpDb >= 8) {
        s += Math.min(35, jumpDb * 2.2);
        tags.push('loud_reaction');
      }
      if (peak > -3.5) {
        s += 14;
        tags.push('peak_burst');
      }
    }
    if (cuts > 0) {
      s += Math.min(30, cuts * 9);
      if (cuts >= 2) tags.push('action_cuts');
      else tags.push('scene_change');
    }

    if (s > 10 || !meta.hasAudio) {
      rawScores.push({ sec: i * bucketSec, score: Math.min(100, Math.round(s)), peakDb: Math.round(peak * 10) / 10, cuts, tags });
    }
  }

  // Fallback evenly spaced moments if footage is uniformly silent/static
  if (rawScores.length === 0) {
    for (let k = 0; k < Math.min(maxHighlights, Math.max(1, Math.floor(totalSec / clipDur))); k++) {
      rawScores.push({ sec: ((k + 0.5) / Math.max(1, maxHighlights)) * totalSec, score: 25, peakDb: -40, cuts: 0, tags: ['sample'] });
    }
  }

  // Greedy non-overlapping top-N peak selection
  rawScores.sort((a, b) => b.score - a.score);
  const chosen: typeof rawScores = [];
  for (const cand of rawScores) {
    if (chosen.some((c) => Math.abs(c.sec - cand.sec) < minGap)) continue;
    chosen.push(cand);
    if (chosen.length >= maxHighlights) break;
  }
  chosen.sort((a, b) => a.sec - b.sec);

  const moments: HighlightMoment[] = chosen.map((c, idx) => {
    const startSec = Math.max(0, Math.round((c.sec - clipDur * 0.35) * 10) / 10);
    const endSec = Math.min(totalSec, Math.round((startSec + clipDur) * 10) / 10);
    const reasonParts: string[] = [];
    if (c.tags.includes('loud_reaction')) reasonParts.push('sudden vocal/audio spike');
    if (c.tags.includes('high_energy')) reasonParts.push('top-10% energy window');
    if (c.tags.includes('action_cuts')) reasonParts.push(`${c.cuts} rapid scene cuts`);
    else if (c.tags.includes('scene_change')) reasonParts.push('scene transition');
    if (reasonParts.length === 0) reasonParts.push('notable energy peak');

    const suggestedAction = c.tags.includes('loud_reaction')
      ? 'zoom_punch + funny/shocked reaction emoji + vine_boom or impact_boom'
      : c.tags.includes('action_cuts')
      ? 'fast jump-cut + whoosh + rgb_glitch'
      : 'clean cut + captions + subtle zoom_punch';

    return {
      rank: idx + 1,
      startSec,
      endSec,
      peakSec: Math.round(c.sec * 10) / 10,
      durationSec: Math.round((endSec - startSec) * 10) / 10,
      timecode: `${formatHms(startSec)} - ${formatHms(endSec)}`,
      score: c.score,
      peakDb: c.peakDb,
      sceneCutCount: c.cuts,
      tags: Array.from(new Set(c.tags)),
      reason: reasonParts.join(', '),
      suggestedAction,
    };
  });

  // Optional lossless sub-clip export (-c copy = sub-second per clip!)
  let exportedClipsDir: string | undefined;
  if (input.exportTopClipsDir) {
    exportedClipsDir = path.resolve(input.exportTopClipsDir);
    fs.mkdirSync(exportedClipsDir, { recursive: true });
    for (const m of moments) {
      const dest = path.join(exportedClipsDir, `highlight-${String(m.rank).padStart(2, '0')}-${Math.round(m.startSec)}s.mp4`);
      const cr = await runCommand(
        ffmpeg,
        ['-y', '-ss', String(m.startSec), '-i', resolved, '-t', String(m.durationSec), '-c', 'copy', '-avoid_negative_ts', 'make_zero', dest],
        60_000
      );
      if (cr.code === 0 && fs.existsSync(dest)) m.clipPath = dest;
    }
  }

  // Single-image tiled contact sheet of ALL top moments (lets AI inspect hours of footage in 1 read!)
  let contactSheetPath: string | undefined;
  if (input.createContactSheet !== false && meta.hasVideo && moments.length > 0) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-scan-'));
    try {
      const font = findSystemFont(true);
      const thumbs: string[] = [];
      for (const m of moments.slice(0, 12)) {
        const tp = path.join(tmp, `t${m.rank}.png`);
        const label = `#${m.rank}  ${formatHms(m.peakSec)}  (${m.score})`;
        const vfParts = ['scale=420:236:force_original_aspect_ratio=decrease,pad=420:236:(ow-iw)/2:(oh-ih)/2:color=#09090b'];
        if (font) {
          vfParts.push(
            `drawbox=x=6:y=6:w=220:h=30:color=black@0.78:t=fill,drawtext=fontfile='${escapeFilterPath(font)}':text='${label.replace(/:/g, '\\:')}':fontcolor=white:fontsize=18:x=14:y=13`
          );
        }
        const tr = await runCommand(ffmpeg, ['-y', '-ss', String(m.peakSec), '-i', resolved, '-frames:v', '1', '-vf', vfParts.join(','), tp], 20_000);
        if (tr.code === 0 && fs.existsSync(tp)) thumbs.push(tp);
      }

      if (thumbs.length >= 2) {
        const cols = Math.min(3, thumbs.length);
        const rows = Math.ceil(thumbs.length / cols);
        const fi: string[] = [];
        for (const t of thumbs) fi.push('-i', t);
        const layout = thumbs
          .map((_, i) => {
            const col = i % cols;
            const row = Math.floor(i / cols);
            const x = col === 0 ? '0' : Array.from({ length: col }, () => 'w0').join('+');
            const y = row === 0 ? '0' : Array.from({ length: row }, () => 'h0').join('+');
            return `${x}_${y}`;
          })
          .join('|');
        const outSheet = path.join(getStudioSubdir('frames'), `${path.basename(resolved, path.extname(resolved))}-highlights-${Date.now()}.png`);
        const sr = await runCommand(
          ffmpeg,
          ['-y', ...fi, '-filter_complex', `${thumbs.map((_, i) => `[${i}:v]`).join('')}xstack=inputs=${thumbs.length}:layout=${layout}[s]`, '-map', '[s]', '-frames:v', '1', outSheet],
          30_000
        );
        if (sr.code === 0 && fs.existsSync(outSheet)) contactSheetPath = outSheet;
        void rows;
      } else if (thumbs.length === 1) {
        const outSheet = path.join(getStudioSubdir('frames'), `${path.basename(resolved, path.extname(resolved))}-highlights-${Date.now()}.png`);
        fs.copyFileSync(thumbs[0], outSheet);
        contactSheetPath = outSheet;
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  const scanElapsedSec = Math.round(((Date.now() - t0) / 1000) * 100) / 100;
  const speedup = scanElapsedSec > 0 ? `${Math.round((totalSec / scanElapsedSec) * 10) / 10}x realtime` : 'fast';
  const notes: string[] = [];
  if (!whisperAvailable) {
    notes.push('Whisper STT not installed (scanned using fast audio-energy + keyframe scene-cut detection). Optional: run `pip install faster-whisper` for spoken-word keyword search.');
  }

  logEvent('success', 'video', 'scan_complete', `Scanned ${formatHms(totalSec)} in ${scanElapsedSec}s (${speedup}) -> ${moments.length} top highlights.`, {
    filePath: resolved,
    totalSec,
    scanElapsedSec,
    highlights: moments.length,
  });

  return {
    filePath: resolved,
    totalDurationSec: Math.round(totalSec * 100) / 100,
    totalDurationFormatted: formatHms(totalSec),
    scanElapsedSec,
    speedupVsRealtime: speedup,
    audioBucketsScanned: audioScan.rmsDb.length,
    sceneChangesFound: sceneTimes.length,
    deadAirRatioPct,
    whisperAvailable,
    topMoments: moments,
    contactSheetPath,
    exportedClipsDir,
    notes,
  };
}
