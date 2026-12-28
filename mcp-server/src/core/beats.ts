import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { requireFfmpeg } from './media-bin.js';
import { logEvent } from './store.js';

export interface AudioFrameEnvelope {
  rms: number;   // 0..1
  bass: number;  // 0..1
  mid: number;   // 0..1
  high: number;  // 0..1
  isBeat: boolean;
}

export interface AudioBeatAnalysis {
  filePath: string;
  durationSec: number;
  fps: number;
  estimatedBpm: number;
  beatTimesSec: number[];
  strongDropsSec: number[];
  frames: AudioFrameEnvelope[];
}

const SAMPLE_RATE = 22050;

function decodeMonoFloatPcm(ffmpeg: string, filePath: string, maxSec = 300): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', filePath,
      '-t', String(maxSec),
      '-vn',
      '-ac', '1',
      '-ar', String(SAMPLE_RATE),
      '-f', 'f32le',
      'pipe:1',
    ];
    const proc = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let stderr = '';
    proc.stdout.on('data', (c: Buffer) => chunks.push(c));
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0 && chunks.length === 0) {
        reject(new Error(`FFmpeg audio decode failed: ${stderr.slice(-500)}`));
        return;
      }
      const raw = Buffer.concat(chunks);
      const sampleCount = Math.floor(raw.byteLength / 4);
      const samples = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        samples[i] = raw.readFloatLE(i * 4);
      }
      resolve(samples);
    });
  });
}

export async function analyzeAudioBeats(
  filePath: string,
  options?: { fps?: number; maxDurationSec?: number; beatSensitivity?: number }
): Promise<AudioBeatAnalysis> {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Audio/video file not found: ${resolved}`);
  }
  const ffmpeg = await requireFfmpeg();
  const fps = Math.max(10, Math.min(60, Math.round(options?.fps ?? 30)));
  const sensitivity = Math.max(0.6, Math.min(2.2, options?.beatSensitivity ?? 1.25));
  const samples = await decodeMonoFloatPcm(ffmpeg, resolved, options?.maxDurationSec ?? 240);

  if (samples.length === 0) {
    throw new Error(`No decodable audio stream found in: ${resolved}`);
  }

  const durationSec = samples.length / SAMPLE_RATE;
  const hop = Math.max(1, Math.floor(SAMPLE_RATE / fps));
  const frameCount = Math.max(1, Math.ceil(samples.length / hop));

  // Simple 1-pole band splitter: bass (<180Hz), high (>2.2kHz), mid = remainder
  const alphaBass = 1 - Math.exp((-2 * Math.PI * 180) / SAMPLE_RATE);
  const alphaMidTop = 1 - Math.exp((-2 * Math.PI * 2200) / SAMPLE_RATE);

  const rawRms = new Float32Array(frameCount);
  const rawBass = new Float32Array(frameCount);
  const rawMid = new Float32Array(frameCount);
  const rawHigh = new Float32Array(frameCount);

  let lpBass = 0;
  let lpMidTop = 0;

  for (let f = 0; f < frameCount; f++) {
    const start = f * hop;
    const end = Math.min(samples.length, start + hop);
    let sAll = 0;
    let sBass = 0;
    let sMid = 0;
    let sHigh = 0;
    const count = Math.max(1, end - start);

    for (let i = start; i < end; i++) {
      const x = samples[i];
      lpBass += alphaBass * (x - lpBass);
      lpMidTop += alphaMidTop * (x - lpMidTop);
      const b = lpBass;
      const m = lpMidTop - lpBass;
      const h = x - lpMidTop;
      sAll += x * x;
      sBass += b * b;
      sMid += m * m;
      sHigh += h * h;
    }

    rawRms[f] = Math.sqrt(sAll / count);
    rawBass[f] = Math.sqrt(sBass / count);
    rawMid[f] = Math.sqrt(sMid / count);
    rawHigh[f] = Math.sqrt(sHigh / count);
  }

  // Normalize bands to [0, 1] using 98th-percentile-like peak clamping so one clip doesn't squash the rest
  const norm = (arr: Float32Array): number[] => {
    const sorted = Array.from(arr).sort((a, b) => a - b);
    const p98 = sorted[Math.floor(sorted.length * 0.98)] || sorted[sorted.length - 1] || 1e-6;
    const denom = Math.max(p98, 1e-5);
    return Array.from(arr, (v) => Math.max(0, Math.min(1, v / denom)));
  };

  const nRms = norm(rawRms);
  const nBass = norm(rawBass);
  const nMid = norm(rawMid);
  const nHigh = norm(rawHigh);

  // Onset flux weighted toward kick/bass + overall transient punch
  const flux = new Array<number>(frameCount).fill(0);
  for (let f = 1; f < frameCount; f++) {
    const dBass = Math.max(0, nBass[f] - nBass[f - 1]);
    const dRms = Math.max(0, nRms[f] - nRms[f - 1]);
    flux[f] = dBass * 0.72 + dRms * 0.28;
  }

  const winHalf = Math.max(4, Math.round(fps * 0.45));
  const minGapFrames = Math.max(3, Math.round(fps * 0.24)); // <= 250 BPM max
  const beatTimesSec: number[] = [];
  const strongDropsSec: number[] = [];
  const beatFlags = new Array<boolean>(frameCount).fill(false);

  let lastBeatFrame = -minGapFrames;
  for (let f = 1; f < frameCount - 1; f++) {
    const lo = Math.max(0, f - winHalf);
    const hi = Math.min(frameCount, f + winHalf + 1);
    let mean = 0;
    for (let j = lo; j < hi; j++) mean += flux[j];
    mean /= hi - lo;
    const threshold = Math.max(0.08, mean * sensitivity + 0.045);

    if (
      flux[f] > threshold &&
      flux[f] >= flux[f - 1] &&
      flux[f] >= flux[f + 1] &&
      f - lastBeatFrame >= minGapFrames
    ) {
      beatFlags[f] = true;
      lastBeatFrame = f;
      const t = Math.round((f / fps) * 1000) / 1000;
      beatTimesSec.push(t);
      if (nBass[f] > 0.72 && nRms[f] > 0.65) {
        strongDropsSec.push(t);
      }
    }
  }

  // Estimate BPM via inter-onset histogram folding into 70..180 BPM range
  const bins = new Map<number, number>();
  for (let i = 1; i < beatTimesSec.length; i++) {
    const dt = beatTimesSec[i] - beatTimesSec[i - 1];
    if (dt < 0.2 || dt > 1.5) continue;
    let bpm = 60 / dt;
    while (bpm < 70) bpm *= 2;
    while (bpm > 180) bpm /= 2;
    const bucket = Math.round(bpm / 2) * 2;
    bins.set(bucket, (bins.get(bucket) ?? 0) + 1);
  }
  let estimatedBpm = 120;
  let bestCount = -1;
  for (const [bpm, count] of bins.entries()) {
    if (count > bestCount) {
      bestCount = count;
      estimatedBpm = bpm;
    }
  }

  const frames: AudioFrameEnvelope[] = [];
  for (let f = 0; f < frameCount; f++) {
    frames.push({
      rms: Math.round(nRms[f] * 1000) / 1000,
      bass: Math.round(nBass[f] * 1000) / 1000,
      mid: Math.round(nMid[f] * 1000) / 1000,
      high: Math.round(nHigh[f] * 1000) / 1000,
      isBeat: beatFlags[f],
    });
  }

  logEvent(
    'success',
    'audio',
    'beats_analyzed',
    `Analyzed ${path.basename(resolved)}: ${durationSec.toFixed(1)}s, ~${estimatedBpm} BPM, ${beatTimesSec.length} beat(s), ${strongDropsSec.length} drop(s).`,
    { filePath: resolved, estimatedBpm, beatCount: beatTimesSec.length }
  );

  return {
    filePath: resolved,
    durationSec: Math.round(durationSec * 100) / 100,
    fps,
    estimatedBpm,
    beatTimesSec,
    strongDropsSec,
    frames,
  };
}
