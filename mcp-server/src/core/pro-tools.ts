import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WordTimestamp } from './audio.js';
import {
  detectHardwareEncoder,
  getStudioSubdir,
  requireFfmpeg,
  resolvePython,
  runCommand,
  safeFileName,
} from './media-bin.js';
import { logEvent } from './store.js';
import { inspectVideo, type VideoInspection } from './video.js';

export interface RunCustomFfmpegInput {
  args: string[];
  outputPath?: string;
  timeoutSec?: number;
}

/**
 * Unlimited, shell-safe FFmpeg power tool: executes any custom FFmpeg filtergraph,
 * LUT, optical-flow, multi-input composite, codec transcode, or batch audio/video pipeline
 * directly via array arguments (zero shell injection) using YouAndTik's bundled FFmpeg.
 */
export async function runCustomFfmpeg(input: RunCustomFfmpegInput): Promise<{
  ok: boolean;
  exitCode: number;
  elapsedSec: number;
  outputPath?: string;
  hardwareEncoder: string;
  inspection?: VideoInspection;
  stderrTail: string;
}> {
  if (!Array.isArray(input.args) || input.args.length === 0) {
    throw new Error('Provide non-empty FFmpeg "args" array (e.g. ["-y", "-i", "in.mp4", "-vf", "...", "out.mp4"]).');
  }
  const ffmpeg = await requireFfmpeg();
  const hw = await detectHardwareEncoder();
  const timeoutMs = Math.max(5, Math.min(900, Math.round(input.timeoutSec ?? 240))) * 1000;

  // Ensure output directory exists if outputPath or trailing file path is provided
  const inferredOut = input.outputPath
    ? path.resolve(input.outputPath)
    : (() => {
        const last = input.args[input.args.length - 1];
        if (last && !last.startsWith('-') && last !== '-' && last !== 'pipe:1' && /\.[a-z0-9]{2,5}$/i.test(last)) {
          return path.resolve(last);
        }
        return undefined;
      })();
  if (inferredOut) {
    fs.mkdirSync(path.dirname(inferredOut), { recursive: true });
  }

  const t0 = Date.now();
  logEvent('info', 'video', 'ffmpeg_custom_start', `Running custom FFmpeg (${input.args.length} args)...`, {
    outputPath: inferredOut,
  });

  const res = await runCommand(ffmpeg, input.args, timeoutMs);
  const elapsedSec = Math.round(((Date.now() - t0) / 1000) * 100) / 100;
  if (res.code !== 0) {
    throw new Error(`FFmpeg exited with code ${res.code}: ${res.stderr.slice(-1200)}`);
  }

  let inspection: VideoInspection | undefined;
  if (inferredOut && fs.existsSync(inferredOut) && /\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(inferredOut)) {
    try {
      inspection = await inspectVideo(inferredOut);
    } catch {
      // non-video or partial container
    }
  }

  logEvent('success', 'video', 'ffmpeg_custom_done', `Custom FFmpeg finished in ${elapsedSec}s${inferredOut ? ` -> ${path.basename(inferredOut)}` : ''}.`);
  return {
    ok: true,
    exitCode: res.code,
    elapsedSec,
    outputPath: inferredOut && fs.existsSync(inferredOut) ? inferredOut : undefined,
    hardwareEncoder: hw,
    inspection,
    stderrTail: res.stderr.slice(-600),
  };
}

function formatSrtTs(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const h = Math.floor(clamped / 3600000);
  const m = Math.floor((clamped % 3600000) / 60000);
  const s = Math.floor((clamped % 60000) / 1000);
  const rem = clamped % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(rem).padStart(3, '0')}`;
}

function writeSrtFromWords(words: WordTimestamp[], srtPath: string): void {
  const chunks: Array<{ startMs: number; endMs: number; text: string }> = [];
  for (let i = 0; i < words.length; i += 6) {
    const slice = words.slice(i, i + 6);
    if (!slice.length) continue;
    chunks.push({
      startMs: slice[0].startMs,
      endMs: slice[slice.length - 1].endMs,
      text: slice.map((w) => w.text).join(' '),
    });
  }
  const body = chunks
    .map((c, idx) => `${idx + 1}\n${formatSrtTs(c.startMs)} --> ${formatSrtTs(c.endMs)}\n${c.text}`)
    .join('\n\n');
  fs.writeFileSync(srtPath, `${body}\n`, 'utf8');
}

export interface TranscribeAudioInput {
  filePath: string;
  language?: string;
  model?: string; // e.g. 'base', 'small', 'medium' for local whisper
  engine?: 'auto' | 'faster-whisper' | 'whisper' | 'openai';
  outputFileName?: string;
}

/**
 * Word-level speech-to-text transcription for ANY existing video or audio file.
 * Supports local faster-whisper, local openai-whisper, or OpenAI Whisper API (OPENAI_API_KEY).
 * Saves .words.json (ready for edit_video captions) and .srt!
 */
export async function transcribeAudioFile(input: TranscribeAudioInput): Promise<{
  text: string;
  engineUsed: 'faster-whisper' | 'whisper' | 'openai';
  wordCount: number;
  transcriptPath: string;
  srtPath: string;
  words: WordTimestamp[];
}> {
  const src = path.resolve(input.filePath);
  if (!fs.existsSync(src)) throw new Error(`Audio/video file not found: ${src}`);

  const ffmpeg = await requireFfmpeg();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-transcribe-'));
  const wavPath = path.join(tmpDir, 'speech.wav');
  const mp3Path = path.join(tmpDir, 'speech.mp3');

  try {
    const extRes = await runCommand(
      ffmpeg,
      ['-y', '-i', src, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath],
      180_000
    );
    if (extRes.code !== 0 || !fs.existsSync(wavPath)) {
      throw new Error(`Failed extracting speech audio: ${extRes.stderr.slice(-500)}`);
    }

    const pref = input.engine ?? 'auto';
    const py = await resolvePython();
    const openAiKey = (process.env.OPENAI_API_KEY || '').trim();
    let words: WordTimestamp[] = [];
    let fullText = '';
    let engineUsed: 'faster-whisper' | 'whisper' | 'openai' | null = null;

    // 1. Local faster-whisper (fast CTranslate2 local word timestamps)
    if (py && (pref === 'auto' || pref === 'faster-whisper')) {
      const probe = await runCommand(py, ['-c', 'import faster_whisper'], 5000).catch(() => ({ code: 1, stdout: '', stderr: '' }));
      if (probe.code === 0) {
        const pyScript = path.join(tmpDir, 'fw.py');
        fs.writeFileSync(
          pyScript,
          [
            'import json, sys',
            'from faster_whisper import WhisperModel',
            'wav, model_name, lang = sys.argv[1], sys.argv[2], sys.argv[3]',
            'm = WhisperModel(model_name, device="auto", compute_type="int8")',
            'segs, _ = m.transcribe(wav, language=lang or None, word_timestamps=True)',
            'words = []',
            'texts = []',
            'for seg in segs:',
            '  texts.append(seg.text.strip())',
            '  for w in (seg.words or []):',
            '    t = w.word.strip()',
            '    if t: words.append({"text": t, "startMs": int(round(w.start*1000)), "endMs": int(round(w.end*1000))})',
            'print(json.dumps({"text": " ".join(texts).strip(), "words": words}))',
          ].join('\n'),
          'utf8'
        );
        const r = await runCommand(py, [pyScript, wavPath, input.model || 'base', input.language || ''], 600_000);
        if (r.code === 0) {
          const parsed = JSON.parse(r.stdout.trim()) as { text: string; words: WordTimestamp[] };
          fullText = parsed.text;
          words = parsed.words;
          engineUsed = 'faster-whisper';
        } else if (pref === 'faster-whisper') {
          throw new Error(`faster-whisper failed: ${r.stderr.slice(-500)}`);
        }
      } else if (pref === 'faster-whisper') {
        throw new Error('Python package faster-whisper is not installed. Run: pip install faster-whisper');
      }
    }

    // 2. Local openai-whisper Python package
    if (!engineUsed && py && (pref === 'auto' || pref === 'whisper')) {
      const probe = await runCommand(py, ['-c', 'import whisper'], 5000).catch(() => ({ code: 1, stdout: '', stderr: '' }));
      if (probe.code === 0) {
        const pyScript = path.join(tmpDir, 'ow.py');
        fs.writeFileSync(
          pyScript,
          [
            'import json, sys, whisper',
            'wav, model_name, lang = sys.argv[1], sys.argv[2], sys.argv[3]',
            'm = whisper.load_model(model_name)',
            'res = m.transcribe(wav, language=lang or None, word_timestamps=True)',
            'words = []',
            'for seg in res.get("segments", []):',
            '  for w in seg.get("words", []):',
            '    t = str(w.get("word", "")).strip()',
            '    if t: words.append({"text": t, "startMs": int(round(w["start"]*1000)), "endMs": int(round(w["end"]*1000))})',
            'print(json.dumps({"text": str(res.get("text", "")).strip(), "words": words}))',
          ].join('\n'),
          'utf8'
        );
        const r = await runCommand(py, [pyScript, wavPath, input.model || 'base', input.language || ''], 600_000);
        if (r.code === 0) {
          const parsed = JSON.parse(r.stdout.trim()) as { text: string; words: WordTimestamp[] };
          fullText = parsed.text;
          words = parsed.words;
          engineUsed = 'whisper';
        } else if (pref === 'whisper') {
          throw new Error(`whisper failed: ${r.stderr.slice(-500)}`);
        }
      } else if (pref === 'whisper') {
        throw new Error('Python package openai-whisper is not installed. Run: pip install openai-whisper');
      }
    }

    // 3. OpenAI Whisper API (when OPENAI_API_KEY is configured in .env)
    if (!engineUsed && (pref === 'auto' || pref === 'openai')) {
      if (!openAiKey) {
        throw new Error(
          'No speech-to-text engine found. Install local faster-whisper (`pip install faster-whisper`) OR set OPENAI_API_KEY in .env.'
        );
      }
      // Compress to 64kbps mono MP3 to stay comfortably under OpenAI's 25MB upload limit
      await runCommand(ffmpeg, ['-y', '-i', wavPath, '-c:a', 'libmp3lame', '-b:a', '64k', mp3Path], 120_000);
      const form = new FormData();
      form.append('file', new Blob([fs.readFileSync(mp3Path)], { type: 'audio/mpeg' }), 'speech.mp3');
      form.append('model', 'whisper-1');
      form.append('response_format', 'verbose_json');
      form.append('timestamp_granularities[]', 'word');
      if (input.language) form.append('language', input.language);

      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${openAiKey}` },
        body: form,
      });
      if (!res.ok) {
        throw new Error(`OpenAI Whisper API failed (HTTP ${res.status}): ${(await res.text()).slice(0, 300)}`);
      }
      const data = (await res.json()) as {
        text?: string;
        words?: Array<{ word: string; start: number; end: number }>;
      };
      fullText = (data.text || '').trim();
      words = (data.words || []).map((w) => ({
        text: w.word.trim(),
        startMs: Math.round(w.start * 1000),
        endMs: Math.round(w.end * 1000),
      }));
      engineUsed = 'openai';
    }

    if (!engineUsed) {
      throw new Error('Transcription failed: no available engine.');
    }

    const outDir = getStudioSubdir('audio');
    const stem = safeFileName(input.outputFileName || `transcript-${path.basename(src, path.extname(src))}-${Date.now()}`, '.words.json').replace(/\.words\.json$/i, '');
    const transcriptPath = path.join(outDir, `${stem}.words.json`);
    const srtPath = path.join(outDir, `${stem}.srt`);
    fs.writeFileSync(transcriptPath, JSON.stringify(words, null, 2), 'utf8');
    writeSrtFromWords(words, srtPath);

    logEvent('success', 'audio', 'transcribed', `Transcribed ${path.basename(src)} (${words.length} words via ${engineUsed}).`, {
      transcriptPath,
      srtPath,
    });
    return { text: fullText, engineUsed, wordCount: words.length, transcriptPath, srtPath, words };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
