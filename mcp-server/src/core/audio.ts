import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getStudioSubdir, requireFfmpeg, resolvePython, runCommand, safeFileName } from './media-bin.js';
import { logEvent } from './store.js';

export interface WordTimestamp {
  text: string;
  startMs: number;
  endMs: number;
}

export interface VoiceInfo {
  shortName: string;
  gender: string;
  locale: string;
  source: 'edge-tts' | 'windows-sapi';
}

export const RECOMMENDED_VOICES: Array<{ shortName: string; style: string; gender: string }> = [
  { shortName: 'en-US-BrianNeural', style: 'Warm, punchy, most natural creator host (default)', gender: 'Male' },
  { shortName: 'en-US-AvaNeural', style: 'Expressive, crisp narrator (great for Shorts/TikTok)', gender: 'Female' },
  { shortName: 'en-US-EmmaNeural', style: 'Friendly, modern conversational storyteller', gender: 'Female' },
  { shortName: 'en-US-ChristopherNeural', style: 'Rich, calm cinematic narrator', gender: 'Male' },
  { shortName: 'en-US-GuyNeural', style: 'Energetic documentary / commentary voice', gender: 'Male' },
  { shortName: 'en-US-AriaNeural', style: 'Polished brand / product launch voice', gender: 'Female' },
  { shortName: 'en-US-SteffanNeural', style: 'Smooth upbeat commercial announcer', gender: 'Male' },
  { shortName: 'en-GB-RyanNeural', style: 'British crisp commentary', gender: 'Male' },
  { shortName: 'en-GB-SoniaNeural', style: 'British warm narrator', gender: 'Female' },
];

export async function listVoices(localeFilter?: string): Promise<{
  edgeTtsAvailable: boolean;
  recommended: typeof RECOMMENDED_VOICES;
  voices: VoiceInfo[];
}> {
  const python = await resolvePython();
  if (python) {
    const script = [
      'import asyncio, json, edge_tts',
      'async def main():',
      '  vs = await edge_tts.list_voices()',
      `  loc = ${JSON.stringify((localeFilter ?? '').toLowerCase())}`,
      '  out = []',
      '  for v in vs:',
      '    if loc and not v.get("Locale","").lower().startswith(loc): continue',
      '    out.append({"shortName": v["ShortName"], "gender": v.get("Gender",""), "locale": v.get("Locale",""), "source": "edge-tts"})',
      '  print(json.dumps(out[:120]))',
      'asyncio.run(main())',
    ].join('\n');
    try {
      const r = await runCommand(python, ['-c', script], 20_000);
      if (r.code === 0 && r.stdout.trim()) {
        const voices = JSON.parse(r.stdout.trim()) as VoiceInfo[];
        return { edgeTtsAvailable: true, recommended: RECOMMENDED_VOICES, voices };
      }
    } catch {
      // fall through to Windows SAPI
    }
  }

  const sapiVoices: VoiceInfo[] = [];
  if (process.platform === 'win32') {
    try {
      const ps = `Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() | ForEach-Object { $_.VoiceInfo.Name + '|' + $_.VoiceInfo.Gender + '|' + $_.VoiceInfo.Culture }`;
      const r = await runCommand('powershell', ['-NoProfile', '-Command', ps], 8000);
      for (const line of r.stdout.split(/\r?\n/).filter(Boolean)) {
        const [shortName, gender, locale] = line.split('|');
        if (shortName) sapiVoices.push({ shortName, gender: gender || 'Unknown', locale: locale || 'en-US', source: 'windows-sapi' });
      }
    } catch {
      // ignore
    }
  }
  return { edgeTtsAvailable: false, recommended: RECOMMENDED_VOICES, voices: sapiVoices };
}

export type VoiceMasteringPreset = 'studio_broadcast' | 'warm_podcast' | 'crisp_creator' | 'cinematic_trailer' | 'raw';

export interface GenerateVoiceoverInput {
  text: string;
  voice?: string;
  rate?: string; // e.g. "+6%", "-5%"
  pitch?: string; // e.g. "+1Hz", "-2Hz"
  volume?: string; // e.g. "+0%"
  mastering?: VoiceMasteringPreset; // Studio EQ/warmth/de-ess/compressor mastering chain!
  naturalPauses?: boolean; // Splits sentences and adds natural human breath pauses while adjusting word timestamps
  styleInstruction?: string; // Used when OPENAI_API_KEY (gpt-4o-mini-tts) is active
  outputFileName?: string;
  outputPath?: string;
  engine?: 'auto' | 'elevenlabs' | 'openai' | 'edge-tts' | 'windows-sapi';
}

export interface GenerateVoiceoverResult {
  audioPath: string;
  transcriptPath: string;
  engineUsed: 'elevenlabs' | 'openai' | 'edge-tts' | 'windows-sapi';
  voice: string;
  mastering: VoiceMasteringPreset;
  durationSec: number;
  words: WordTimestamp[];
}

function vocalMasteringChain(preset: VoiceMasteringPreset): string | null {
  switch (preset) {
    case 'raw':
      return null;
    case 'warm_podcast':
      return 'aresample=44100,highpass=f=75,equalizer=f=165:t=q:w=1.1:g=3.6,equalizer=f=430:t=q:w=1.6:g=-2.6,equalizer=f=3000:t=q:w=1.3:g=2.0,equalizer=f=7000:t=q:w=2.0:g=-2.4,acompressor=threshold=0.14:ratio=2.8:attack=14:release=160:makeup=1.7,aecho=0.8:0.88:14:0.045,alimiter=limit=0.92,loudnorm=I=-15:TP=-1.5:LRA=8';
    case 'crisp_creator':
      return 'aresample=44100,highpass=f=90,equalizer=f=190:t=q:w=1.2:g=2.4,equalizer=f=450:t=q:w=1.7:g=-2.2,equalizer=f=3800:t=q:w=1.1:g=3.2,equalizer=f=6800:t=q:w=2.2:g=-1.8,highshelf=f=10000:g=2.4,acompressor=threshold=0.11:ratio=3.8:attack=8:release=105:makeup=2.0,alimiter=limit=0.92,loudnorm=I=-14:TP=-1.5:LRA=8';
    case 'cinematic_trailer':
      return 'aresample=44100,highpass=f=60,equalizer=f=115:t=q:w=1.0:g=4.6,equalizer=f=400:t=q:w=1.5:g=-2.4,equalizer=f=2900:t=q:w=1.2:g=2.8,equalizer=f=7200:t=q:w=2.0:g=-2.0,acompressor=threshold=0.10:ratio=4.0:attack=12:release=180:makeup=2.2,aecho=0.8:0.85:32|58:0.12|0.07,alimiter=limit=0.92,loudnorm=I=-14:TP=-1.5:LRA=9';
    case 'studio_broadcast':
    default:
      return 'aresample=44100,highpass=f=80,equalizer=f=185:t=q:w=1.2:g=3.2,equalizer=f=420:t=q:w=1.6:g=-2.2,equalizer=f=3200:t=q:w=1.2:g=2.6,equalizer=f=6800:t=q:w=2.0:g=-2.0,highshelf=f=10500:g=2.0,acompressor=threshold=0.12:ratio=3.2:attack=10:release=120:makeup=1.8,alimiter=limit=0.92,loudnorm=I=-15:TP=-1.5:LRA=9';
  }
}

async function applyVocalMastering(rawPath: string, targetPath: string, preset: VoiceMasteringPreset): Promise<void> {
  const chain = vocalMasteringChain(preset);
  if (!chain) {
    if (path.resolve(rawPath) !== path.resolve(targetPath)) {
      fs.copyFileSync(rawPath, targetPath);
    }
    return;
  }
  const ffmpeg = await requireFfmpeg();
  const isWav = targetPath.toLowerCase().endsWith('.wav');
  const args = ['-y', '-i', rawPath, '-af', chain, ...(isWav ? ['-c:a', 'pcm_s16le'] : ['-c:a', 'libmp3lame', '-b:a', '192k']), targetPath];
  const r = await runCommand(ffmpeg, args, 90_000);
  if (r.code !== 0) {
    // Graceful copy fallback if filter fails
    fs.copyFileSync(rawPath, targetPath);
  }
}

function splitIntoNaturalSentences(text: string): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const parts = cleaned.match(/[^.!?]+(?:[.!?]+|\.{3}|$)/g)?.map((s) => s.trim()).filter(Boolean) || [cleaned];
  // Merge ultra-short fragments (e.g. "No.") with neighbor so prosody stays smooth
  const merged: string[] = [];
  for (const p of parts) {
    if (merged.length > 0 && p.split(/\s+/).length <= 1 && merged[merged.length - 1].length < 40) {
      merged[merged.length - 1] += ` ${p}`;
    } else {
      merged.push(p);
    }
  }
  return merged;
}

function elevenLabsCharsToWords(
  chars: string[],
  starts: number[],
  ends: number[]
): WordTimestamp[] {
  const words: WordTimestamp[] = [];
  let cur = '';
  let wStart = 0;
  let wEnd = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (/\s/.test(ch)) {
      if (cur) {
        words.push({ text: cur, startMs: Math.round(wStart * 1000), endMs: Math.round(Math.max(wEnd, wStart + 0.06) * 1000) });
        cur = '';
      }
    } else {
      if (!cur) wStart = starts[i] ?? wEnd;
      cur += ch;
      wEnd = ends[i] ?? wStart + 0.08;
    }
  }
  if (cur) {
    words.push({ text: cur, startMs: Math.round(wStart * 1000), endMs: Math.round(Math.max(wEnd, wStart + 0.06) * 1000) });
  }
  return words;
}

async function getAudioDurationSec(filePath: string): Promise<number> {
  const ffmpeg = await requireFfmpeg();
  const r = await runCommand(ffmpeg, ['-i', filePath], 10_000);
  const m = r.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function estimateWordsAcrossDuration(text: string, durationSec: number): WordTimestamp[] {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || durationSec <= 0) return [];
  const totalWeight = tokens.reduce((acc, w) => acc + Math.max(2, w.length), 0);
  let cursorMs = 0;
  return tokens.map((w) => {
    const share = (Math.max(2, w.length) / totalWeight) * durationSec * 1000;
    const startMs = Math.round(cursorMs);
    cursorMs += share;
    return { text: w, startMs, endMs: Math.round(cursorMs) };
  });
}

export async function generateVoiceover(input: GenerateVoiceoverInput): Promise<GenerateVoiceoverResult> {
  const text = input.text.trim();
  if (!text) throw new Error('Voiceover text cannot be empty.');

  const outDir = getStudioSubdir('audio');
  const fileName = safeFileName(input.outputFileName || `voiceover-${Date.now()}.mp3`, '.mp3');
  const targetPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const transcriptPath = targetPath.replace(/\.[^.]+$/, '.words.json');

  const voice = input.voice || 'en-US-BrianNeural';
  const rate = input.rate || '+4%';
  const pitch = input.pitch || '+0Hz';
  const volume = input.volume || '+0%';
  const mastering: VoiceMasteringPreset = input.mastering ?? 'studio_broadcast';
  const naturalPauses = input.naturalPauses !== false;
  const enginePref = input.engine ?? 'auto';
  const rawTmp = path.join(os.tmpdir(), `yt-vo-raw-${crypto.randomUUID().slice(0, 8)}.mp3`);

  logEvent('info', 'audio', 'tts_start', `Generating voiceover (${enginePref}, ${voice}, mastering=${mastering}, ${text.length} chars)...`, {
    voice,
    rate,
    pitch,
    mastering,
  });

  // 1. ElevenLabs (ultra-human studio voiceover + exact character/word timestamps when ELEVENLABS_API_KEY is set!)
  const elevenKey = (process.env.ELEVENLABS_API_KEY || '').trim();
  if (elevenKey && (enginePref === 'auto' || enginePref === 'elevenlabs')) {
    const voiceId = (input.voice && /^[A-Za-z0-9]{15,30}$/.test(input.voice) ? input.voice : '') || process.env.ELEVENLABS_VOICE_ID || 'JBFqnCBsd6RMkjVDRZzb';
    try {
      const resp = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps`, {
        method: 'POST',
        headers: {
          'xi-api-key': elevenKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text,
          model_id: 'eleven_multilingual_v2',
          voice_settings: { stability: 0.48, similarity_boost: 0.78, style: 0.35, use_speaker_boost: true },
        }),
      });
      if (!resp.ok) throw new Error(`ElevenLabs HTTP ${resp.status}: ${await resp.text()}`);
      const json = (await resp.json()) as {
        audio_base64: string;
        alignment?: { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] };
      };
      fs.writeFileSync(rawTmp, Buffer.from(json.audio_base64, 'base64'));
      await applyVocalMastering(rawTmp, targetPath, mastering);
      const durationSec = Math.round((await getAudioDurationSec(targetPath)) * 100) / 100;
      const words = json.alignment
        ? elevenLabsCharsToWords(json.alignment.characters, json.alignment.character_start_times_seconds, json.alignment.character_end_times_seconds)
        : estimateWordsAcrossDuration(text, durationSec);
      fs.writeFileSync(transcriptPath, JSON.stringify(words, null, 2), 'utf8');
      try { fs.unlinkSync(rawTmp); } catch { /* ignore */ }
      logEvent('success', 'audio', 'tts_complete', `Generated ElevenLabs voiceover ${path.basename(targetPath)} (${durationSec}s, ${mastering}).`);
      return { audioPath: targetPath, transcriptPath, engineUsed: 'elevenlabs', voice: voiceId, mastering, durationSec, words };
    } catch (err) {
      if (enginePref === 'elevenlabs') throw err;
      logEvent('warn', 'audio', 'tts_fallback', `ElevenLabs failed, falling back: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (enginePref === 'elevenlabs') {
    throw new Error('ELEVENLABS_API_KEY is not configured in .env.');
  }

  // 2. OpenAI TTS (gpt-4o-mini-tts with natural style instructions when OPENAI_API_KEY is set!)
  const openaiKey = (process.env.OPENAI_API_KEY || '').trim();
  if (openaiKey && (enginePref === 'auto' || enginePref === 'openai')) {
    const oaiVoices = new Set(['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse']);
    const oaiVoice = input.voice && oaiVoices.has(input.voice.toLowerCase()) ? input.voice.toLowerCase() : 'ash';
    try {
      const resp = await fetch('https://api.openai.com/v1/audio/speech', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${openaiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini-tts',
          voice: oaiVoice,
          input: text,
          instructions: input.styleInstruction || 'Speak like a charismatic, natural, energetic human YouTube creator — expressive phrasing, varied cadence, crisp diction, zero robotic flatness.',
          response_format: 'mp3',
        }),
      });
      if (!resp.ok) throw new Error(`OpenAI TTS HTTP ${resp.status}: ${await resp.text()}`);
      const ab = await resp.arrayBuffer();
      fs.writeFileSync(rawTmp, Buffer.from(ab));
      await applyVocalMastering(rawTmp, targetPath, mastering);
      const durationSec = Math.round((await getAudioDurationSec(targetPath)) * 100) / 100;
      const words = estimateWordsAcrossDuration(text, durationSec);
      fs.writeFileSync(transcriptPath, JSON.stringify(words, null, 2), 'utf8');
      try { fs.unlinkSync(rawTmp); } catch { /* ignore */ }
      logEvent('success', 'audio', 'tts_complete', `Generated OpenAI TTS voiceover ${path.basename(targetPath)} (${durationSec}s, ${oaiVoice}, ${mastering}).`);
      return { audioPath: targetPath, transcriptPath, engineUsed: 'openai', voice: oaiVoice, mastering, durationSec, words };
    } catch (err) {
      if (enginePref === 'openai') throw err;
      logEvent('warn', 'audio', 'tts_fallback', `OpenAI TTS failed, falling back: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (enginePref === 'openai') {
    throw new Error('OPENAI_API_KEY is not configured in .env.');
  }

  // 3. Upgraded edge-tts (expressive single-locale native voice + natural sentence breath pauses + studio broadcast mastering!)
  if (enginePref !== 'windows-sapi') {
    const python = await resolvePython();
    if (python) {
      const uid = crypto.randomUUID().slice(0, 8);
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `yt-tts-${uid}-`));
      const sentences = naturalPauses ? splitIntoNaturalSentences(text) : [text];
      try {
        const ffmpeg = await requireFfmpeg();
        const segFiles: string[] = [];
        const allWords: WordTimestamp[] = [];
        let cursorSec = 0;

        for (let si = 0; si < sentences.length; si++) {
          const sent = sentences[si];
          const segMp3 = path.join(tmpDir, `seg-${si}.mp3`);
          const segTxt = path.join(tmpDir, `seg-${si}.txt`);
          const segWords = path.join(tmpDir, `seg-${si}.json`);
          const segPy = path.join(tmpDir, `seg-${si}.py`);
          fs.writeFileSync(segTxt, sent, 'utf8');
          const py = [
            'import asyncio, json, edge_tts',
            'async def main():',
            `  with open(${JSON.stringify(segTxt)}, "r", encoding="utf-8") as f: txt = f.read()`,
            `  comm = edge_tts.Communicate(txt, ${JSON.stringify(voice)}, rate=${JSON.stringify(rate)}, volume=${JSON.stringify(volume)}, pitch=${JSON.stringify(pitch)}, boundary="WordBoundary")`,
            '  words = []',
            `  with open(${JSON.stringify(segMp3)}, "wb") as out:`,
            '    async for chunk in comm.stream():',
            '      if chunk["type"] == "audio": out.write(chunk["data"])',
            '      elif chunk["type"] == "WordBoundary":',
            '        start_ms = int(chunk["offset"] / 10000)',
            '        dur_ms = int(chunk["duration"] / 10000)',
            '        words.append({"text": chunk["text"], "startMs": start_ms, "endMs": start_ms + max(dur_ms, 80)})',
            `  with open(${JSON.stringify(segWords)}, "w", encoding="utf-8") as wf: json.dump(words, wf)`,
            'asyncio.run(main())',
          ].join('\n');
          fs.writeFileSync(segPy, py, 'utf8');
          const r = await runCommand(python, [segPy], 90_000);
          if (r.code !== 0 || !fs.existsSync(segMp3) || fs.statSync(segMp3).size < 256) {
            if (enginePref === 'edge-tts') throw new Error(`edge-tts failed: ${r.stderr.slice(-600)}`);
            segFiles.length = 0;
            break;
          }
          const segDur = await getAudioDurationSec(segMp3);
          const rawW = fs.existsSync(segWords) ? (JSON.parse(fs.readFileSync(segWords, 'utf8')) as WordTimestamp[]) : [];
          const wList = rawW.length > 0 ? rawW : estimateWordsAcrossDuration(sent, segDur);
          const offMs = Math.round(cursorSec * 1000);
          for (const w of wList) {
            allWords.push({ text: w.text, startMs: w.startMs + offMs, endMs: w.endMs + offMs });
          }
          segFiles.push(segMp3);
          cursorSec += segDur;

          // Natural human micro-breath pause between sentences
          if (naturalPauses && si < sentences.length - 1) {
            const pauseSec = sent.endsWith('?') || sent.endsWith('!') ? 0.24 : 0.19;
            const silPath = path.join(tmpDir, `sil-${si}.mp3`);
            await runCommand(
              ffmpeg,
              ['-y', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', String(pauseSec), '-c:a', 'libmp3lame', '-b:a', '64k', silPath],
              15_000
            );
            if (fs.existsSync(silPath)) {
              segFiles.push(silPath);
              cursorSec += pauseSec;
            }
          }
        }

        if (segFiles.length > 0) {
          if (segFiles.length === 1) {
            fs.copyFileSync(segFiles[0], rawTmp);
          } else {
            const listTxt = path.join(tmpDir, 'concat.txt');
            fs.writeFileSync(listTxt, segFiles.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
            const cr = await runCommand(ffmpeg, ['-y', '-f', 'concat', '-safe', '0', '-i', listTxt, '-c:a', 'libmp3lame', '-b:a', '192k', rawTmp], 60_000);
            if (cr.code !== 0) throw new Error(`Voiceover concat failed: ${cr.stderr.slice(-400)}`);
          }

          await applyVocalMastering(rawTmp, targetPath, mastering);
          const durationSec = Math.round((await getAudioDurationSec(targetPath)) * 100) / 100;
          const words = allWords.length > 0 ? allWords : estimateWordsAcrossDuration(text, durationSec);
          fs.writeFileSync(transcriptPath, JSON.stringify(words, null, 2), 'utf8');
          logEvent('success', 'audio', 'tts_complete', `Generated mastered voiceover ${path.basename(targetPath)} (${durationSec}s, ${voice}, ${mastering}).`, {
            audioPath: targetPath,
            voice,
            mastering,
            durationSec,
          });
          return {
            audioPath: targetPath,
            transcriptPath,
            engineUsed: 'edge-tts',
            voice,
            mastering,
            durationSec,
            words,
          };
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        try { if (fs.existsSync(rawTmp)) fs.unlinkSync(rawTmp); } catch { /* ignore */ }
      }
    } else if (enginePref === 'edge-tts') {
      throw new Error('Python + edge-tts not available.');
    }
  }

  // Offline Windows SAPI fallback (renders WAV, converts to MP3 if requested)
  if (process.platform !== 'win32') {
    throw new Error('edge-tts failed and Windows SAPI fallback is unavailable on this OS.');
  }
  const sapiUid = crypto.randomUUID().slice(0, 8);
  const tmpWav = path.join(os.tmpdir(), `yt-sapi-${sapiUid}.wav`);
  const tmpTxt = path.join(os.tmpdir(), `yt-sapi-${sapiUid}.txt`);
  fs.writeFileSync(tmpTxt, text, 'utf8');
  const rateNum = Math.max(-10, Math.min(10, Math.round(parseFloat(rate) / 10) || 0));
  const safeVoiceSelect = input.voice && /^Microsoft /i.test(input.voice)
    ? `try { $s.SelectVoice('${input.voice.replace(/'/g, "''")}') } catch {};`
    : '';
  const ps = [
    'Add-Type -AssemblyName System.Speech;',
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
    safeVoiceSelect,
    `$s.Rate = ${rateNum};`,
    `$s.SetOutputToWaveFile('${tmpWav.replace(/'/g, "''")}');`,
    `$t = Get-Content -Raw -Encoding UTF8 '${tmpTxt.replace(/'/g, "''")}';`,
    '$s.Speak($t);',
    '$s.Dispose();',
  ].join(' ');
  try {
    const r = await runCommand('powershell', ['-NoProfile', '-Command', ps], 90_000);
    if (r.code !== 0 || !fs.existsSync(tmpWav)) {
      throw new Error(`Windows SAPI TTS failed: ${r.stderr}`);
    }
    const ffmpeg = await requireFfmpeg();
    await applyVocalMastering(tmpWav, targetPath, mastering);
    const durationSec = Math.round((await getAudioDurationSec(targetPath)) * 100) / 100;
    const words = estimateWordsAcrossDuration(text, durationSec);
    fs.writeFileSync(transcriptPath, JSON.stringify(words, null, 2), 'utf8');
    logEvent('success', 'audio', 'tts_complete', `Generated Windows SAPI voiceover (${durationSec}s, ${mastering}).`, {
      audioPath: targetPath,
    });
    return {
      audioPath: targetPath,
      transcriptPath,
      engineUsed: 'windows-sapi',
      voice: 'Windows SAPI Default',
      mastering,
      durationSec,
      words,
    };
  } finally {
    for (const f of [tmpWav, tmpTxt]) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // ignore
      }
    }
  }
}

/* ==========================================================================
 * Procedural Copyright-Free SFX & Background Music Synthesizer (Pure Node)
 * Writes clean 44.1kHz 16-bit stereo WAV directly with zero external downloads
 * ========================================================================== */

const SAMPLE_RATE = 44100;

function writeStereoWav(filePath: string, left: Float32Array, right: Float32Array): void {
  const numSamples = left.length;
  const dataSize = numSamples * 4;
  const buf = Buffer.allocUnsafe(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const l = Math.max(-1, Math.min(1, left[i]));
    const r = Math.max(-1, Math.min(1, right[i]));
    buf.writeInt16LE(Math.round(l * 32767), offset);
    buf.writeInt16LE(Math.round(r * 32767), offset + 2);
    offset += 4;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

// Deterministic seeded PRNG for consistent procedural noise
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export type SfxPreset =
  | 'whoosh'
  | 'riser'
  | 'impact_boom'
  | 'bass_drop'
  | 'glitch'
  | 'pop'
  | 'click'
  | 'sparkle_chime'
  | 'tape_stop'
  | 'heartbeat'
  | 'typing'
  | 'camera_shutter'
  | 'notification'
  | 'sweep_up'
  | 'sweep_down'
  | 'vine_boom'
  | 'airhorn'
  | 'record_scratch'
  | 'dramatic_dun'
  | 'sad_trombone'
  | 'boing'
  | 'cash_register'
  | 'level_up'
  | 'error_buzz'
  | 'success_ding'
  | 'laser_zap'
  | 'sword_slash'
  | 'glass_shatter'
  | 'metal_clank'
  | 'door_slam'
  | 'clock_tick'
  | 'power_up'
  | 'power_down'
  | 'explosion'
  | 'thunder'
  | 'camera_flash'
  | 'paper_flip'
  | 'swipe_fast'
  | 'bubble_pop'
  | 'water_drop'
  | 'splash'
  | 'suspense_sting'
  | 'victory_fanfare'
  | 'beep_censor'
  | 'bonk';

export type MusicPreset =
  | 'lofi_chill'
  | 'synth_pulse'
  | 'dark_ambient'
  | 'trap_beat'
  | 'upbeat_electronic'
  | 'cinematic_drone'
  | 'tension_build';

export interface GenerateAudioInput {
  kind: 'sfx' | 'music';
  preset?: SfxPreset | MusicPreset;
  customDsp?: string; // Optional raw JS stereo DSP body receiving ctx = { left, right, n, sr, durationSec, bpm, rootMidi, intensity, rand, midiToHz }
  durationSec?: number;
  bpm?: number;
  intensity?: number; // 0.2 .. 1.5
  rootMidi?: number; // base note (e.g. 57=A3, 60=C4)
  seed?: number;
  outputFileName?: string;
  outputPath?: string;
}

export async function generateProceduralAudio(input: GenerateAudioInput): Promise<{
  audioPath: string;
  kind: 'sfx' | 'music';
  preset: string;
  durationSec: number;
  sampleRate: number;
}> {
  const presetName = input.customDsp ? 'custom_dsp' : (input.preset || (input.kind === 'music' ? 'synth_pulse' : 'whoosh'));
  const defaultDur =
    input.kind === 'music'
      ? 20
      : presetName === 'riser' || presetName === 'bass_drop' || presetName === 'heartbeat'
      ? 2.2
      : presetName === 'whoosh' || presetName === 'impact_boom' || presetName === 'sweep_up' || presetName === 'sweep_down'
      ? 1.1
      : presetName === 'typing'
      ? 1.6
      : 0.6;

  const durationSec = Math.max(0.15, Math.min(300, input.durationSec ?? defaultDur));
  const n = Math.floor(durationSec * SAMPLE_RATE);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const intensity = Math.max(0.2, Math.min(1.5, input.intensity ?? 0.9));
  const rand = mulberry32(input.seed ?? Date.now() & 0xffffff);
  const bpm = Math.max(40, Math.min(220, input.bpm ?? (presetName === 'lofi_chill' ? 84 : presetName === 'trap_beat' ? 140 : 118)));
  const root = input.rootMidi ?? (presetName === 'dark_ambient' || presetName === 'tension_build' ? 45 : 57);

  if (input.customDsp?.trim()) {
    const dspFn = new Function('ctx', input.customDsp) as (ctx: {
      left: Float32Array;
      right: Float32Array;
      n: number;
      sr: number;
      durationSec: number;
      bpm: number;
      rootMidi: number;
      intensity: number;
      rand: () => number;
      midiToHz: (m: number) => number;
    }) => void;
    dspFn({ left, right, n, sr: SAMPLE_RATE, durationSec, bpm, rootMidi: root, intensity, rand, midiToHz });
    // Soft-clip safety limiter so custom DSP never blows out digital 0 dBFS
    for (let i = 0; i < n; i++) {
      const l = Number.isFinite(left[i]) ? left[i] : 0;
      const r = Number.isFinite(right[i]) ? right[i] : 0;
      left[i] = Math.tanh(l * intensity);
      right[i] = Math.tanh(r * intensity);
    }
  } else if (input.kind === 'sfx') {
    let lpL = 0;
    let lpR = 0;
    let phase = 0;
    switch (input.preset as SfxPreset) {
      case 'whoosh': {
        for (let i = 0; i < n; i++) {
          const p = i / n;
          const env = Math.sin(Math.PI * Math.pow(p, 0.85));
          const cutoff = 0.015 + 0.35 * Math.sin(Math.PI * p);
          lpL += cutoff * ((rand() * 2 - 1) - lpL);
          lpR += cutoff * ((rand() * 2 - 1) - lpR);
          const pan = 0.2 + 0.8 * p;
          left[i] = lpL * env * (1 - pan * 0.4) * intensity * 1.15;
          right[i] = lpR * env * (0.6 + pan * 0.4) * intensity * 1.15;
        }
        break;
      }
      case 'riser': {
        for (let i = 0; i < n; i++) {
          const p = i / n;
          const freq = 90 * Math.pow(18, p * p);
          phase += (2 * Math.PI * freq) / SAMPLE_RATE;
          const env = Math.pow(p, 1.8) * (p > 0.96 ? (1 - p) / 0.04 : 1);
          const noise = (rand() * 2 - 1) * 0.22 * p;
          const cutoff = 0.02 + 0.45 * p * p;
          lpL += cutoff * (noise - lpL);
          const tone = Math.sin(phase) * 0.35 + Math.sin(phase * 1.5) * 0.16;
          left[i] = (tone + lpL) * env * intensity;
          right[i] = (Math.sin(phase + 0.15) * 0.35 + lpL * 1.1) * env * intensity;
        }
        break;
      }
      case 'impact_boom':
      case 'bass_drop': {
        const startHz = input.preset === 'bass_drop' ? 190 : 145;
        const endHz = input.preset === 'bass_drop' ? 32 : 36;
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const p = i / n;
          const freq = endHz + (startHz - endHz) * Math.exp(-t * 5.2);
          phase += (2 * Math.PI * freq) / SAMPLE_RATE;
          const sub = Math.sin(phase) * Math.exp(-t * (input.preset === 'bass_drop' ? 1.5 : 3.1));
          const punch = (rand() * 2 - 1) * Math.exp(-t * 28) * 0.45;
          const sat = Math.tanh((sub * 1.8 + punch) * intensity);
          const fade = p > 0.9 ? (1 - p) / 0.1 : 1;
          left[i] = sat * fade * 0.92;
          right[i] = sat * fade * 0.92;
        }
        break;
      }
      case 'glitch': {
        let holdL = 0;
        let holdR = 0;
        let step = 1;
        for (let i = 0; i < n; i++) {
          const p = i / n;
          if (i % 1800 === 0) step = 1 + Math.floor(rand() * 28);
          if (i % step === 0) {
            const gate = rand() > 0.25 ? 1 : 0;
            holdL = (rand() * 2 - 1) * gate;
            holdR = (rand() * 2 - 1) * gate;
          }
          const env = (1 - p * 0.5) * (p > 0.9 ? (1 - p) / 0.1 : 1);
          left[i] = holdL * env * intensity * 0.6;
          right[i] = holdR * env * intensity * 0.6;
        }
        break;
      }
      case 'pop': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const freq = 220 + 480 * Math.exp(-t * 36);
          phase += (2 * Math.PI * freq) / SAMPLE_RATE;
          const env = Math.exp(-t * 26);
          const s = Math.sin(phase) * env * intensity * 0.9;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'click': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const env = Math.exp(-t * 140);
          const s = ((rand() * 2 - 1) * 0.6 + Math.sin(2 * Math.PI * 2400 * t) * 0.4) * env * intensity;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'sparkle_chime':
      case 'notification': {
        const notes = input.preset === 'notification' ? [659.25, 987.77] : [783.99, 1046.5, 1318.5, 1567.98, 2093.0];
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          let sumL = 0;
          let sumR = 0;
          notes.forEach((hz, idx) => {
            const dt = t - idx * (input.preset === 'notification' ? 0.1 : 0.055);
            if (dt > 0) {
              const e = Math.exp(-dt * 5.2);
              const val = (Math.sin(2 * Math.PI * hz * dt) + 0.25 * Math.sin(2 * Math.PI * hz * 2 * dt)) * e;
              sumL += val * (idx % 2 === 0 ? 1 : 0.55);
              sumR += val * (idx % 2 === 0 ? 0.55 : 1);
            }
          });
          left[i] = Math.tanh(sumL * 0.35 * intensity);
          right[i] = Math.tanh(sumR * 0.35 * intensity);
        }
        break;
      }
      case 'tape_stop': {
        for (let i = 0; i < n; i++) {
          const p = i / n;
          const freq = 420 * Math.pow(1 - p, 1.9) + 28;
          phase += (2 * Math.PI * freq) / SAMPLE_RATE;
          const env = (1 - Math.pow(p, 3));
          const s = (Math.sin(phase) * 0.55 + Math.sin(phase * 2) * 0.22) * env * intensity;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'heartbeat': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const beat = t % 0.85;
          const thump1 = beat < 0.22 ? Math.sin(2 * Math.PI * 58 * beat) * Math.exp(-beat * 18) : 0;
          const thump2 = beat > 0.24 && beat < 0.45 ? Math.sin(2 * Math.PI * 52 * (beat - 0.24)) * Math.exp(-(beat - 0.24) * 20) * 0.72 : 0;
          const s = Math.tanh((thump1 + thump2) * 2.2 * intensity) * 0.85;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'typing': {
        const keyTimes: number[] = [];
        let cursor = 0.03;
        while (cursor < durationSec - 0.05) {
          keyTimes.push(cursor);
          cursor += 0.055 + rand() * 0.09;
        }
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          let sum = 0;
          for (const kt of keyTimes) {
            const dt = t - kt;
            if (dt >= 0 && dt < 0.035) {
              sum += ((rand() * 2 - 1) * 0.7 + Math.sin(2 * Math.PI * (1600 + (kt * 900) % 700) * dt) * 0.3) * Math.exp(-dt * 120);
            }
          }
          left[i] = Math.tanh(sum * intensity * 0.75);
          right[i] = Math.tanh(sum * intensity * 0.72);
        }
        break;
      }
      case 'camera_shutter': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const click1 = t < 0.045 ? (rand() * 2 - 1) * Math.exp(-t * 95) : 0;
          const click2 = t > 0.07 && t < 0.14 ? (rand() * 2 - 1) * Math.exp(-(t - 0.07) * 70) * 0.8 : 0;
          const mech = Math.sin(2 * Math.PI * 1950 * t) * Math.exp(-t * 60) * 0.2;
          const s = Math.tanh((click1 + click2 + mech) * intensity * 1.1);
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'sweep_up':
      case 'sweep_down': {
        for (let i = 0; i < n; i++) {
          const p = i / n;
          const f = input.preset === 'sweep_up' ? 140 * Math.pow(10, p) : 1400 * Math.pow(0.1, p);
          phase += (2 * Math.PI * f) / SAMPLE_RATE;
          const env = Math.sin(Math.PI * p);
          left[i] = Math.sin(phase) * env * 0.55 * intensity;
          right[i] = Math.sin(phase + 0.3) * env * 0.55 * intensity;
        }
        break;
      }
      case 'vine_boom': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const f = 42 + 128 * Math.exp(-t * 9.5);
          phase += (2 * Math.PI * f) / SAMPLE_RATE;
          const env = Math.exp(-t * 1.9);
          const s = Math.tanh((Math.sin(phase) * 2.8 + Math.sin(phase * 2) * 0.5) * env * intensity) * 0.96;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'airhorn': {
        const chord = [440, 443.5, 554.37, 659.25];
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const env = Math.min(1, t / 0.015) * (t > durationSec - 0.12 ? Math.max(0, (durationSec - t) / 0.12) : 1);
          let sum = 0;
          for (const hz of chord) {
            const p = (hz * t) % 1;
            sum += (2 * p - 1) * 0.22;
          }
          const s = Math.tanh(sum * 2.2 * intensity) * env * 0.78;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'record_scratch': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const p = i / n;
          const f = 900 * Math.sin(p * Math.PI * 3.5) + 520;
          phase += (2 * Math.PI * Math.abs(f)) / SAMPLE_RATE;
          const s = (Math.sin(phase) * 0.35 + (rand() * 2 - 1) * 0.55) * Math.sin(Math.PI * p) * intensity;
          left[i] = Math.tanh(s);
          right[i] = Math.tanh(s * 0.95);
        }
        break;
      }
      case 'dramatic_dun': {
        const hits = [0, 0.24, 0.48];
        const freqs = [110, 103.8, 73.4];
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          let sum = 0;
          hits.forEach((ht, idx) => {
            const dt = t - ht;
            if (dt > 0) {
              const e = Math.exp(-dt * (idx === 2 ? 1.8 : 6.0));
              sum += (Math.sin(2 * Math.PI * freqs[idx] * dt) + 0.5 * Math.sin(4 * Math.PI * freqs[idx] * dt)) * e;
            }
          });
          const s = Math.tanh(sum * 1.4 * intensity) * 0.88;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'sad_trombone': {
        const segs = [
          { st: 0, dur: 0.32, f0: 293.66, f1: 288 },
          { st: 0.34, dur: 0.32, f0: 277.18, f1: 270 },
          { st: 0.68, dur: 0.32, f0: 261.63, f1: 254 },
          { st: 1.02, dur: 0.95, f0: 246.94, f1: 195 },
        ];
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          let s = 0;
          for (const sg of segs) {
            if (t >= sg.st && t < sg.st + sg.dur) {
              const u = (t - sg.st) / sg.dur;
              const f = sg.f0 + (sg.f1 - sg.f0) * u + Math.sin(t * 24) * (sg.dur > 0.5 ? 5 : 1);
              phase += (2 * Math.PI * f) / SAMPLE_RATE;
              const env = Math.min(1, u * 12) * (1 - Math.pow(u, 2.5));
              s = (Math.sin(phase) * 0.6 + Math.sin(phase * 2) * 0.25 + Math.sin(phase * 3) * 0.12) * env;
            }
          }
          left[i] = s * intensity * 0.8;
          right[i] = s * intensity * 0.8;
        }
        break;
      }
      case 'boing': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const f = 220 + 260 * Math.exp(-t * 2.5) * Math.sin(t * 28);
          phase += (2 * Math.PI * f) / SAMPLE_RATE;
          const s = Math.sin(phase) * Math.exp(-t * 3.0) * intensity * 0.85;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'bonk': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const f = 140 + 420 * Math.exp(-t * 24);
          phase += (2 * Math.PI * f) / SAMPLE_RATE;
          const s = Math.tanh((Math.sin(phase) * 1.4 + (rand() * 2 - 1) * Math.exp(-t * 60) * 0.5) * Math.exp(-t * 14) * intensity);
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'cash_register': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const slide = t < 0.14 ? (rand() * 2 - 1) * Math.exp(-t * 18) * 0.45 : 0;
          const dt = t - 0.12;
          const bell = dt > 0 ? (Math.sin(2 * Math.PI * 1975 * dt) * 0.5 + Math.sin(2 * Math.PI * 3951 * dt) * 0.28) * Math.exp(-dt * 4.2) : 0;
          const s = Math.tanh((slide + bell) * intensity * 0.9);
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'level_up':
      case 'victory_fanfare': {
        const notes = input.preset === 'victory_fanfare' ? [523.25, 659.25, 783.99, 1046.5] : [440, 554.37, 659.25, 880, 1108.73];
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          let sum = 0;
          notes.forEach((hz, idx) => {
            const dt = t - idx * 0.085;
            if (dt > 0) sum += (Math.sin(2 * Math.PI * hz * dt) + 0.3 * Math.sin(4 * Math.PI * hz * dt)) * Math.exp(-dt * 5.0);
          });
          left[i] = Math.tanh(sum * 0.42 * intensity);
          right[i] = Math.tanh(sum * 0.42 * intensity);
        }
        break;
      }
      case 'error_buzz': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const p = i / n;
          const saw = ((t * 135) % 1) * 2 - 1;
          const saw2 = ((t * 142) % 1) * 2 - 1;
          const env = p < 0.9 ? 1 : (1 - p) / 0.1;
          const s = Math.tanh((saw + saw2) * 0.5 * intensity) * env * 0.58;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'success_ding': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const s = (Math.sin(2 * Math.PI * 1046.5 * t) * 0.65 + Math.sin(2 * Math.PI * 2093 * t) * 0.25) * Math.exp(-t * 4.5) * intensity;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'laser_zap': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const f = 140 + 2600 * Math.exp(-t * 12);
          phase += (2 * Math.PI * f) / SAMPLE_RATE;
          const s = (Math.sin(phase) * 0.6 + ((((phase / (2 * Math.PI)) % 1) * 2 - 1) * 0.25)) * Math.exp(-t * 6.5) * intensity;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'sword_slash':
      case 'swipe_fast': {
        for (let i = 0; i < n; i++) {
          const p = i / n;
          const env = Math.sin(Math.PI * Math.pow(p, 0.5));
          const cut = input.preset === 'sword_slash' ? 0.35 + 0.4 * (1 - p) : 0.2 + 0.35 * Math.sin(Math.PI * p);
          lpL += cut * ((rand() * 2 - 1) - lpL);
          const ring = input.preset === 'sword_slash' ? Math.sin(2 * Math.PI * 3100 * (i / SAMPLE_RATE)) * Math.exp(-p * 6) * 0.18 : 0;
          left[i] = Math.tanh((lpL * 1.4 + ring) * env * intensity);
          right[i] = Math.tanh((lpL * 1.2 + ring) * env * intensity);
        }
        break;
      }
      case 'glass_shatter': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const burst = (rand() * 2 - 1) * Math.exp(-t * 9) * 0.7;
          const shards = Math.sin(2 * Math.PI * 3800 * t) * Math.exp(-t * 12) * 0.22 + Math.sin(2 * Math.PI * 5210 * t) * Math.exp(-t * 15) * 0.18 + Math.sin(2 * Math.PI * 6420 * t) * Math.exp(-t * 18) * 0.14;
          const s = Math.tanh((burst + shards) * intensity);
          left[i] = s;
          right[i] = Math.tanh((burst * 0.9 + shards * 1.1) * intensity);
        }
        break;
      }
      case 'metal_clank': {
        const partials = [420, 675, 1190, 1740, 2610];
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          let sum = 0;
          for (const hz of partials) sum += Math.sin(2 * Math.PI * hz * t) * Math.exp(-t * (4 + hz / 600));
          const s = Math.tanh((sum * 0.35 + (rand() * 2 - 1) * Math.exp(-t * 55) * 0.4) * intensity);
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'door_slam': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const thud = Math.sin(2 * Math.PI * (55 + 140 * Math.exp(-t * 18)) * t) * Math.exp(-t * 9);
          const crack = (rand() * 2 - 1) * Math.exp(-t * 24) * 0.65;
          const s = Math.tanh((thud * 1.6 + crack) * intensity);
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'clock_tick': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const sub = t % 0.5;
          const s = sub < 0.03 ? ((rand() * 2 - 1) * 0.5 + Math.sin(2 * Math.PI * 1900 * sub) * 0.5) * Math.exp(-sub * 140) * intensity : 0;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'power_up':
      case 'power_down': {
        for (let i = 0; i < n; i++) {
          const p = i / n;
          const f = input.preset === 'power_up' ? 160 * Math.pow(7, p) : 1120 * Math.pow(0.14, p);
          phase += (2 * Math.PI * f) / SAMPLE_RATE;
          const s = (Math.sin(phase) * 0.5 + Math.sin(phase * 1.5) * 0.25) * Math.sin(Math.PI * Math.pow(p, 0.7)) * intensity;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'explosion':
      case 'thunder': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const raw = rand() * 2 - 1;
          lpL += (input.preset === 'thunder' ? 0.025 : 0.08 * Math.exp(-t * 0.8) + 0.015) * (raw - lpL);
          const env = Math.min(1, t / 0.02) * Math.exp(-t * (input.preset === 'thunder' ? 1.15 : 2.1));
          const rumble = Math.sin(2 * Math.PI * 46 * t) * env * 0.4;
          const s = Math.tanh((lpL * 3.2 + rumble) * intensity);
          left[i] = s;
          right[i] = Math.tanh((lpL * 3.0 - rumble * 0.5) * intensity);
        }
        break;
      }
      case 'camera_flash': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const snap = (rand() * 2 - 1) * Math.exp(-t * 45) * 0.6;
          const whine = Math.sin(2 * Math.PI * (2200 + 2800 * (t / durationSec)) * t) * Math.exp(-t * 2.5) * 0.14;
          left[i] = Math.tanh((snap + whine) * intensity);
          right[i] = Math.tanh((snap + whine) * intensity);
        }
        break;
      }
      case 'paper_flip': {
        for (let i = 0; i < n; i++) {
          const p = i / n;
          lpL += 0.42 * ((rand() * 2 - 1) - lpL);
          const env = Math.sin(Math.PI * p) * Math.pow(Math.sin(Math.PI * p), 0.7);
          left[i] = lpL * env * intensity * 1.1;
          right[i] = lpL * env * intensity * 0.95;
        }
        break;
      }
      case 'bubble_pop':
      case 'water_drop': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const f = input.preset === 'water_drop' ? 480 + 820 * Math.pow(Math.min(1, t * 7), 1.6) : 260 + 620 * Math.pow(Math.min(1, t * 9), 1.4);
          phase += (2 * Math.PI * f) / SAMPLE_RATE;
          const s = Math.sin(phase) * Math.exp(-t * 16) * intensity * 0.85;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'splash': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const env = Math.min(1, t / 0.015) * Math.exp(-t * 4.2);
          lpL += (0.28 + 0.18 * Math.sin(t * 19)) * ((rand() * 2 - 1) - lpL);
          const plop = Math.sin(2 * Math.PI * (220 + 500 * Math.exp(-t * 12)) * t) * Math.exp(-t * 14) * 0.4;
          left[i] = Math.tanh((lpL * 1.3 + plop) * env * intensity);
          right[i] = Math.tanh((lpL * 1.1 + plop) * env * intensity);
        }
        break;
      }
      case 'suspense_sting': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const d = Math.sin(2 * Math.PI * 110 * t) + Math.sin(2 * Math.PI * 116.54 * t) + 0.5 * Math.sin(2 * Math.PI * 233.08 * t);
          const env = Math.min(1, t / 0.05) * Math.exp(-t * 1.6);
          const s = Math.tanh(d * 0.45 * env * intensity);
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      case 'beep_censor': {
        for (let i = 0; i < n; i++) {
          const t = i / SAMPLE_RATE;
          const env = t < 0.01 ? t / 0.01 : t > durationSec - 0.01 ? (durationSec - t) / 0.01 : 1;
          const s = Math.sin(2 * Math.PI * 1000 * t) * 0.65 * env * intensity;
          left[i] = s;
          right[i] = s;
        }
        break;
      }
      default: {
        throw new Error(`Unknown SFX preset: ${input.preset}`);
      }
    }
  } else {
    // Music generator (chord progression + bass + drums + atmosphere)
    const beatSec = 60 / bpm;
    const barSec = beatSec * 4;
    const chordsMinor = [
      [0, 3, 7, 10], // i7
      [8, 12, 15, 19], // VI7
      [3, 7, 10, 14], // III7
      [10, 14, 17, 22], // VII7
    ];
    let lpL = 0;
    let lpR = 0;
    const preset = input.preset as MusicPreset;

    for (let i = 0; i < n; i++) {
      const t = i / SAMPLE_RATE;
      const barIdx = Math.floor(t / barSec) % chordsMinor.length;
      const beatPos = (t % beatSec) / beatSec;
      const halfBeatPos = (t % (beatSec / 2)) / (beatSec / 2);
      const chord = chordsMinor[barIdx];
      const masterFade = Math.min(1, t / 1.2) * Math.min(1, (durationSec - t) / 1.8);

      let padL = 0;
      let padR = 0;
      for (let c = 0; c < chord.length; c++) {
        const hz = midiToHz(root + chord[c]);
        const det = 1 + (c - 1.5) * 0.0025;
        if (preset === 'lofi_chill') {
          padL += Math.sin(2 * Math.PI * hz * t) * 0.11;
          padR += Math.sin(2 * Math.PI * hz * det * t) * 0.11;
        } else if (preset === 'synth_pulse' || preset === 'upbeat_electronic') {
          const saw = (2 * ((hz * t) % 1) - 1) * 0.06;
          padL += saw + Math.sin(2 * Math.PI * hz * 0.5 * t) * 0.04;
          padR += (2 * ((hz * det * t) % 1) - 1) * 0.06 + Math.sin(2 * Math.PI * hz * 0.5 * t) * 0.04;
        } else {
          padL += Math.sin(2 * Math.PI * hz * t + Math.sin(2 * Math.PI * 0.25 * t) * 0.4) * 0.12;
          padR += Math.sin(2 * Math.PI * hz * det * t + Math.sin(2 * Math.PI * 0.21 * t) * 0.4) * 0.12;
        }
      }

      // Bassline
      const bassHz = midiToHz(root - 12 + chord[0]);
      const bassEnv =
        preset === 'synth_pulse' || preset === 'upbeat_electronic'
          ? Math.exp(-halfBeatPos * 5.2)
          : preset === 'trap_beat'
          ? Math.exp(-beatPos * 2.5)
          : 0.7;
      const bass = Math.sin(2 * Math.PI * bassHz * t) * 0.28 * bassEnv;

      // Drums
      let kick = 0;
      let snare = 0;
      let hat = 0;
      const beatInBar = Math.floor(t / beatSec) % 4;
      const bt = t % beatSec;

      if (preset === 'lofi_chill' || preset === 'synth_pulse' || preset === 'upbeat_electronic' || preset === 'trap_beat') {
        const kickHit =
          preset === 'trap_beat'
            ? beatInBar === 0 || (beatInBar === 2 && beatPos > 0.48)
            : preset === 'lofi_chill'
            ? beatInBar === 0 || beatInBar === 2
            : true;
        if (kickHit) {
          const kTime = preset === 'trap_beat' && beatInBar === 2 ? bt - beatSec * 0.5 : bt;
          if (kTime >= 0 && kTime < 0.25) {
            kick = Math.sin(2 * Math.PI * (48 + 90 * Math.exp(-kTime * 28)) * kTime) * Math.exp(-kTime * 11) * 0.48;
          }
        }
        if ((beatInBar === 1 || beatInBar === 3) && bt < 0.16) {
          snare = (rand() * 2 - 1) * Math.exp(-bt * 24) * (preset === 'lofi_chill' ? 0.16 : 0.24);
        }
        const ht = t % (preset === 'trap_beat' ? beatSec / 4 : beatSec / 2);
        if (ht < 0.04) {
          hat = (rand() * 2 - 1) * Math.exp(-ht * 90) * 0.09;
        }
      } else if (preset === 'tension_build') {
        const prog = t / durationSec;
        kick = beatInBar % 2 === 0 && bt < 0.22 ? Math.sin(2 * Math.PI * 52 * bt) * Math.exp(-bt * 12) * (0.2 + 0.4 * prog) : 0;
      }

      // Warm low-pass on pad
      const cutoff = preset === 'lofi_chill' ? 0.08 : preset === 'dark_ambient' ? 0.05 : 0.22;
      lpL += cutoff * (padL - lpL);
      lpR += cutoff * (padR - lpR);

      // Gentle vinyl crackle for lofi
      const crackle = preset === 'lofi_chill' && rand() > 0.9985 ? (rand() * 2 - 1) * 0.06 : 0;

      left[i] = Math.tanh((lpL + bass + kick + snare + hat + crackle) * intensity * masterFade * 0.95);
      right[i] = Math.tanh((lpR + bass + kick + snare * 0.96 + hat * 1.05 + crackle) * intensity * masterFade * 0.95);
    }
  }

  const outDir = getStudioSubdir('audio');
  const fileName = safeFileName(input.outputFileName || `${input.kind}-${presetName}-${Date.now()}.wav`, '.wav');
  const audioPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
  writeStereoWav(audioPath, left, right);

  logEvent('success', 'audio', 'audio_generated', `Generated ${input.kind} "${presetName}" (${durationSec.toFixed(1)}s) -> ${path.basename(audioPath)}`, {
    audioPath,
    kind: input.kind,
    preset: presetName,
    durationSec,
  });

  return { audioPath, kind: input.kind, preset: presetName, durationSec, sampleRate: SAMPLE_RATE };
}

export interface MixAudioTrack {
  path: string;
  role?: 'voice' | 'music' | 'sfx' | 'bed';
  startSec?: number;
  volume?: number; // linear 0..3
  fadeInSec?: number;
  fadeOutSec?: number;
  loop?: boolean;
  speed?: number; // 0.5..2.0
  denoise?: boolean;
  reverb?: boolean;
}

export interface MixAudioInput {
  tracks: MixAudioTrack[];
  durationSec?: number;
  duckMusicUnderVoice?: boolean;
  normalizeLufs?: boolean; // EBU R128 -14 LUFS for YouTube/TikTok
  outputFileName?: string;
  outputPath?: string;
}

export async function mixAudioTracks(input: MixAudioInput): Promise<{ audioPath: string; durationSec: number }> {
  if (!input.tracks || input.tracks.length === 0) {
    throw new Error('Provide at least one audio track to mix.');
  }
  const ffmpeg = await requireFfmpeg();
  const outDir = getStudioSubdir('audio');
  const fileName = safeFileName(input.outputFileName || `mix-${Date.now()}.m4a`, '.m4a');
  const audioPath = input.outputPath ? path.resolve(input.outputPath) : path.join(outDir, fileName);
  fs.mkdirSync(path.dirname(audioPath), { recursive: true });

  const args: string[] = ['-y'];
  const filters: string[] = [];
  const voiceLabels: string[] = [];
  const musicLabels: string[] = [];
  const otherLabels: string[] = [];

  for (let i = 0; i < input.tracks.length; i++) {
    const tr = input.tracks[i];
    const resolved = path.resolve(tr.path);
    if (!fs.existsSync(resolved)) throw new Error(`Audio track not found: ${resolved}`);
    if (tr.loop) args.push('-stream_loop', '-1');
    args.push('-i', resolved);

    const chain: string[] = ['aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo'];
    if (tr.denoise) chain.push('highpass=f=80', 'afftdn=nf=-25');
    if (tr.speed && Math.abs(tr.speed - 1) > 0.01) {
      let sp = Math.max(0.25, Math.min(4, tr.speed));
      while (sp > 2) {
        chain.push('atempo=2.0');
        sp /= 2;
      }
      while (sp < 0.5) {
        chain.push('atempo=0.5');
        sp *= 2;
      }
      if (Math.abs(sp - 1) > 0.01) chain.push(`atempo=${sp.toFixed(4)}`);
    }
    if (tr.reverb) chain.push('aecho=0.8:0.75:45|90:0.25|0.18');
    const vol = Math.max(0, Math.min(3, tr.volume ?? (tr.role === 'music' ? 0.3 : 1)));
    chain.push(`volume=${vol}`);
    if (tr.fadeInSec && tr.fadeInSec > 0) {
      chain.push(`afade=t=in:st=0:d=${tr.fadeInSec}`);
    }
    if (tr.fadeOutSec && tr.fadeOutSec > 0) {
      const targetDur = input.durationSec ?? (tr.loop ? 0 : await getAudioDurationSec(resolved));
      if (targetDur > 0) {
        const st = Math.max(0, targetDur - tr.fadeOutSec);
        chain.push(`afade=t=out:st=${st.toFixed(3)}:d=${tr.fadeOutSec}`);
      }
    }
    if (tr.startSec && tr.startSec > 0) {
      const ms = Math.round(tr.startSec * 1000);
      chain.push(`adelay=${ms}|${ms}`);
    }
    const label = `tr${i}`;
    filters.push(`[${i}:a]${chain.join(',')}[${label}]`);
    if (tr.role === 'voice') voiceLabels.push(`[${label}]`);
    else if (tr.role === 'music') musicLabels.push(`[${label}]`);
    else otherLabels.push(`[${label}]`);
  }

  let finalLabel = 'mixed';
  if (input.duckMusicUnderVoice !== false && voiceLabels.length > 0 && musicLabels.length > 0) {
    // Mix all voice tracks -> [vbus]; split for sidechain key
    if (voiceLabels.length > 1) {
      filters.push(`${voiceLabels.join('')}amix=inputs=${voiceLabels.length}:normalize=0[vbus]`);
    } else {
      filters.push(`${voiceLabels[0]}anull[vbus]`);
    }
    filters.push('[vbus]asplit=2[vmain][vkey]');

    if (musicLabels.length > 1) {
      filters.push(`${musicLabels.join('')}amix=inputs=${musicLabels.length}:normalize=0[mbus]`);
    } else {
      filters.push(`${musicLabels[0]}anull[mbus]`);
    }
    filters.push('[mbus][vkey]sidechaincompress=threshold=0.04:ratio=7:attack=15:release=320[mduck]');
    const bus = ['[vmain]', '[mduck]', ...otherLabels];
    filters.push(`${bus.join('')}amix=inputs=${bus.length}:duration=longest:normalize=0[${finalLabel}]`);
  } else {
    const all = [...voiceLabels, ...musicLabels, ...otherLabels];
    if (all.length === 1) {
      filters.push(`${all[0]}anull[${finalLabel}]`);
    } else {
      filters.push(`${all.join('')}amix=inputs=${all.length}:duration=longest:normalize=0[${finalLabel}]`);
    }
  }

  if (input.normalizeLufs !== false) {
    filters.push(`[${finalLabel}]loudnorm=I=-14:TP=-1.5:LRA=11[outa]`);
    finalLabel = 'outa';
  }

  args.push('-filter_complex', filters.join(';'), '-map', `[${finalLabel}]`);
  if (input.durationSec && input.durationSec > 0) {
    args.push('-t', String(input.durationSec));
  }
  const ext = path.extname(audioPath).toLowerCase();
  if (ext === '.wav') args.push('-c:a', 'pcm_s16le');
  else if (ext === '.mp3') args.push('-c:a', 'libmp3lame', '-b:a', '192k');
  else args.push('-c:a', 'aac', '-b:a', '192k');
  args.push(audioPath);

  const res = await runCommand(ffmpeg, args, 180_000);
  if (res.code !== 0) {
    throw new Error(`Audio mix failed: ${res.stderr.slice(-900)}`);
  }
  const durationSec = Math.round((await getAudioDurationSec(audioPath)) * 100) / 100;
  logEvent('success', 'audio', 'audio_mixed', `Mixed ${input.tracks.length} audio track(s) -> ${path.basename(audioPath)} (${durationSec}s).`, {
    audioPath,
    durationSec,
  });
  return { audioPath, durationSec };
}

export async function extractAudioFromVideo(
  videoPath: string,
  format: 'wav' | 'mp3' | 'm4a' = 'wav',
  outputPath?: string
): Promise<{ audioPath: string; durationSec: number }> {
  const resolved = path.resolve(videoPath);
  if (!fs.existsSync(resolved)) throw new Error(`Video not found: ${resolved}`);
  const ffmpeg = await requireFfmpeg();
  const outDir = getStudioSubdir('audio');
  const dest = outputPath
    ? path.resolve(outputPath)
    : path.join(outDir, `${path.basename(resolved, path.extname(resolved))}-${Date.now()}.${format}`);
  const args = ['-y', '-i', resolved, '-vn'];
  if (format === 'wav') args.push('-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2');
  else if (format === 'mp3') args.push('-c:a', 'libmp3lame', '-b:a', '192k');
  else args.push('-c:a', 'aac', '-b:a', '192k');
  args.push(dest);

  const res = await runCommand(ffmpeg, args, 120_000);
  if (res.code !== 0) throw new Error(`Audio extraction failed: ${res.stderr.slice(-600)}`);
  const durationSec = Math.round((await getAudioDurationSec(dest)) * 100) / 100;
  return { audioPath: dest, durationSec };
}

export interface AudioAnalysisReport {
  filePath: string;
  durationSec: number;
  codec?: string;
  sampleRate?: number;
  channels?: number;
  integratedLufs?: number;
  loudnessRangeLu?: number;
  truePeakDb?: number;
  rmsLevelDb?: number;
  peakLevelDb?: number;
  isClipping: boolean;
  silentSegmentCount: number;
  silentPercent: number;
  recommendations: string[];
}

export async function analyzeAudioQuality(filePath: string): Promise<AudioAnalysisReport> {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) throw new Error(`File not found: ${resolved}`);
  const ffmpeg = await requireFfmpeg();

  // Inspect stream metadata + run ebur128 + astats + silencedetect in a single fast pass
  const res = await runCommand(
    ffmpeg,
    [
      '-hide_banner',
      '-i', resolved,
      '-af', 'silencedetect=noise=-32dB:d=0.45,astats=metadata=1:reset=0,ebur128=peak=true',
      '-f', 'null',
      '-',
    ],
    120_000
  );

  const err = res.stderr;
  const durM = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const durationSec = durM ? Math.round((Number(durM[1]) * 3600 + Number(durM[2]) * 60 + Number(durM[3])) * 100) / 100 : 0;
  const streamM = err.match(/Audio:\s*([^,\s]+),\s*(\d+)\s*Hz,\s*([^,\s]+)/);
  const codec = streamM?.[1];
  const sampleRate = streamM ? Number(streamM[2]) : undefined;
  const channels = streamM ? (/mono/i.test(streamM[3]) ? 1 : /stereo/i.test(streamM[3]) ? 2 : undefined) : undefined;

  // ebur128 prints running frames followed by a final Summary block — always take the LAST match!
  const lufsMatches = Array.from(err.matchAll(/I:\s*(-?[0-9.]+)\s*LUFS/g));
  const lraMatches = Array.from(err.matchAll(/LRA:\s*(-?[0-9.]+)\s*LU/g));
  const tpMatches = Array.from(err.matchAll(/Peak:\s*(-?[0-9.]+)\s*dBFS/g));
  const rmsMatches = Array.from(err.matchAll(/RMS level dB:\s*(-?[0-9.]+|inf|-inf)/gi));
  const pkMatches = Array.from(err.matchAll(/Peak level dB:\s*(-?[0-9.]+|inf|-inf)/gi));

  const parseDb = (v?: string) => (v && v !== 'inf' && v !== '-inf' ? Number(v) : undefined);
  const integratedLufs = lufsMatches.length ? Number(lufsMatches.at(-1)![1]) : undefined;
  const loudnessRangeLu = lraMatches.length ? Number(lraMatches.at(-1)![1]) : undefined;
  const truePeakDb = tpMatches.length ? Number(tpMatches.at(-1)![1]) : undefined;
  const rmsLevelDb = parseDb(rmsMatches.at(-1)?.[1]);
  const peakLevelDb = parseDb(pkMatches.at(-1)?.[1]);

  let silentTotal = 0;
  let silentSegmentCount = 0;
  for (const m of err.matchAll(/silence_duration:\s*([0-9.]+)/g)) {
    silentTotal += Number(m[1]);
    silentSegmentCount += 1;
  }
  const silentPercent = durationSec > 0 ? Math.min(100, Math.round((silentTotal / durationSec) * 1000) / 10) : 0;
  const isClipping = (truePeakDb !== undefined && truePeakDb > -0.2) || (peakLevelDb !== undefined && peakLevelDb > -0.1);

  const recommendations: string[] = [];
  if (integratedLufs !== undefined && integratedLufs < -18) {
    recommendations.push(`Audio is quiet (${integratedLufs} LUFS). Enable normalizeAudio: true in edit_video to hit YouTube/TikTok's -14 LUFS target.`);
  } else if (integratedLufs !== undefined && integratedLufs > -10) {
    recommendations.push(`Audio is very loud (${integratedLufs} LUFS). Enable normalizeAudio: true to prevent platform loudness penalty.`);
  }
  if (isClipping) {
    recommendations.push(`Peaks hit ${truePeakDb ?? peakLevelDb} dBFS (near clipping). Normalize or lower clip volume.`);
  }
  if (silentPercent >= 20) {
    recommendations.push(`${silentPercent}% of the track is dead air (${silentSegmentCount} pauses). Consider removeSilence: true in edit_video.`);
  }
  if (recommendations.length === 0) {
    recommendations.push('Audio loudness and peaks look healthy for YouTube and TikTok.');
  }

  return {
    filePath: resolved,
    durationSec,
    codec,
    sampleRate,
    channels,
    integratedLufs,
    loudnessRangeLu,
    truePeakDb,
    rmsLevelDb,
    peakLevelDb,
    isClipping,
    silentSegmentCount,
    silentPercent,
    recommendations,
  };
}
