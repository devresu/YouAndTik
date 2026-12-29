#!/usr/bin/env node
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  analyzeAudioQuality,
  extractAudioFromVideo,
  generateProceduralAudio,
  generateVoiceover,
  listVoices,
  mixAudioTracks,
} from './core/audio.js';
import { analyzeAudioBeats } from './core/beats.js';
import {
  uploadTikTokViaBrowser,
  uploadYouTubeViaBrowser,
  verifyBrowserAccount,
} from './core/browser.js';
import { getOAuthConfigStatus, loadEnvFiles } from './core/config.js';
import { editVideo } from './core/editor.js';
import {
  createSplitScreen,
  exportSubtitlesFile,
  generateYouTubeChapters,
} from './core/editor-pro.js';
import {
  craftEffect,
  deleteCustomEffect,
  listCustomEffects,
  renderCustomEffect,
} from './core/fx-library.js';
import { detectBlender, renderWithBlender } from './core/blender.js';
import { create3DModel } from './core/model3d.js';
import { saveReactionAsset, searchMedia, searchSfx } from './core/media-search.js';
import { scanLongFootage } from './core/scanner.js';
import { getStudioSubdir, safeFileName } from './core/media-bin.js';
import { testAccountConnection } from './core/oauth.js';
import {
  detectSilence,
  getRecordingStatus,
  listCaptureDevices,
  startOrRecordCapture,
  stopRecording,
} from './core/recorder.js';
import {
  getAccountById,
  getSettings,
  listPublicAccounts,
  logEvent,
  readRecentEvents,
  resolveAccount,
} from './core/store.js';
import {
  fetchTikTokPublishStatus,
  queryTikTokCreatorInfo,
  uploadTikTokVideo,
} from './core/tiktok.js';
import {
  buildAssCaptions,
  createThumbnail,
  createVfxAnimation,
  extractFrames,
} from './core/vfx.js';
import { checkVideoTools, createVideo, inspectVideo } from './core/video.js';
import { uploadYouTubeVideo } from './core/youtube.js';

loadEnvFiles();

function okJson(payload: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errJson(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: message,
      },
    ],
  };
}

const wordSchema = z.object({
  text: z.string(),
  startMs: z.number(),
  endMs: z.number(),
});

const captionOptionsSchema = z.object({
  style: z
    .enum([
      'hormozi_pop',
      'karaoke_fill',
      'neon_glow',
      'clean_minimal',
      'typewriter',
      'comic_slam',
      'cinema_sub',
    ])
    .default('hormozi_pop'),
  words: z.array(wordSchema).optional().describe('Exact word timestamps (from generate_voiceover)'),
  wordsJsonPath: z.string().optional().describe('Path to .words.json returned by generate_voiceover'),
  srtPath: z.string().optional().describe('Optional path to an .srt subtitle file'),
  segments: z
    .array(z.object({ text: z.string(), startSec: z.number(), endSec: z.number() }))
    .optional()
    .describe('Explicit timed caption phrases'),
  scriptText: z.string().optional().describe('Plain text auto-timed evenly across the video duration'),
  totalDurationSec: z.number().optional(),
  fontName: z.string().optional(),
  fontSize: z.number().int().min(16).max(200).optional(),
  primaryColor: z.string().optional().describe('Hex color e.g. #FFFFFF'),
  highlightColor: z.string().optional().describe('Active word hex color e.g. #FFE500 or #00F5FF'),
  outlineColor: z.string().optional(),
  position: z.enum(['top', 'center', 'lower_third', 'bottom']).optional(),
  marginV: z.number().int().optional(),
  uppercase: z.boolean().optional(),
  maxWordsPerGroup: z.number().int().min(1).max(10).optional(),
  safeZone: z.boolean().optional(),
});

const server = new McpServer({
  name: 'youandtik',
  version: '3.0.2',
});

/* ---------------- 1. Accounts & System ---------------- */

server.tool(
  'list_connected_accounts',
  'List all YouTube and TikTok accounts connected in YouAndTik that the agent can inspect or post to (credentials/tokens are never exposed).',
  {
    platform: z.enum(['youtube', 'tiktok']).optional().describe('Optional filter by platform'),
  },
  async ({ platform }) => {
    try {
      const accounts = listPublicAccounts(platform);
      const oauthConfig = getOAuthConfigStatus();
      const settings = getSettings();
      logEvent(
        'info',
        'mcp',
        'list_connected_accounts',
        `Agent listed ${accounts.length} connected account(s)${platform ? ` (${platform})` : ''}.`
      );
      return okJson({
        accounts,
        defaults: {
          youtubePrivacy: settings.youtubeDefaultPrivacy,
          tiktokMode: settings.tiktokDefaultMode,
          tiktokPrivacy: settings.tiktokDefaultPrivacy,
          outputDirectory: settings.outputDirectory,
        },
        oauthAppConfigured: {
          youtube: oauthConfig.youtubeConfigured,
          tiktok: oauthConfig.tiktokConfigured,
        },
      });
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'get_account_status',
  'Verify a connected YouTube or TikTok account live (checks saved browser session or OAuth API token).',
  {
    accountId: z.string().describe('Account ID returned by list_connected_accounts'),
  },
  async ({ accountId }) => {
    try {
      const raw = getAccountById(accountId);
      const account =
        raw && (raw.authType ?? 'oauth') === 'browser_session'
          ? await verifyBrowserAccount(accountId)
          : await testAccountConnection(accountId);
      return okJson(account);
    } catch (err) {
      logEvent('error', 'mcp', 'get_account_status', err instanceof Error ? err.message : String(err), { accountId });
      return errJson(err);
    }
  }
);

server.tool(
  'check_video_tools',
  'Check FFmpeg/FFprobe paths, output folders, and studio capabilities (recording, voiceover, VFX, editing).',
  {},
  async () => {
    try {
      const status = await checkVideoTools();
      return okJson(status);
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'list_recent_activity',
  'Read recent events logged by YouAndTik (MCP calls, recordings, renders, VFX, audio, and uploads).',
  {
    limit: z.number().int().min(1).max(200).default(40),
  },
  async ({ limit }) => {
    try {
      return okJson({ events: readRecentEvents(limit) });
    } catch (err) {
      return errJson(err);
    }
  }
);

/* ---------------- 2. Recording & Analysis ---------------- */

server.tool(
  'list_capture_devices',
  'List available cameras, microphones, virtual audio cables, and screen recording availability on this machine.',
  {},
  async () => {
    try {
      return okJson(await listCaptureDevices());
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'record_media',
  'Record the desktop screen, a specific window/region, webcam, microphone, or screen + webcam Picture-in-Picture + mic. Pass durationSec to auto-stop and return the finished MP4/M4A, or omit durationSec with action="start" then call action="stop" later.',
  {
    action: z.enum(['start', 'stop', 'status']).default('start'),
    recordingId: z.string().optional().describe('Used for action="stop"'),
    mode: z
      .enum(['screen', 'screen_with_audio', 'screen_webcam_pip', 'camera', 'audio_only'])
      .default('screen_with_audio'),
    durationSec: z.number().positive().max(3600).optional().describe('Auto-stop after N seconds and wait for completed file'),
    fps: z.number().int().min(10).max(60).optional(),
    audioDevice: z.string().optional().describe('Exact microphone device name from list_capture_devices'),
    videoDevice: z.string().optional().describe('Exact webcam device name from list_capture_devices'),
    windowTitle: z.string().optional().describe('Optional Windows window title to capture instead of full screen'),
    region: z
      .object({ x: z.number().int().min(0), y: z.number().int().min(0), width: z.number().int().min(64), height: z.number().int().min(64) })
      .optional(),
    pipCorner: z.enum(['bottom_right', 'bottom_left', 'top_right', 'top_left']).optional(),
    pipWidthPx: z.number().int().min(160).max(640).optional(),
    showCursor: z.boolean().optional(),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  async (params) => {
    try {
      if (params.action === 'status') {
        return okJson({ activeRecordings: getRecordingStatus() });
      }
      if (params.action === 'stop') {
        return okJson(await stopRecording(params.recordingId));
      }
      return okJson(
        await startOrRecordCapture({
          mode: params.mode,
          durationSec: params.durationSec,
          fps: params.fps,
          audioDevice: params.audioDevice,
          videoDevice: params.videoDevice,
          windowTitle: params.windowTitle,
          region: params.region,
          pipCorner: params.pipCorner,
          pipWidthPx: params.pipWidthPx,
          showCursor: params.showCursor,
          outputFileName: params.outputFileName,
          outputPath: params.outputPath,
        })
      );
    } catch (err) {
      logEvent('error', 'record', 'record_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'detect_silence',
  'Analyze a video or audio recording for dead air and pauses using FFmpeg silencedetect. Returns silent segments, speech keep-segments, and total seconds removable by jump cuts.',
  {
    filePath: z.string().describe('Absolute path to the video or audio file'),
    thresholdDb: z.number().min(-60).max(-5).default(-32),
    minSilenceSec: z.number().min(0.15).max(10).default(0.45),
    paddingSec: z.number().min(0).max(0.5).default(0.08),
  },
  async ({ filePath, thresholdDb, minSilenceSec, paddingSec }) => {
    try {
      return okJson(await detectSilence(filePath, thresholdDb, minSilenceSec, paddingSec));
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'search_sfx',
  'Search a massive library of real sound effects across your local sfx_library folder, Freesound (600,000+ SFX when FREESOUND_API_KEY is set), and Openverse Audio (free, zero API key required, CC-licensed). Pass download=true to download and normalize the selected SFX to 44.1kHz stereo WAV ready for edit_video sfxEvents!',
  {
    query: z.string().min(1).describe('e.g. "vine boom", "water splash", "crowd laugh", "door slam", "anime wow"'),
    limit: z.number().int().min(1).max(20).default(8),
    download: z.boolean().default(false),
    downloadIndex: z.number().int().min(0).default(0),
    maxDurationSec: z.number().positive().max(120).optional(),
  },
  async (params) => {
    try {
      return okJson(await searchSfx(params));
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'search_media',
  'Universal media finder for videos: search and download photos, illustrations, GIFs, transparent stickers, meme templates, stock B-roll videos, and reaction emojis across your local reactions/ & broll/ folders, Openverse Images (free, 800M+ CC photos/graphics/GIFs), Wikimedia Commons (free, photos/logos/GIFs), Imgflip (free, top 100 HD meme templates), Pexels & Pixabay (stock photos/MP4 B-roll with PEXELS_API_KEY / PIXABAY_API_KEY), Giphy (GIFs/stickers with GIPHY_API_KEY), and transparent Twemoji PNGs (ranked last on kind="any" so real images come first). Supports download=true and removeBackground=true (Pillow edge flood-fill) for clean PNG stickers.',
  {
    query: z.string().min(1).describe('e.g. "cyberpunk city", "cat shocked", "water splash", "drake meme", "fire", "goofy"'),
    kind: z.enum(['any', 'image', 'photo', 'gif', 'sticker', 'meme', 'video', 'emoji']).default('any'),
    limit: z.number().int().min(1).max(20).default(8),
    download: z.boolean().default(false),
    downloadIndex: z.number().int().min(0).default(0),
    removeBackground: z.boolean().default(false).describe('Automatically strip solid/light border backgrounds to transparent PNG (static images only)'),
    bgTolerance: z.number().min(10).max(120).default(42),
  },
  async (params) => {
    try {
      return okJson(await searchMedia(params));
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'save_reaction_asset',
  'Save any local image/emoji/meme (with optional automatic background removal into a transparent PNG sticker!) or custom sound effect into your permanent YouAndTik reactions or sfx_library folder so agents can reuse it across videos.',
  {
    filePath: z.string().describe('Absolute path to the image or audio file'),
    kind: z.enum(['reaction', 'sfx']),
    name: z.string().min(1).max(60).describe('Descriptive searchable name e.g. "goofy_feet_emoji" or "metal_pipe"'),
    removeBackground: z.boolean().default(false),
    bgTolerance: z.number().min(10).max(120).default(42),
  },
  async (params) => {
    try {
      return okJson(await saveReactionAsset(params));
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'scan_long_footage',
  'Ultra-fast scanner for HOURS of gameplay, stream VOD, podcast, or IRL footage! Streams downsampled 4kHz audio energy + keyframe-only (-skip_frame nokey) scene changes in parallel to locate the top loud reactions, laughs, hype peaks, and action bursts in seconds/minutes. Generates a single stamped tiled contact sheet PNG so the AI can visually review hours of video in one read, and optionally stream-copies (-c copy) the top highlight clips.',
  {
    filePath: z.string().describe('Absolute path to the long video or audio recording'),
    maxHighlights: z.number().int().min(1).max(24).default(12),
    clipDurationSec: z.number().min(4).max(90).default(16),
    minGapSec: z.number().min(2).max(300).optional(),
    scanVideoScenes: z.boolean().default(true),
    sceneThreshold: z.number().min(0.1).max(0.9).default(0.30),
    createContactSheet: z.boolean().default(true),
    exportTopClipsDir: z.string().optional().describe('Optional folder to save lossless (-c copy) highlight sub-clips'),
  },
  async (params) => {
    try {
      return okJson(await scanLongFootage(params));
    } catch (err) {
      logEvent('error', 'video', 'scan_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'extract_frames',
  'Extract PNG keyframes and an optional tiled contact sheet from a video so you can visually inspect cuts, framing, captions, and VFX before publishing.',
  {
    videoPath: z.string().describe('Absolute path to the video'),
    count: z.number().int().min(1).max(12).default(6),
    timestampsSec: z.array(z.number().min(0)).optional(),
    createContactSheet: z.boolean().default(true),
  },
  async (params) => {
    try {
      return okJson(await extractFrames(params));
    } catch (err) {
      return errJson(err);
    }
  }
);

/* ---------------- 3. Audio & Voice Studio ---------------- */

server.tool(
  'list_voices',
  'List realistic neural TTS voices (edge-tts) and local Windows SAPI fallback voices for narration.',
  {
    localeFilter: z.string().optional().describe('Optional locale prefix e.g. "en-US", "en-GB", "es"'),
  },
  async ({ localeFilter }) => {
    try {
      return okJson(await listVoices(localeFilter));
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'generate_voiceover',
  'Create a studio-mastered natural AI voiceover MP3 + exact millisecond word timestamps (.words.json). Auto-selects the best available engine: ElevenLabs (if ELEVENLABS_API_KEY is in .env), OpenAI gpt-4o-mini-tts (if OPENAI_API_KEY is in .env), upgraded edge-tts (native en-US-BrianNeural default + natural sentence breath pauses!), or offline Windows SAPI. Applies real FFmpeg broadcast vocal mastering (warmth EQ, boxy-mid cut, presence, de-ess, compression, limiter, loudness norm).',
  {
    text: z.string().min(1).describe('Narration script to speak'),
    voice: z.string().optional().describe('e.g. "en-US-BrianNeural", "en-US-AvaNeural", "en-US-EmmaNeural", "en-US-ChristopherNeural", OpenAI voice, or ElevenLabs voice_id'),
    rate: z.string().optional().describe('Speed adjustment e.g. "+4%", "-5%"'),
    pitch: z.string().optional().describe('Pitch adjustment e.g. "+1Hz", "-2Hz"'),
    volume: z.string().optional(),
    mastering: z.enum(['studio_broadcast', 'warm_podcast', 'crisp_creator', 'cinematic_trailer', 'raw']).default('studio_broadcast'),
    naturalPauses: z.boolean().default(true).describe('Insert natural human breath pauses between sentences while keeping word timestamps synced'),
    styleInstruction: z.string().optional().describe('Optional delivery direction for OpenAI gpt-4o-mini-tts'),
    engine: z.enum(['auto', 'elevenlabs', 'openai', 'edge-tts', 'windows-sapi']).default('auto'),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  async (params) => {
    try {
      return okJson(await generateVoiceover(params));
    } catch (err) {
      logEvent('error', 'audio', 'tts_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'generate_audio',
  'Generate copyright-free procedural stereo audio (44.1kHz WAV) offline: 45 SFX presets (whoosh, riser, impact_boom, bass_drop, glitch, pop, click, sparkle_chime, tape_stop, heartbeat, typing, camera_shutter, notification, sweep_up, sweep_down, vine_boom, airhorn, record_scratch, dramatic_dun, sad_trombone, boing, bonk, cash_register, level_up, error_buzz, success_ding, laser_zap, sword_slash, glass_shatter, metal_clank, door_slam, clock_tick, power_up, power_down, explosion, thunder, camera_flash, paper_flip, swipe_fast, bubble_pop, water_drop, splash, suspense_sting, victory_fanfare, beep_censor) OR 7 music beds (lofi_chill, synth_pulse, dark_ambient, trap_beat, upbeat_electronic, cinematic_drone, tension_build). For even more real sound effects, use search_sfx!',
  {
    kind: z.enum(['sfx', 'music']),
    preset: z.enum([
      'whoosh',
      'riser',
      'impact_boom',
      'bass_drop',
      'glitch',
      'pop',
      'click',
      'sparkle_chime',
      'tape_stop',
      'heartbeat',
      'typing',
      'camera_shutter',
      'notification',
      'sweep_up',
      'sweep_down',
      'vine_boom',
      'airhorn',
      'record_scratch',
      'dramatic_dun',
      'sad_trombone',
      'boing',
      'bonk',
      'cash_register',
      'level_up',
      'error_buzz',
      'success_ding',
      'laser_zap',
      'sword_slash',
      'glass_shatter',
      'metal_clank',
      'door_slam',
      'clock_tick',
      'power_up',
      'power_down',
      'explosion',
      'thunder',
      'camera_flash',
      'paper_flip',
      'swipe_fast',
      'bubble_pop',
      'water_drop',
      'splash',
      'suspense_sting',
      'victory_fanfare',
      'beep_censor',
      'lofi_chill',
      'synth_pulse',
      'dark_ambient',
      'trap_beat',
      'upbeat_electronic',
      'cinematic_drone',
      'tension_build',
    ]),
    durationSec: z.number().min(0.15).max(180).optional(),
    bpm: z.number().min(60).max(180).optional(),
    intensity: z.number().min(0.2).max(1.5).optional(),
    rootMidi: z.number().int().min(36).max(76).optional(),
    seed: z.number().int().optional(),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  async (params) => {
    try {
      return okJson(await generateProceduralAudio(params));
    } catch (err) {
      logEvent('error', 'audio', 'audio_gen_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'mix_audio_tracks',
  'Mix voiceover, background music, and timed SFX cues with automatic sidechain ducking (music dips whenever voice speaks), denoise, reverb, speed, fades, and EBU R128 loudness normalization (-14 LUFS for YouTube/TikTok).',
  {
    tracks: z.array(
      z.object({
        path: z.string(),
        role: z.enum(['voice', 'music', 'sfx', 'bed']).optional(),
        startSec: z.number().min(0).optional(),
        volume: z.number().min(0).max(3).optional(),
        fadeInSec: z.number().min(0).optional(),
        fadeOutSec: z.number().min(0).optional(),
        loop: z.boolean().optional(),
        speed: z.number().min(0.5).max(2).optional(),
        denoise: z.boolean().optional(),
        reverb: z.boolean().optional(),
      })
    ),
    durationSec: z.number().positive().optional(),
    duckMusicUnderVoice: z.boolean().default(true),
    normalizeLufs: z.boolean().default(true),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  async (params) => {
    try {
      return okJson(await mixAudioTracks(params));
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'extract_audio',
  'Extract the audio track from any video file as WAV, MP3, or M4A.',
  {
    videoPath: z.string(),
    format: z.enum(['wav', 'mp3', 'm4a']).default('wav'),
    outputPath: z.string().optional(),
  },
  async ({ videoPath, format, outputPath }) => {
    try {
      return okJson(await extractAudioFromVideo(videoPath, format, outputPath));
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'analyze_audio',
  'Analyze loudness (LUFS, loudness range, true peak dBFS), clipping, RMS level, codec/sample rate, silence percentage, and actionable YouTube/TikTok recommendations on any uploaded video or audio file.',
  {
    filePath: z.string().describe('Absolute path to the video or audio file'),
  },
  async ({ filePath }) => {
    try {
      return okJson(await analyzeAudioQuality(filePath));
    } catch (err) {
      return errJson(err);
    }
  }
);

/* ---------------- 4. VFX, Animations & Thumbnails ---------------- */

server.tool(
  'create_vfx_animation',
  'Render a REAL alpha-transparent VFX overlay or standalone motion-graphic animation using your default Chromium browser. Supports 19 built-in presets (subscribe_callout, lower_third, title_card, countdown, particles_burst, embers_float, speed_lines, shockwave_ring, glitch_bars, lightning_strike, lens_flare_sweep, audio_reactor, kinetic_hook, callout_arrow, chapter_card, animated_chart, confetti_cannon, matrix_rain, like_comment_share), real WebGL GLSL shaders (preset="custom_shader" with shaderTemplate or custom fragmentShader), OR preset="custom_html" with window.YTVFX auto-injected (easings, springs, keyframes, noise/fbm, particles, lightning, lens flare, 3D projection, kineticText) and optional audioPath for real-time beat reactivity! Also generates a 4-frame previewSheetPath so you can inspect your animation visually.',
  {
    preset: z.enum([
      'subscribe_callout',
      'lower_third',
      'title_card',
      'countdown',
      'particles_burst',
      'embers_float',
      'speed_lines',
      'shockwave_ring',
      'glitch_bars',
      'lightning_strike',
      'lens_flare_sweep',
      'audio_reactor',
      'kinetic_hook',
      'callout_arrow',
      'chapter_card',
      'animated_chart',
      'confetti_cannon',
      'matrix_rain',
      'like_comment_share',
      'custom_shader',
      'custom_html',
    ]),
    durationSec: z.number().min(0.4).max(30).default(2.5),
    fps: z.number().int().min(12).max(60).default(30),
    width: z.number().int().min(128).max(3840).default(1080),
    height: z.number().int().min(128).max(3840).default(1920),
    outputFormat: z.enum(['webm_alpha', 'mov_alpha', 'mp4']).default('webm_alpha'),
    backgroundColor: z.string().optional(),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    handle: z.string().optional(),
    accentColor: z.string().optional(),
    audioPath: z.string().optional().describe('Optional audio/music/voiceover path for real-time beat-reactive VFX (populates window.__audio and shader uniforms u_rms/u_bass/u_mid/u_high/u_beat)'),
    targetX: z.number().optional().describe('Target X pixel for callout_arrow preset'),
    targetY: z.number().optional().describe('Target Y pixel for callout_arrow preset'),
    chapterNumber: z.string().optional().describe('Chapter number badge e.g. "01" for chapter_card preset'),
    chartData: z
      .array(z.object({ label: z.string(), value: z.number(), color: z.string().optional() }))
      .optional()
      .describe('Data rows for animated_chart preset'),
    shaderTemplate: z.enum(['plasma', 'aurora_sweep', 'portal_ring', 'neon_grid']).optional(),
    fragmentShader: z.string().optional().describe('Custom GLSL fragment shader (uniforms: u_resolution, u_time, u_progress, u_frame, u_accent, u_rms, u_bass, u_mid, u_high, u_beat)'),
    customHtml: z
      .string()
      .optional()
      .describe('Full HTML document with CSS/SVG/Canvas defining window.__setTime = (tSec, frame, totalFrames, audio) => { ... }. window.YTVFX v2.2 runtime is auto-injected (easings, springs, keyframes, noise/fbm, godRays, energyField, drawSpherePoints3D, drawOrbitalRings3D, drawCube3D, hudReticle, morphBlob, animatedCounter, glitchSlice, chromaticSplit, lightningBolt, lensFlare, glowText, kineticText, createEmitter)!'),
    motionBlurSamples: z.number().int().min(1).max(4).default(1).describe('Optional After-Effects-style sub-frame motion blur blending (1=off, 2-4=silky blur)'),
    createPreviewSheet: z.boolean().default(true).describe('Also save a 4-frame dark checkerboard preview PNG'),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  async (params) => {
    try {
      return okJson(await createVfxAnimation(params));
    } catch (err) {
      logEvent('error', 'vfx', 'vfx_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'analyze_audio_beats',
  'Decode any audio or video track into real 3-band energy envelopes (bass, mid, high, rms), estimate BPM, and return exact beat timestamps & strong drop timestamps for beat-synced editing and reactive VFX.',
  {
    filePath: z.string().describe('Absolute path to the audio or video file'),
    fps: z.number().int().min(10).max(60).default(30),
    maxDurationSec: z.number().positive().max(300).optional(),
    beatSensitivity: z.number().min(0.6).max(2.2).optional(),
  },
  async ({ filePath, fps, maxDurationSec, beatSensitivity }) => {
    try {
      const result = await analyzeAudioBeats(filePath, { fps, maxDurationSec, beatSensitivity });
      return okJson({
        filePath: result.filePath,
        durationSec: result.durationSec,
        fps: result.fps,
        estimatedBpm: result.estimatedBpm,
        beatCount: result.beatTimesSec.length,
        beatTimesSec: result.beatTimesSec,
        strongDropsSec: result.strongDropsSec,
      });
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'create_split_screen',
  'Combine 2, 3, or 4 videos into a polished side-by-side, top/bottom, triple-stack, or 2x2 grid video with optional divider lines, corner labels, and chosen audio track.',
  {
    layout: z.enum(['side_by_side', 'top_bottom', 'triple_stack', 'grid_2x2']),
    videos: z.array(
      z.object({
        path: z.string(),
        label: z.string().optional(),
        startSec: z.number().min(0).optional(),
        endSec: z.number().positive().optional(),
      })
    ),
    format: z.enum(['vertical_9x16', 'landscape_16x9', 'square_1x1']).default('vertical_9x16'),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    fps: z.number().int().min(15).max(60).default(30),
    dividerPx: z.number().int().min(0).max(20).default(6),
    dividerColor: z.string().optional(),
    audioFromIndex: z.number().int().min(0).default(0),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  async (params) => {
    try {
      return okJson(await createSplitScreen(params));
    } catch (err) {
      logEvent('error', 'video', 'split_screen_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'export_subtitles',
  'Export real .srt, .vtt, or animated .ass subtitle files from voiceover word timestamps, timed segments, or script text.',
  {
    format: z.enum(['srt', 'vtt', 'ass']),
    captions: captionOptionsSchema,
    width: z.number().int().default(1080),
    height: z.number().int().default(1920),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  async (params) => {
    try {
      return okJson(exportSubtitlesFile(params));
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'generate_chapters',
  'Format timed topics into valid YouTube description chapter timestamps (enforces 00:00 start and flags chapter rule warnings).',
  {
    chapters: z.array(z.object({ startSec: z.number().min(0), title: z.string().min(1) })),
  },
  async ({ chapters }) => {
    try {
      return okJson(generateYouTubeChapters(chapters));
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'generate_captions_file',
  'Generate a styled animated SubStation Alpha (.ass) caption file (hormozi_pop, karaoke_fill, neon_glow, clean_minimal, typewriter, comic_slam, cinema_sub) from word timestamps, SRT, segments, or script text.',
  {
    captions: captionOptionsSchema,
    width: z.number().int().default(1080),
    height: z.number().int().default(1920),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  async ({ captions, width, height, outputFileName, outputPath }) => {
    try {
      const dest = outputPath
        ? path.resolve(outputPath)
        : path.join(getStudioSubdir('vfx'), safeFileName(outputFileName || `captions-${Date.now()}.ass`, '.ass'));
      const result = buildAssCaptions(captions, width, height, dest);
      if (!result) throw new Error('No caption text/timestamps provided.');
      return okJson({ assPath: result, style: captions.style, width, height });
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'craft_effect',
  'Author, test-render, and save a reusable custom effect into your personal YouAndTik FX Library (%APPDATA%\\YouAndTik\\effects\\). Supports 3 authoring modes: "canvas_vfx" (HTML/Canvas/SVG with window.YTVFX v2.2 auto-injected, window.__PARAMS, and {{param}} placeholders), "glsl_shader" (WebGL fragment shader with premultiplied vec4(col*a, a) alpha and {{param}} placeholders), or "ffmpeg_filter" (linear FFmpeg -vf filter chain with {{param}} placeholders). Validates with a real preview render by default before saving.',
  {
    id: z.string().min(2).max(48).describe('Unique lowercase slug, e.g. "cyber_pulse_ring" or "film_teal_grade"'),
    name: z.string().min(1).max(80).describe('Human-readable effect name'),
    kind: z.enum(['canvas_vfx', 'glsl_shader', 'ffmpeg_filter']),
    description: z.string().min(1).max(400).describe('What this effect does and when to use it'),
    tags: z.array(z.string()).max(12).optional(),
    params: z
      .array(
        z.object({
          name: z.string().min(1).max(40),
          type: z.enum(['string', 'number', 'color', 'boolean']),
          default: z.union([z.string(), z.number(), z.boolean()]),
          description: z.string().optional(),
        })
      )
      .optional()
      .describe('Configurable parameters exposed via window.__PARAMS and {{param}} substitution'),
    code: z.string().min(1).describe('HTML/Canvas (must define window.__setTime), GLSL fragment shader, or linear FFmpeg -vf filter expression'),
    defaultDurationSec: z.number().min(0.4).max(30).optional(),
    defaultWidth: z.number().int().min(128).max(3840).optional(),
    defaultHeight: z.number().int().min(128).max(3840).optional(),
    defaultFps: z.number().int().min(12).max(60).optional(),
    validateRender: z.boolean().default(true).describe('Test-render a real preview PNG before saving to catch syntax/compile errors'),
  },
  async (params) => {
    try {
      return okJson(await craftEffect(params));
    } catch (err) {
      logEvent('error', 'vfx', 'craft_effect_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'list_custom_effects',
  'List all reusable custom effects saved in your YouAndTik FX Library, optionally filtered by kind (canvas_vfx, glsl_shader, ffmpeg_filter).',
  {
    kind: z.enum(['canvas_vfx', 'glsl_shader', 'ffmpeg_filter']).optional(),
  },
  async ({ kind }) => {
    try {
      const effects = listCustomEffects(kind);
      return okJson({ count: effects.length, effects });
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'render_custom_effect',
  'Render a saved custom effect from your FX Library with optional parameter overrides, beat reactivity (audioPath), and sub-frame motion blur. For "canvas_vfx" and "glsl_shader" outputs alpha .webm/.mov or .mp4; for "ffmpeg_filter" applies the saved filter directly onto inputVideoPath.',
  {
    id: z.string().describe('Saved effect id from list_custom_effects'),
    params: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe('Override any declared parameters'),
    durationSec: z.number().min(0.4).max(30).optional(),
    width: z.number().int().min(128).max(3840).optional(),
    height: z.number().int().min(128).max(3840).optional(),
    fps: z.number().int().min(12).max(60).optional(),
    outputFormat: z.enum(['webm_alpha', 'mov_alpha', 'mp4']).optional(),
    backgroundColor: z.string().optional(),
    audioPath: z.string().optional().describe('Optional audio file for real-time beat reactivity'),
    motionBlurSamples: z.number().int().min(1).max(4).optional(),
    createPreviewSheet: z.boolean().default(true),
    inputVideoPath: z.string().optional().describe('Required when rendering an ffmpeg_filter effect'),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  async (params) => {
    try {
      return okJson(await renderCustomEffect(params));
    } catch (err) {
      logEvent('error', 'vfx', 'render_custom_effect_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'delete_custom_effect',
  'Delete a saved custom effect (and its preview image) from your YouAndTik FX Library.',
  {
    id: z.string().describe('Saved effect id to remove'),
  },
  async ({ id }) => {
    try {
      return okJson(deleteCustomEffect(id));
    } catch (err) {
      return errJson(err);
    }
  }
);

const makeMaterialConfigSchema = () => z.object({
  preset: z
    .enum([
      'brushed_steel',
      'polished_chrome',
      'matte_obsidian',
      'anodized_aluminum',
      'titanium',
      'gold',
      'copper',
      'rose_gold',
      'glossy_plastic',
      'matte_plastic',
      'soft_touch_silicone',
      'clear_glass',
      'frosted_glass',
      'tinted_glass',
      'water_liquid',
      'ice_crystal',
      'carbon_fiber',
      'matte_rubber',
      'leather',
      'wood_oak',
      'concrete',
      'marble',
      'ceramic',
      'velvet_fabric',
      'holographic',
      'emissive_neon',
    ])
    .optional(),
  color: z.string().optional(),
  secondaryColor: z.string().optional(),
  accentColor: z.string().optional(),
  emissive: z.string().optional(),
  emissiveIntensity: z.number().min(0).max(10).optional(),
  metalness: z.number().min(0).max(1).optional(),
  roughness: z.number().min(0).max(1).optional(),
  clearcoat: z.number().min(0).max(1).optional(),
  clearcoatRoughness: z.number().min(0).max(1).optional(),
  transmission: z.number().min(0).max(1).optional(),
  ior: z.number().min(1).max(2.5).optional(),
  thickness: z.number().min(0).max(5).optional(),
  opacity: z.number().min(0).max(1).optional(),
  bumpScale: z.number().min(0).max(0.5).optional(),
  envMapIntensity: z.number().min(0).max(5).optional(),
  iridescence: z.number().min(0).max(1).optional(),
  wireframe: z.boolean().optional(),
  textureEffect: z
    .enum([
      'none',
      'brushed_linear',
      'carbon_weave',
      'hex_grid',
      'knurled_metal',
      'scratched_wear',
      'condensation_droplets',
      'frost_ice',
      'rust_patina',
      'marble_veins',
      'wood_grain',
      'noise_grain',
      'striped_bands',
      'gradient_fade',
      'grid_cyber',
      'hammered_metal',
      'dot_matrix',
      'glowing_circuits',
    ])
    .optional(),
  textureEffects: z
    .array(
      z.enum([
        'none',
        'brushed_linear',
        'carbon_weave',
        'hex_grid',
        'knurled_metal',
        'scratched_wear',
        'condensation_droplets',
        'frost_ice',
        'rust_patina',
        'marble_veins',
        'wood_grain',
        'noise_grain',
        'striped_bands',
        'gradient_fade',
        'grid_cyber',
        'hammered_metal',
        'dot_matrix',
        'glowing_circuits',
      ])
    )
    .optional()
    .describe('Stack multiple procedural texture effects (e.g. ["brushed_linear", "condensation_droplets"])'),
  textureScale: z.number().min(0.25).max(10).optional(),
  textureIntensity: z.number().min(0.15).max(2).optional(),
});

const labelDecalSchema = z.object({
  text: z.string().min(1).max(60),
  subtext: z.string().max(60).optional(),
  color: z.string().optional(),
  bgColor: z.string().optional(),
  accentColor: z.string().optional(),
  fontSize: z.number().int().min(16).max(220).optional(),
  vertical: z.boolean().optional(),
});

server.tool(
  'create_3d_model',
  'Create, color, texture, animate, and render studio-grade offline PBR 3D models using bundled Babylon.js 9.40 (ACES tone mapping, procedural softbox IBL, FXAA, bloom) OR optional real Blender (EEVEE / Cycles) via engine="blender". Supports multi-part presets (water_bottle with cutaway internal filter core, soda_can, smartphone, mug, trophy, planet_ringed, gem_crystal), custom multi-part assemblies ("parts"), importing .glb/.gltf/.obj (plus .blend/.fbx with Blender), raw Babylon.js ("customJs"), or raw bpy ("blenderScript"). Includes 26 PBR material presets, 18 stackable 1024x1024 procedural texture effects, wrapped label decals, 9 studio lighting rigs, 7 animations, PNG/WebM/MOV alpha output, 4-angle QA preview sheet, and real .glb export.',
  {
    engine: z
      .enum(['auto', 'babylon', 'blender'])
      .optional()
      .describe('Rendering backend: "babylon" (fast offline WebGL PBR + bloom), "blender" (real Blender EEVEE/Cycles), or "auto" (uses Blender for .blend/.fbx/blenderScript, else Babylon.js)'),
    renderEngine: z
      .enum(['EEVEE', 'CYCLES'])
      .optional()
      .describe('When engine="blender": choose EEVEE (fast) or CYCLES (raytraced)'),
    samples: z.number().int().min(8).max(256).optional().describe('Render sample count when engine="blender"'),
    blenderScript: z
      .string()
      .optional()
      .describe('Optional raw bpy Python body executed inside Blender with { bpy, root, make_pbr_mat, create_lathe_object, math, Vector }'),
    preset: z
      .enum([
        'water_bottle',
        'soda_can',
        'smartphone',
        'mug',
        'potion_flask',
        'speaker',
        'trophy',
        'sword',
        'planet_ringed',
        'gem_crystal',
        'shield_badge',
      ])
      .optional(),
    parts: z
      .array(
        z.object({
          name: z.string().optional(),
          shape: z.enum([
            'box',
            'rounded_box',
            'cylinder',
            'capsule',
            'sphere',
            'torus',
            'cone',
            'lathe',
            'extrude',
            'tube',
            'ring',
            'icosahedron',
            'octahedron',
            'dodecahedron',
          ]),
          size: z.tuple([z.number(), z.number(), z.number()]).optional(),
          radius: z.number().positive().optional(),
          topRadius: z.number().min(0).optional(),
          bottomRadius: z.number().min(0).optional(),
          height: z.number().positive().optional(),
          tubeRadius: z.number().positive().optional(),
          bevel: z.number().min(0).optional(),
          depth: z.number().positive().optional(),
          radialSegments: z.number().int().min(6).max(128).optional(),
          points: z.array(z.union([z.tuple([z.number(), z.number()]), z.tuple([z.number(), z.number(), z.number()])])).optional(),
          position: z.tuple([z.number(), z.number(), z.number()]).optional(),
          rotationDeg: z.tuple([z.number(), z.number(), z.number()]).optional(),
          scale: z.tuple([z.number(), z.number(), z.number()]).optional(),
          material: makeMaterialConfigSchema().optional(),
          explodeOffset: z.tuple([z.number(), z.number(), z.number()]).optional(),
        })
      )
      .optional()
      .describe('Build any custom multi-part 3D model procedurally'),
    modelPath: z.string().optional().describe('Optional path to import and re-material/render an existing .glb, .gltf, or .obj'),
    customJs: z
      .string()
      .optional()
      .describe('Raw Babylon.js JS body receiving ctx = { BABYLON, scene, root, makeMaterial, makeLabelTexture, params, accentColor }. May return (tSec, progress) => void.'),
    params: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
    material: makeMaterialConfigSchema().optional().describe('Global PBR material & stacked procedural texture effects'),
    accentColor: z.string().optional(),
    label: labelDecalSchema.optional().describe('Crisp text decal wrapped onto the model or screen'),
    showInternalCore: z.boolean().optional().describe('For water_bottle preset: cutaway translucent shell revealing glowing filter core'),
    lighting: z
      .enum([
        'studio_dark',
        'studio_bright',
        'cyber_neon',
        'golden_hour',
        'arctic_ice',
        'underwater',
        'dramatic_rim',
        'sunset_warm',
        'clean_flat',
      ])
      .default('studio_dark'),
    animation: z
      .enum(['turntable_360', 'hero_float', 'pendulum', 'reveal_zoom', 'pulse_glow', 'explode_parts', 'static_still'])
      .optional(),
    durationSec: z.number().min(0.5).max(20).optional(),
    fps: z.number().int().min(12).max(60).optional(),
    width: z.number().int().min(128).max(3840).optional(),
    height: z.number().int().min(128).max(3840).optional(),
    outputFormat: z.enum(['png_alpha', 'png', 'webm_alpha', 'mov_alpha', 'mp4']).default('webm_alpha'),
    backgroundColor: z.string().optional(),
    cameraDistance: z.number().min(1.5).max(20).optional(),
    cameraHeight: z.number().min(-5).max(10).optional(),
    fov: z.number().min(15).max(90).optional(),
    exportGlb: z.boolean().default(false).describe('Also save a real binary .glb 3D model file'),
    createPreviewSheet: z.boolean().default(true).describe('Also save a 4-angle QA preview PNG'),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  async (params) => {
    try {
      return okJson(await create3DModel(params));
    } catch (err) {
      logEvent('error', 'vfx', 'model3d_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'render_with_blender',
  'Render photorealistic 3D models and animations directly using locally installed Blender (EEVEE or Cycles, Principled BSDF PBR + procedural Voronoi/Noise/Checker bump nodes, 3-point softbox AREA lighting, AgX color management). Supports built-in presets (water_bottle, gem_crystal, soda_can), importing .blend/.glb/.gltf/.obj/.fbx files, or running custom bpy Python scripts. Exports transparent PNG/WebM/MOV alpha, MP4, optional .glb, and a 4-angle QA preview sheet.',
  {
    preset: z.enum(['water_bottle', 'gem_crystal', 'soda_can']).optional(),
    modelPath: z.string().optional().describe('Path to a .blend, .glb, .gltf, .obj, or .fbx file'),
    blenderScript: z
      .string()
      .optional()
      .describe('Optional raw bpy Python script with { bpy, root, make_pbr_mat, create_lathe_object, math, Vector }'),
    color: z.string().optional().describe('Hex base color e.g. #0b4f82'),
    accentColor: z.string().optional().describe('Hex accent/rim/LED color e.g. #00e5ff'),
    materialPreset: z
      .enum([
        'brushed_steel',
        'polished_chrome',
        'titanium',
        'anodized_aluminum',
        'gold',
        'copper',
        'rose_gold',
        'matte_obsidian',
        'glossy_plastic',
        'matte_plastic',
        'clear_glass',
        'tinted_glass',
        'frosted_glass',
        'water_liquid',
        'ice_crystal',
        'carbon_fiber',
        'ceramic',
        'emissive_neon',
      ])
      .optional(),
    showInternalCore: z.boolean().optional().describe('For water_bottle: cutaway glass shell revealing internal filter core'),
    textureEffect: z
      .enum(['none', 'brushed_linear', 'condensation_droplets', 'frost_ice', 'scratched_wear', 'carbon_weave', 'noise_grain'])
      .optional(),
    lighting: z.enum(['studio_dark', 'studio_bright', 'golden_hour', 'cyber_neon']).optional(),
    animation: z.enum(['turntable_360', 'hero_float', 'explode_parts', 'static_still']).optional(),
    renderEngine: z.enum(['EEVEE', 'CYCLES']).default('EEVEE'),
    samples: z.number().int().min(8).max(256).optional(),
    durationSec: z.number().min(0.5).max(20).optional(),
    fps: z.number().int().min(12).max(60).optional(),
    width: z.number().int().min(128).max(3840).optional(),
    height: z.number().int().min(128).max(3840).optional(),
    outputFormat: z.enum(['png_alpha', 'png', 'webm_alpha', 'mov_alpha', 'mp4']).default('png_alpha'),
    backgroundColor: z.string().optional(),
    exportGlb: z.boolean().default(false),
    createPreviewSheet: z.boolean().default(true),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  async (params) => {
    try {
      const info = detectBlender();
      if (!info.available) {
        return errJson('Blender is not installed on this machine. Install Blender (https://www.blender.org) or use engine="babylon" in create_3d_model.');
      }
      return okJson(await renderWithBlender(params));
    } catch (err) {
      logEvent('error', 'vfx', 'blender_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'create_thumbnail',
  'Generate a crisp 1280x720 YouTube thumbnail PNG (or TikTok cover image) from a video frame, custom image, gradient, or completely custom HTML/CSS/SVG/Canvas markup (layout="custom_html" with {{bgDataUrl}} placeholder).',
  {
    videoPath: z.string().optional().describe('Extract background frame from this video'),
    frameTimeSec: z.number().min(0).optional(),
    imagePath: z.string().optional().describe('Custom background image'),
    title: z.string().min(1).max(80),
    subtitle: z.string().max(100).optional(),
    badgeText: z.string().max(24).optional(),
    accentColor: z.string().optional(),
    backgroundColor: z.string().optional(),
    layout: z.enum(['left_bold', 'center_impact', 'split_contrast', 'custom_html']).default('left_bold'),
    customHtml: z.string().optional().describe('Full 1280x720 HTML/CSS/SVG/Canvas thumbnail when layout="custom_html" (supports {{bgDataUrl}})'),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  async (params) => {
    try {
      return okJson(await createThumbnail(params));
    } catch (err) {
      return errJson(err);
    }
  }
);

/* ---------------- 5. Full Video Studio & Editor ---------------- */

server.tool(
  'edit_video',
  'Full non-destructive timeline video editor: accepts any recorded video(s), images, and/or color cards, auto-cuts silence/dead air (jump cuts), trims, speeds/reverses/crops/flips/rotates, reframes to 9:16/16:9/1:1/4:5 (crop_center, blur_background, fit_pad), joins with 17 xfade transitions, color-grades (9 presets + sliders + grain + vignette), applies timed VFX (zoom_punch, camera_shake, rgb_glitch, flash_white, flash_black, blur_soft, glow_bloom, motion_trail), composites alpha VFX overlays & webcam PiP (with optional green-screen chromaKey + blend modes), burns animated ASS captions, adds retention progress bar & live audio waveform, mixes voiceover + ducked music + SFX cues with -14 LUFS loudness normalization!',
  {
    clips: z.array(
      z.object({
        path: z.string().optional().describe('Path to video or image (omit for solid color card)'),
        durationSec: z.number().positive().optional(),
        backgroundColor: z.string().optional(),
        startSec: z.number().min(0).optional(),
        endSec: z.number().positive().optional(),
        speed: z.number().min(0.25).max(4).optional(),
        reverse: z.boolean().optional(),
        flipH: z.boolean().optional(),
        flipV: z.boolean().optional(),
        rotateDeg: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional(),
        mute: z.boolean().optional(),
        volume: z.number().min(0).max(3).optional(),
        kenBurns: z.boolean().optional(),
        crop: z
          .object({ x: z.number().int().min(0), y: z.number().int().min(0), width: z.number().int().min(16), height: z.number().int().min(16) })
          .optional(),
        removeSilence: z
          .union([
            z.boolean(),
            z.object({
              thresholdDb: z.number().optional(),
              minSilenceSec: z.number().optional(),
              paddingSec: z.number().optional(),
            }),
          ])
          .optional()
          .describe('Auto-detect and jump-cut dead air out of this clip'),
        transitionOut: z
          .enum([
            'none',
            'fade',
            'fadeblack',
            'fadewhite',
            'wipeleft',
            'wiperight',
            'wipeup',
            'wipedown',
            'slideleft',
            'slideright',
            'circleopen',
            'circleclose',
            'pixelize',
            'radial',
            'smoothleft',
            'zoomin',
            'dissolve',
            'hblur',
          ])
          .optional(),
        transitionDurationSec: z.number().min(0.15).max(1.5).optional(),
      })
    ),
    format: z.enum(['vertical_9x16', 'landscape_16x9', 'square_1x1', 'portrait_4x5', 'custom']).default('vertical_9x16'),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    fps: z.number().int().min(15).max(60).default(30),
    fitMode: z.enum(['crop_center', 'blur_background', 'fit_pad']).default('crop_center'),
    padColor: z.string().optional(),
    colorGrade: z
      .enum([
        'none',
        'auto_enhance',
        'cinematic_teal_orange',
        'moody_dark',
        'crisp_bright',
        'vintage_film',
        'warm_golden',
        'cyberpunk_neon',
        'noir_bw',
        'duotone_bw_red',
        'sunset_glow',
        'arctic_cool',
        'pastel_soft',
        'high_contrast_punch',
      ])
      .default('none'),
    brightness: z.number().min(-0.5).max(0.5).optional(),
    contrast: z.number().min(0.5).max(2).optional(),
    saturation: z.number().min(0).max(3).optional(),
    gamma: z.number().min(0.5).max(2).optional(),
    sharpness: z.number().min(0).max(2).optional(),
    vignette: z.boolean().optional(),
    filmGrain: z.number().min(0).max(40).optional(),
    anamorphicBars: z.boolean().optional().describe('Add 2.39:1 cinematic letterbox bars'),
    privacyBlurs: z
      .array(
        z.object({
          x: z.number().int().min(0),
          y: z.number().int().min(0),
          width: z.number().int().min(16),
          height: z.number().int().min(16),
          startSec: z.number().min(0).optional(),
          endSec: z.number().positive().optional(),
          sigma: z.number().min(4).max(40).optional(),
        })
      )
      .optional()
      .describe('Blur sensitive regions (passwords, emails, API keys, faces) during time windows'),
    spotlights: z
      .array(
        z.object({
          x: z.number().int().min(0),
          y: z.number().int().min(0),
          width: z.number().int().min(16),
          height: z.number().int().min(16),
          startSec: z.number().min(0).optional(),
          endSec: z.number().positive().optional(),
          dim: z.number().min(0.1).max(0.9).optional(),
          borderColor: z.string().optional(),
        })
      )
      .optional()
      .describe('Dim surrounding frame and highlight a target rectangle'),
    autoBeatSync: z
      .object({
        audioPath: z.string().optional(),
        effect: z.enum(['zoom_punch', 'flash_white', 'camera_shake', 'rgb_glitch']),
        strongDropsOnly: z.boolean().optional(),
        pulseDurationSec: z.number().min(0.08).max(0.45).optional(),
        intensity: z.number().min(0.2).max(2).optional(),
        maxHits: z.number().int().min(1).max(40).optional(),
      })
      .optional()
      .describe('Automatically sync zoom_punch/flash/shake/glitch hits to real detected music beats!'),
    vfxEvents: z
      .array(
        z.object({
          type: z.enum([
            'zoom_punch',
            'camera_shake',
            'rgb_glitch',
            'vhs_retro',
            'flash_white',
            'flash_black',
            'blur_soft',
            'glow_bloom',
            'motion_trail',
          ]),
          startSec: z.number().min(0),
          endSec: z.number().positive(),
          intensity: z.number().min(0.2).max(2).optional(),
        })
      )
      .optional(),
    overlays: z
      .array(
        z.object({
          path: z.string(),
          startSec: z.number().min(0).optional(),
          endSec: z.number().positive().optional(),
          x: z.union([z.number(), z.string()]).optional(),
          y: z.union([z.number(), z.string()]).optional(),
          width: z.number().int().optional(),
          height: z.number().int().optional(),
          opacity: z.number().min(0).max(1).optional(),
          motion: z.enum(['none', 'slide_in_left', 'slide_in_right', 'slide_in_bottom', 'float_bob', 'pop_in', 'bounce', 'shake_funny']).optional(),
          chromaKey: z
            .object({
              color: z.string().optional(),
              similarity: z.number().optional(),
              blend: z.number().optional(),
            })
            .optional(),
          blendMode: z.enum(['normal', 'screen', 'add', 'multiply', 'overlay']).optional(),
          loop: z.boolean().optional(),
        })
      )
      .optional(),
    captions: captionOptionsSchema.optional(),
    progressBar: z
      .object({
        enabled: z.boolean(),
        color: z.string().optional(),
        heightPx: z.number().int().optional(),
        position: z.enum(['top', 'bottom']).optional(),
      })
      .optional(),
    waveform: z
      .object({
        enabled: z.boolean(),
        color: z.string().optional(),
        heightPx: z.number().int().optional(),
        position: z.enum(['top', 'bottom', 'center']).optional(),
        mode: z.enum(['line', 'p2p', 'cline']).optional(),
      })
      .optional(),
    voiceoverPath: z.string().optional(),
    voiceoverVolume: z.number().optional(),
    musicPath: z.string().optional(),
    musicVolume: z.number().optional(),
    musicLoop: z.boolean().optional(),
    duckMusic: z.boolean().optional(),
    sfxEvents: z
      .array(z.object({ path: z.string(), atSec: z.number().min(0), volume: z.number().optional() }))
      .optional(),
    denoiseOriginalAudio: z.boolean().optional(),
    normalizeAudio: z.boolean().optional(),
    quality: z.enum(['draft_fast', 'shorts_tiktok', 'youtube_1080p', 'youtube_4k', 'high_bitrate']).default('shorts_tiktok'),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  async (params) => {
    try {
      return okJson(await editVideo(params));
    } catch (err) {
      logEvent('error', 'video', 'edit_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'create_video',
  'Quick storyboard video creator for simple text/image slideshows or basic trim/resize. For full editing, transitions, VFX, animated captions, color grading, overlays, and audio mixing, use edit_video.',
  {
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
    format: z.enum(['vertical_9x16', 'landscape_16x9', 'square_1x1']).default('vertical_9x16'),
    fps: z.number().int().min(15).max(60).default(30),
    sourceVideoPath: z.string().optional(),
    trimStartSec: z.number().min(0).optional(),
    trimDurationSec: z.number().positive().optional(),
    overlayText: z.string().optional(),
    audioPath: z.string().optional(),
    scenes: z
      .array(
        z.object({
          imagePath: z.string().optional(),
          durationSec: z.number().min(1).max(120),
          text: z.string().optional(),
          subtext: z.string().optional(),
          backgroundColor: z.string().optional(),
          textColor: z.string().optional(),
          zoom: z.boolean().optional(),
        })
      )
      .optional(),
  },
  async (params) => {
    try {
      return okJson(await createVideo(params));
    } catch (err) {
      logEvent('error', 'video', 'create_video', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'inspect_video',
  'Inspect a local video file with FFprobe to check duration, resolution, codecs, fps, file size, and YouTube/Shorts/TikTok compatibility.',
  {
    filePath: z.string().describe('Absolute path to the video file'),
  },
  async ({ filePath }) => {
    try {
      return okJson(await inspectVideo(filePath));
    } catch (err) {
      return errJson(err);
    }
  }
);

/* ---------------- 6. Publishing ---------------- */

server.tool(
  'upload_youtube_video',
  'Upload a video (and optional custom thumbnail via thumbnailPath) to a connected YouTube account in either browser sign-in mode (YouTube Studio) or OAuth API mode (YouTube Data API v3). Requires AI posting enabled in YouAndTik Management.',
  {
    accountId: z.string().optional(),
    filePath: z.string(),
    title: z.string().min(1).max(100),
    description: z.string().max(5000).optional(),
    tags: z.array(z.string()).max(50).optional(),
    categoryId: z.string().optional(),
    privacyStatus: z.enum(['private', 'unlisted', 'public']).optional(),
    madeForKids: z.boolean().optional(),
    thumbnailPath: z.string().optional().describe('Optional .png/.jpg/.webp custom thumbnail (uploaded in both browser session & OAuth API modes)'),
    publishAt: z.string().optional(),
  },
  async (params) => {
    try {
      const target = resolveAccount('youtube', params.accountId);
      const result =
        (target.authType ?? 'oauth') === 'browser_session'
          ? await uploadYouTubeViaBrowser(params)
          : await uploadYouTubeVideo(params);
      return okJson(result);
    } catch (err) {
      logEvent('error', 'mcp', 'upload_youtube_video', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'query_tiktok_creator_info',
  'Query live creator posting capabilities, allowed privacy levels, and max video duration for an OAuth-connected TikTok account.',
  {
    accountId: z.string().optional(),
  },
  async ({ accountId }) => {
    try {
      return okJson(await queryTikTokCreatorInfo(accountId));
    } catch (err) {
      return errJson(err);
    }
  }
);

server.tool(
  'upload_tiktok_video',
  'Upload an MP4 video (and optional custom cover image via thumbnailPath in browser session mode) to a connected TikTok account (saved browser session by default, or TikTok Content Posting API v2 for OAuth accounts). Requires AI posting enabled in YouAndTik Management.',
  {
    accountId: z.string().optional(),
    filePath: z.string(),
    mode: z.enum(['inbox_draft', 'direct_post']).optional(),
    title: z.string().max(2200).optional(),
    privacyLevel: z
      .enum(['SELF_ONLY', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'PUBLIC_TO_EVERYONE'])
      .optional(),
    disableComment: z.boolean().optional(),
    disableDuet: z.boolean().optional(),
    disableStitch: z.boolean().optional(),
    videoCoverTimestampMs: z.number().int().min(0).optional(),
    thumbnailPath: z.string().optional().describe('Optional .png/.jpg/.webp custom cover image uploaded via TikTok Studio "Edit cover" (browser session mode)'),
    pollStatus: z.boolean().optional(),
  },
  async (params) => {
    try {
      const target = resolveAccount('tiktok', params.accountId);
      const result =
        (target.authType ?? 'oauth') === 'browser_session'
          ? await uploadTikTokViaBrowser(params)
          : await uploadTikTokVideo(params);
      return okJson(result);
    } catch (err) {
      logEvent('error', 'mcp', 'upload_tiktok_video', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

server.tool(
  'check_tiktok_publish_status',
  'Check the processing/publish status of a TikTok API upload by its publish_id.',
  {
    accountId: z.string().optional(),
    publishId: z.string(),
  },
  async ({ accountId, publishId }) => {
    try {
      return okJson(await fetchTikTokPublishStatus(accountId, publishId));
    } catch (err) {
      return errJson(err);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logEvent('info', 'mcp', 'server_connected', 'External AI agent connected to YouAndTik Studio MCP v3.0.2 (38 tools).');
}

main().catch((err) => {
  const msg = err instanceof Error ? err.stack || err.message : String(err);
  logEvent('error', 'mcp', 'server_fatal', msg);
  process.stderr.write(`[youandtik-mcp] Fatal error: ${msg}\n`);
  process.exit(1);
});
