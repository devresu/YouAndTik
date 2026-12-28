import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getStudioSubdir, requireFfmpeg, runCommand, safeFileName } from './media-bin.js';
import { logEvent } from './store.js';

export interface CaptureDevice {
  name: string;
  kind: 'video' | 'audio';
  alternativeName?: string;
}

export async function listCaptureDevices(): Promise<{
  videoDevices: CaptureDevice[];
  audioDevices: CaptureDevice[];
  screenCaptureAvailable: boolean;
  desktopResolution?: { width: number; height: number };
}> {
  const ffmpeg = await requireFfmpeg();
  const r = await runCommand(ffmpeg, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], 10_000);
  const videoDevices: CaptureDevice[] = [];
  const audioDevices: CaptureDevice[] = [];
  let lastAdded: CaptureDevice | undefined;

  for (const line of r.stderr.split(/\r?\n/)) {
    const devMatch = line.match(/"([^"]+)"\s+\((video|audio)\)/i);
    if (devMatch) {
      const dev: CaptureDevice = {
        name: devMatch[1],
        kind: devMatch[2].toLowerCase() === 'video' ? 'video' : 'audio',
      };
      if (dev.kind === 'video') videoDevices.push(dev);
      else audioDevices.push(dev);
      lastAdded = dev;
      continue;
    }
    const altMatch = line.match(/Alternative name\s+"([^"]+)"/i);
    if (altMatch && lastAdded) {
      lastAdded.alternativeName = altMatch[1];
    }
  }

  let desktopResolution: { width: number; height: number } | undefined;
  if (process.platform === 'win32') {
    try {
      const ps = `Add-Type -AssemblyName System.Windows.Forms; $b = [System.Windows.Forms.SystemInformation]::VirtualScreen; Write-Output ($b.Width.ToString() + 'x' + $b.Height.ToString())`;
      const sr = await runCommand('powershell', ['-NoProfile', '-Command', ps], 6000);
      const sm = sr.stdout.trim().match(/^(\d+)x(\d+)$/);
      if (sm) desktopResolution = { width: Number(sm[1]), height: Number(sm[2]) };
    } catch {
      // optional metadata
    }
  }

  return {
    videoDevices,
    audioDevices,
    screenCaptureAvailable: process.platform === 'win32',
    desktopResolution,
  };
}

export interface ActiveRecording {
  id: string;
  outputPath: string;
  mode: string;
  startedAt: number;
  proc: ChildProcess;
  stderrTail: string;
  donePromise: Promise<void>;
  finished: boolean;
  exitCode: number | null;
}

const activeRecordings = new Map<string, ActiveRecording>();

export interface StartRecordingInput {
  mode: 'screen' | 'screen_with_audio' | 'screen_webcam_pip' | 'camera' | 'audio_only';
  outputFileName?: string;
  outputPath?: string;
  durationSec?: number; // If provided, auto-stops and returns when complete
  fps?: number;
  audioDevice?: string; // Exact dshow audio device name (auto-picks first if omitted)
  videoDevice?: string; // Exact dshow video device name (auto-picks first if omitted)
  windowTitle?: string; // Optional Windows window title to capture instead of full desktop
  region?: { x: number; y: number; width: number; height: number };
  pipCorner?: 'bottom_right' | 'bottom_left' | 'top_right' | 'top_left';
  pipWidthPx?: number;
  showCursor?: boolean;
}

export async function startOrRecordCapture(input: StartRecordingInput): Promise<{
  recordingId: string;
  status: 'recording' | 'completed';
  outputPath: string;
  durationSec?: number;
  fileSizeBytes?: number;
  devicesUsed: { video?: string; audio?: string };
}> {
  const ffmpeg = await requireFfmpeg();
  const devices = await listCaptureDevices();

  const needsMic =
    input.mode === 'screen_with_audio' ||
    input.mode === 'audio_only' ||
    ((input.mode === 'camera' || input.mode === 'screen_webcam_pip') &&
      Boolean(input.audioDevice || devices.audioDevices.length > 0));
  const needsCam = input.mode === 'camera' || input.mode === 'screen_webcam_pip';
  const needsScreen =
    input.mode === 'screen' || input.mode === 'screen_with_audio' || input.mode === 'screen_webcam_pip';

  const audioDevice = needsMic
    ? input.audioDevice || devices.audioDevices[0]?.name
    : undefined;
  const videoDevice = needsCam
    ? input.videoDevice || devices.videoDevices[0]?.name
    : undefined;

  if (needsMic && !audioDevice) {
    throw new Error('No microphone/audio capture device found. Run list_capture_devices to inspect.');
  }
  if (needsCam && !videoDevice) {
    throw new Error('No camera/video capture device found. Run list_capture_devices to inspect.');
  }
  if (needsScreen && process.platform !== 'win32') {
    throw new Error('Screen recording via gdigrab currently requires Windows.');
  }

  const outDir = getStudioSubdir('recordings');
  const ext = input.mode === 'audio_only' ? '.m4a' : '.mp4';
  const fileName = safeFileName(input.outputFileName || `rec-${input.mode}-${Date.now()}${ext}`, ext);
  const outputPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const fps = Math.max(10, Math.min(60, Math.round(input.fps ?? 30)));
  const args: string[] = ['-y', '-hide_banner'];

  if (needsScreen) {
    args.push('-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', input.showCursor === false ? '0' : '1');
    if (input.region) {
      const rw = Math.max(64, input.region.width - (input.region.width % 2));
      const rh = Math.max(64, input.region.height - (input.region.height % 2));
      args.push(
        '-offset_x', String(Math.max(0, input.region.x)),
        '-offset_y', String(Math.max(0, input.region.y)),
        '-video_size', `${rw}x${rh}`
      );
    }
    args.push('-i', input.windowTitle ? `title=${input.windowTitle}` : 'desktop');
  }

  if (needsCam && videoDevice) {
    args.push('-f', 'dshow', '-framerate', String(Math.min(30, fps)), '-i', `video=${videoDevice}`);
  }

  if (needsMic && audioDevice) {
    args.push('-f', 'dshow', '-i', `audio=${audioDevice}`);
  }

  if (input.durationSec && input.durationSec > 0) {
    args.push('-t', String(input.durationSec));
  }

  if (input.mode === 'screen_webcam_pip') {
    const pipW = Math.max(160, Math.min(640, Math.round(input.pipWidthPx ?? 300)));
    const margin = 28;
    const pos =
      input.pipCorner === 'top_left'
        ? `${margin}:${margin}`
        : input.pipCorner === 'top_right'
        ? `W-w-${margin}:${margin}`
        : input.pipCorner === 'bottom_left'
        ? `${margin}:H-h-${margin}`
        : `W-w-${margin}:H-h-${margin}`;
    args.push(
      '-filter_complex',
      `[0:v]scale=trunc(iw/2)*2:trunc(ih/2)*2[bg];[1:v]scale=${pipW}:-2[cam];[bg][cam]overlay=${pos},format=yuv420p[outv]`,
      '-map', '[outv]'
    );
    if (needsMic) {
      args.push('-map', '2:a:0', '-c:a', 'aac', '-b:a', '128k');
    }
    args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-movflags', '+faststart');
  } else if (input.mode === 'audio_only') {
    args.push('-c:a', 'aac', '-b:a', '160k');
  } else {
    args.push(
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '22',
      '-movflags', '+faststart'
    );
    if (needsMic) {
      args.push('-c:a', 'aac', '-b:a', '128k');
    }
  }

  args.push(outputPath);

  const id = `rec_${crypto.randomUUID().slice(0, 8)}`;
  const proc = spawn(ffmpeg, args, {
    stdio: ['pipe', 'ignore', 'pipe'],
    windowsHide: true,
  });

  const rec: ActiveRecording = {
    id,
    outputPath,
    mode: input.mode,
    startedAt: Date.now(),
    proc,
    stderrTail: '',
    finished: false,
    exitCode: null,
    donePromise: Promise.resolve(),
  };

  rec.donePromise = new Promise<void>((resolve) => {
    proc.stderr?.on('data', (d: Buffer) => {
      rec.stderrTail = (rec.stderrTail + d.toString()).slice(-1800);
    });
    proc.on('close', (code) => {
      rec.finished = true;
      rec.exitCode = code;
      resolve();
    });
    proc.on('error', (err) => {
      rec.stderrTail += `\n${err.message}`;
      rec.finished = true;
      rec.exitCode = -1;
      resolve();
    });
  });

  activeRecordings.set(id, rec);

  logEvent('info', 'record', 'record_started', `Started ${input.mode} recording -> ${path.basename(outputPath)}${input.durationSec ? ` (${input.durationSec}s)` : ''}`, {
    recordingId: id,
    mode: input.mode,
    videoDevice,
    audioDevice,
  });

  // If fixed duration requested, wait cleanly for FFmpeg to finish and return the ready file.
  if (input.durationSec && input.durationSec > 0) {
    const waitMs = Math.max(20_000, input.durationSec * 1000 + 25_000);
    await Promise.race([
      rec.donePromise,
      new Promise<void>((resolve) =>
        setTimeout(() => {
          try {
            rec.proc.stdin?.write('q\n');
          } catch {
            // ignore
          }
          resolve();
        }, waitMs)
      ),
    ]);
    await rec.donePromise;
    activeRecordings.delete(id);

    if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
      throw new Error(`Recording failed: ${rec.stderrTail.slice(-600)}`);
    }
    const size = fs.statSync(outputPath).size;
    logEvent('success', 'record', 'record_complete', `Finished recording ${path.basename(outputPath)} (${(size / (1024 * 1024)).toFixed(2)} MB).`, {
      recordingId: id,
      outputPath,
      fileSizeBytes: size,
    });
    return {
      recordingId: id,
      status: 'completed',
      outputPath,
      durationSec: input.durationSec,
      fileSizeBytes: size,
      devicesUsed: { video: videoDevice, audio: audioDevice },
    };
  }

  return {
    recordingId: id,
    status: 'recording',
    outputPath,
    devicesUsed: { video: videoDevice, audio: audioDevice },
  };
}

export async function stopRecording(recordingId?: string): Promise<{
  recordingId: string;
  outputPath: string;
  durationSec: number;
  fileSizeBytes: number;
}> {
  const id = recordingId || Array.from(activeRecordings.keys()).pop();
  if (!id) throw new Error('No active recording found.');
  const rec = activeRecordings.get(id);
  if (!rec) throw new Error(`Recording "${id}" is not active.`);

  if (!rec.finished) {
    try {
      rec.proc.stdin?.write('q\n');
      rec.proc.stdin?.end();
    } catch {
      rec.proc.kill('SIGINT');
    }
    const safety = setTimeout(() => {
      if (!rec.finished) {
        try {
          rec.proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 10_000);
    await rec.donePromise;
    clearTimeout(safety);
  }
  activeRecordings.delete(id);

  if (!fs.existsSync(rec.outputPath) || fs.statSync(rec.outputPath).size === 0) {
    throw new Error(`Recording produced no file: ${rec.stderrTail.slice(-600)}`);
  }

  const size = fs.statSync(rec.outputPath).size;
  const elapsed = Math.round(((Date.now() - rec.startedAt) / 1000) * 10) / 10;
  logEvent('success', 'record', 'record_stopped', `Saved recording ${path.basename(rec.outputPath)} (${elapsed}s, ${(size / (1024 * 1024)).toFixed(2)} MB).`, {
    recordingId: id,
    outputPath: rec.outputPath,
  });

  return {
    recordingId: id,
    outputPath: rec.outputPath,
    durationSec: elapsed,
    fileSizeBytes: size,
  };
}

export function getRecordingStatus() {
  return Array.from(activeRecordings.values()).map((r) => ({
    recordingId: r.id,
    mode: r.mode,
    outputPath: r.outputPath,
    elapsedSec: Math.round(((Date.now() - r.startedAt) / 1000) * 10) / 10,
    fileSizeBytes: fs.existsSync(r.outputPath) ? fs.statSync(r.outputPath).size : 0,
    finished: r.finished,
  }));
}

export interface SilenceDetectionResult {
  filePath: string;
  totalDurationSec: number;
  silentSegments: Array<{ startSec: number; endSec: number; durationSec: number }>;
  speechSegments: Array<{ startSec: number; endSec: number; durationSec: number }>;
  silenceRemovedSec: number;
}

export async function detectSilence(
  filePath: string,
  thresholdDb = -32,
  minSilenceSec = 0.45,
  paddingSec = 0.08
): Promise<SilenceDetectionResult> {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) throw new Error(`File not found: ${resolved}`);
  const ffmpeg = await requireFfmpeg();

  const res = await runCommand(
    ffmpeg,
    [
      '-i', resolved,
      '-af', `silencedetect=noise=${thresholdDb}dB:d=${minSilenceSec}`,
      '-f', 'null',
      '-',
    ],
    120_000
  );

  const durMatch = res.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const totalDurationSec = durMatch
    ? Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])
    : 0;

  const silentSegments: Array<{ startSec: number; endSec: number; durationSec: number }> = [];
  let pendingStart: number | null = null;
  for (const line of res.stderr.split(/\r?\n/)) {
    const startM = line.match(/silence_start:\s*([0-9.]+)/);
    if (startM) {
      pendingStart = Number(startM[1]);
      continue;
    }
    const endM = line.match(/silence_end:\s*([0-9.]+)/);
    if (endM && pendingStart !== null) {
      const end = Number(endM[1]);
      silentSegments.push({
        startSec: round2(pendingStart),
        endSec: round2(end),
        durationSec: round2(end - pendingStart),
      });
      pendingStart = null;
    }
  }
  if (pendingStart !== null && totalDurationSec > pendingStart) {
    silentSegments.push({
      startSec: round2(pendingStart),
      endSec: round2(totalDurationSec),
      durationSec: round2(totalDurationSec - pendingStart),
    });
  }

  // Invert into speech keep-segments with natural padding so consonants aren't clipped
  const speechSegments: Array<{ startSec: number; endSec: number; durationSec: number }> = [];
  let cursor = 0;
  for (const s of silentSegments) {
    const segStart = Math.max(0, cursor - (cursor > 0 ? paddingSec : 0));
    const segEnd = Math.min(totalDurationSec, s.startSec + paddingSec);
    if (segEnd - segStart > 0.12) {
      speechSegments.push({
        startSec: round2(segStart),
        endSec: round2(segEnd),
        durationSec: round2(segEnd - segStart),
      });
    }
    cursor = s.endSec;
  }
  if (totalDurationSec - cursor > 0.12) {
    const segStart = Math.max(0, cursor - (cursor > 0 ? paddingSec : 0));
    speechSegments.push({
      startSec: round2(segStart),
      endSec: round2(totalDurationSec),
      durationSec: round2(totalDurationSec - segStart),
    });
  }

  // Merge any overlapping or back-to-back speech segments caused by padding
  const mergedSpeech: Array<{ startSec: number; endSec: number; durationSec: number }> = [];
  for (const seg of speechSegments) {
    const prev = mergedSpeech[mergedSpeech.length - 1];
    if (prev && seg.startSec <= prev.endSec + 0.02) {
      prev.endSec = round2(Math.max(prev.endSec, seg.endSec));
      prev.durationSec = round2(prev.endSec - prev.startSec);
    } else {
      mergedSpeech.push({ ...seg });
    }
  }

  const keptTotal = mergedSpeech.reduce((acc, s) => acc + s.durationSec, 0);
  return {
    filePath: resolved,
    totalDurationSec: round2(totalDurationSec),
    silentSegments,
    speechSegments: mergedSpeech,
    silenceRemovedSec: round2(Math.max(0, totalDurationSec - keptTotal)),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
