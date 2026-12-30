#!/usr/bin/env node
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  analyzeAudioQuality,
  extractAudioFromVideo,
  generateProceduralAudio,
  generateVoiceover,
  listVoices,
  mixAudioTracks,
  type GenerateAudioInput,
} from './core/audio.js';
import { analyzeAudioBeats } from './core/beats.js';
import { detectBlender, renderWithBlender, type BlenderRenderInput } from './core/blender.js';
import {
  uploadTikTokViaBrowser,
  uploadYouTubeViaBrowser,
  verifyBrowserAccount,
} from './core/browser.js';
import { getOAuthConfigStatus, loadEnvFiles } from './core/config.js';
import { editVideo, type EditVideoInput } from './core/editor.js';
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
import { saveReactionAsset, searchMedia, searchSfx } from './core/media-search.js';
import { getStudioSubdir, safeFileName } from './core/media-bin.js';
import { create3DModel, type Create3DModelInput } from './core/model3d.js';
import { testAccountConnection } from './core/oauth.js';
import { runCustomFfmpeg, transcribeAudioFile } from './core/pro-tools.js';
import { scanLongFootage } from './core/scanner.js';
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
import { createTransition, type CreateTransitionInput } from './core/transitions.js';
import {
  buildAssCaptions,
  createThumbnail,
  createVfxAnimation,
  extractFrames,
  type CaptionOptions,
  type CreateVfxInput,
} from './core/vfx.js';
import { checkVideoTools, createVideo, inspectVideo } from './core/video.js';
import { uploadYouTubeVideo } from './core/youtube.js';

loadEnvFiles();

const IS_SLIM_MODE = (process.env.YOUANDTIK_MODE || '').trim().toLowerCase() === 'slim';
const SLIM_TOOLS = new Set([
  'list_connected_accounts',
  'check_video_tools',
  'record_media',
  'generate_voiceover',
  'generate_audio',
  'search_media',
  'create_vfx_animation',
  'create_transition',
  'create_3d_model',
  'create_thumbnail',
  'edit_video',
  'extract_frames',
  'run_ffmpeg',
  'upload_youtube_video',
  'upload_tiktok_video',
]);

// Modern MCP 2025/2026 tool annotations (helps Claude Desktop / Claude Code / Antigravity distinguish read-only vs publish/destructive tools)
const READ_ONLY: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const READ_NET: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const CREATE_LOCAL: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const SEARCH_NET: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const DESTRUCTIVE_LOCAL: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const PUBLISH_EXT: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

// Compact JSON (no pretty-print indentation) saves ~35% output tokens on every tool response!
function okJson(payload: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
  };
}

function errJson(err: unknown) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }],
  };
}

const server = new McpServer({
  name: 'youandtik',
  version: '4.1.0',
});

let registeredCount = 0;

function registerTool<T extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: T,
  annotations: ToolAnnotations,
  handler: (params: z.infer<z.ZodObject<T>>) => Promise<ReturnType<typeof okJson> | ReturnType<typeof errJson>>
) {
  if (IS_SLIM_MODE && !SLIM_TOOLS.has(name)) return;
  registeredCount += 1;
  server.registerTool(
    name,
    {
      description,
      inputSchema: shape,
      annotations,
    },
    handler as never
  );
}

// Compact passthrough object factory — cuts ~70% schema token overhead while preserving full Claude compatibility (zero $ref/patternProperties)
const anyObj = (desc: string) => z.object({}).passthrough().describe(desc);

/* ---------------- 1. Accounts & System ---------------- */

registerTool(
  'list_connected_accounts',
  'List connected YouTube/TikTok accounts and studio defaults (no secrets).',
  {
    platform: z.enum(['youtube', 'tiktok']).optional(),
  },
  READ_ONLY,
  async ({ platform }) => {
    try {
      const accounts = listPublicAccounts(platform);
      const oauthConfig = getOAuthConfigStatus();
      const settings = getSettings();
      logEvent('info', 'mcp', 'list_connected_accounts', `Listed ${accounts.length} account(s).`);
      return okJson({
        accounts,
        defaults: {
          youtubePrivacy: settings.youtubeDefaultPrivacy,
          tiktokMode: settings.tiktokDefaultMode,
          tiktokPrivacy: settings.tiktokDefaultPrivacy,
          outputDirectory: settings.outputDirectory,
        },
        oauthAppConfigured: { youtube: oauthConfig.youtubeConfigured, tiktok: oauthConfig.tiktokConfigured },
      });
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'get_account_status',
  'Verify a connected YouTube/TikTok account live.',
  { accountId: z.string() },
  READ_NET,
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

registerTool(
  'check_video_tools',
  'Check FFmpeg/FFprobe availability and output folders.',
  {},
  READ_ONLY,
  async () => {
    try {
      return okJson(await checkVideoTools());
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'list_recent_activity',
  'Read recent logged studio activity events.',
  { limit: z.number().int().min(1).max(100).default(15) },
  READ_ONLY,
  async ({ limit }) => {
    try {
      const events = readRecentEvents(limit).map((e) => ({
        t: e.timestamp,
        level: e.level,
        source: e.source,
        action: e.action,
        message: e.message,
      }));
      return okJson({ events });
    } catch (err) {
      return errJson(err);
    }
  }
);

/* ---------------- 2. Recording & Analysis ---------------- */

registerTool(
  'list_capture_devices',
  'List webcams, microphones, virtual audio cables, and screen capture support.',
  {},
  READ_ONLY,
  async () => {
    try {
      return okJson(await listCaptureDevices());
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'record_media',
  'Record screen, window/region, webcam, mic, or screen+webcam PiP (auto-stop via durationSec or action="start"/"stop"/"status").',
  {
    action: z.enum(['start', 'stop', 'status']).default('start'),
    recordingId: z.string().optional(),
    mode: z.enum(['screen', 'screen_with_audio', 'screen_webcam_pip', 'camera', 'audio_only']).default('screen_with_audio'),
    durationSec: z.number().positive().max(3600).optional(),
    fps: z.number().int().min(10).max(60).optional(),
    audioDevice: z.string().optional(),
    videoDevice: z.string().optional(),
    windowTitle: z.string().optional(),
    region: z.object({ x: z.number().int(), y: z.number().int(), width: z.number().int(), height: z.number().int() }).optional(),
    pipCorner: z.enum(['bottom_right', 'bottom_left', 'top_right', 'top_left']).optional(),
    pipWidthPx: z.number().int().min(160).max(640).optional(),
    showCursor: z.boolean().optional(),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      if (params.action === 'status') return okJson({ activeRecordings: getRecordingStatus() });
      if (params.action === 'stop') return okJson(await stopRecording(params.recordingId));
      return okJson(await startOrRecordCapture(params));
    } catch (err) {
      logEvent('error', 'record', 'record_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'detect_silence',
  'Detect dead air/pauses in video/audio for jump cuts.',
  {
    filePath: z.string(),
    thresholdDb: z.number().min(-60).max(-5).default(-32),
    minSilenceSec: z.number().min(0.15).max(10).default(0.45),
    paddingSec: z.number().min(0).max(0.5).default(0.08),
  },
  READ_ONLY,
  async ({ filePath, thresholdDb, minSilenceSec, paddingSec }) => {
    try {
      return okJson(await detectSilence(filePath, thresholdDb, minSilenceSec, paddingSec));
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'search_sfx',
  'Search & download CC sound effects (local sfx_library, Freesound, Openverse Audio) normalized to 44.1kHz WAV.',
  {
    query: z.string().min(1),
    limit: z.number().int().min(1).max(20).default(8),
    download: z.boolean().default(false),
    downloadIndex: z.number().int().min(0).default(0),
    maxDurationSec: z.number().positive().max(120).optional(),
  },
  SEARCH_NET,
  async (params) => {
    try {
      return okJson(await searchSfx(params));
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'search_media',
  'Find & download images, photos, GIFs, stickers, memes, stock MP4 B-roll, or emojis (local, Openverse, Imgflip, Wikimedia, Pexels/Pixabay/Giphy, Twemoji). Supports removeBackground cutout.',
  {
    query: z.string().min(1),
    kind: z.enum(['any', 'image', 'photo', 'gif', 'sticker', 'meme', 'video', 'emoji']).default('any'),
    limit: z.number().int().min(1).max(20).default(8),
    download: z.boolean().default(false),
    downloadIndex: z.number().int().min(0).default(0),
    removeBackground: z.boolean().default(false),
    bgTolerance: z.number().min(10).max(120).default(42),
  },
  SEARCH_NET,
  async (params) => {
    try {
      return okJson(await searchMedia(params));
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'save_reaction_asset',
  'Save a local image/sticker (optional background removal) or custom SFX to permanent library.',
  {
    filePath: z.string(),
    kind: z.enum(['reaction', 'sfx']),
    name: z.string().min(1).max(60),
    removeBackground: z.boolean().default(false),
    bgTolerance: z.number().min(10).max(120).default(42),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await saveReactionAsset(params));
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'scan_long_footage',
  'Fast audio+keyframe scanner for long VODs/gameplay: finds top hype moments, builds 1 stamped contact sheet PNG, and optionally exports lossless clips.',
  {
    filePath: z.string(),
    maxHighlights: z.number().int().min(1).max(24).default(12),
    clipDurationSec: z.number().min(4).max(90).default(16),
    minGapSec: z.number().min(2).max(300).optional(),
    scanVideoScenes: z.boolean().default(true),
    sceneThreshold: z.number().min(0.1).max(0.9).default(0.3),
    createContactSheet: z.boolean().default(true),
    exportTopClipsDir: z.string().optional(),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await scanLongFootage(params));
    } catch (err) {
      logEvent('error', 'video', 'scan_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'extract_frames',
  'Extract PNG keyframes and optional tiled contact sheet from a video for visual QA.',
  {
    videoPath: z.string(),
    count: z.number().int().min(1).max(12).default(6),
    timestampsSec: z.array(z.number().min(0)).optional(),
    createContactSheet: z.boolean().default(true),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await extractFrames(params));
    } catch (err) {
      return errJson(err);
    }
  }
);

/* ---------------- 3. Audio & Voice Studio ---------------- */

registerTool(
  'list_voices',
  'List available TTS voices (compact list; filter by locale e.g. "en-US").',
  {
    localeFilter: z.string().optional(),
    limit: z.number().int().min(1).max(120).default(20),
  },
  READ_ONLY,
  async ({ localeFilter, limit }) => {
    try {
      const res = await listVoices(localeFilter);
      const sliced = res.voices.slice(0, limit).map((v) => ({ id: v.shortName, gender: v.gender, locale: v.locale }));
      return okJson({ edgeTtsAvailable: res.edgeTtsAvailable, totalMatching: res.voices.length, voices: sliced });
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'generate_voiceover',
  'Generate studio-mastered voiceover MP3 + .words.json (ElevenLabs/OpenAI/edge-tts BrianNeural/SAPI).',
  {
    text: z.string().min(1),
    voice: z.string().optional(),
    rate: z.string().optional(),
    pitch: z.string().optional(),
    volume: z.string().optional(),
    mastering: z.enum(['studio_broadcast', 'warm_podcast', 'crisp_creator', 'cinematic_trailer', 'raw']).default('studio_broadcast'),
    naturalPauses: z.boolean().default(true),
    styleInstruction: z.string().optional(),
    engine: z.enum(['auto', 'elevenlabs', 'openai', 'edge-tts', 'windows-sapi']).default('auto'),
    includeWords: z.boolean().default(false).describe('Omit inline words[] by default to save tokens; use transcriptPath'),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async ({ includeWords, ...params }) => {
    try {
      const res = await generateVoiceover(params);
      if (includeWords) return okJson(res);
      const { words, ...lean } = res;
      return okJson({ ...lean, wordCount: words.length });
    } catch (err) {
      logEvent('error', 'audio', 'tts_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'generate_audio',
  'Synthesize 44.1kHz stereo WAV offline: 45 SFX presets, 7 music beds, OR unlimited customDsp JS synth.',
  {
    kind: z.enum(['sfx', 'music']),
    preset: z.string().optional().describe('SFX: whoosh|riser|impact_boom|bass_drop|vine_boom|airhorn|glitch|pop|click|sparkle_chime|explosion|laser_zap|water_drop|splash|... Music: lofi_chill|synth_pulse|dark_ambient|trap_beat|upbeat_electronic|cinematic_drone|tension_build'),
    customDsp: z.string().optional().describe('Raw JS stereo DSP filling ctx.left/right using { left, right, n, sr, durationSec, bpm, rootMidi, intensity, rand, midiToHz }'),
    durationSec: z.number().min(0.15).max(300).optional(),
    bpm: z.number().min(40).max(220).optional(),
    intensity: z.number().min(0.2).max(1.5).optional(),
    rootMidi: z.number().int().min(24).max(96).optional(),
    seed: z.number().int().optional(),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await generateProceduralAudio(params as GenerateAudioInput));
    } catch (err) {
      logEvent('error', 'audio', 'audio_gen_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'mix_audio_tracks',
  'Mix voice/music/SFX tracks with sidechain ducking, denoise, reverb, speed, fades, and -14 LUFS normalization.',
  {
    tracks: z.array(anyObj('{path,role?:voice|music|sfx|bed,startSec?,volume?,fadeInSec?,fadeOutSec?,loop?,speed?,denoise?,reverb?}')),
    durationSec: z.number().positive().optional(),
    duckMusicUnderVoice: z.boolean().default(true),
    normalizeLufs: z.boolean().default(true),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await mixAudioTracks(params as unknown as Parameters<typeof mixAudioTracks>[0]));
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'extract_audio',
  'Extract audio from a video as WAV, MP3, or M4A.',
  {
    videoPath: z.string(),
    format: z.enum(['wav', 'mp3', 'm4a']).default('wav'),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async ({ videoPath, format, outputPath }) => {
    try {
      return okJson(await extractAudioFromVideo(videoPath, format, outputPath));
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'analyze_audio',
  'Measure LUFS, true peak, clipping, silence %, and mastering recommendations.',
  { filePath: z.string() },
  READ_ONLY,
  async ({ filePath }) => {
    try {
      return okJson(await analyzeAudioQuality(filePath));
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'analyze_audio_beats',
  'Detect BPM, beat timestamps, and drop timestamps from audio/video.',
  {
    filePath: z.string(),
    fps: z.number().int().min(10).max(60).default(30),
    maxDurationSec: z.number().positive().max(300).optional(),
    beatSensitivity: z.number().min(0.6).max(2.2).optional(),
  },
  READ_ONLY,
  async ({ filePath, fps, maxDurationSec, beatSensitivity }) => {
    try {
      const result = await analyzeAudioBeats(filePath, { fps, maxDurationSec, beatSensitivity });
      return okJson({
        filePath: result.filePath,
        durationSec: Math.round(result.durationSec * 100) / 100,
        estimatedBpm: result.estimatedBpm,
        beatCount: result.beatTimesSec.length,
        beatTimesSec: result.beatTimesSec.slice(0, 80).map((t) => Math.round(t * 100) / 100),
        strongDropsSec: result.strongDropsSec.slice(0, 40).map((t) => Math.round(t * 100) / 100),
      });
    } catch (err) {
      return errJson(err);
    }
  }
);

/* ---------------- 4. VFX, Transitions, 3D, Captions & Thumbnails ---------------- */

registerTool(
  'create_vfx_animation',
  'Piped alpha VFX renderer (webm_alpha/mov_alpha/prores_alpha/mp4, up to 120s): 19 presets, WebGL2 custom_shader (8 templates + u_prevFrame feedback), or custom_html with YTVFX v3.0 & beat reactivity.',
  {
    preset: z.string().describe('subscribe_callout|lower_third|title_card|countdown|particles_burst|embers_float|speed_lines|shockwave_ring|glitch_bars|lightning_strike|lens_flare_sweep|audio_reactor|kinetic_hook|callout_arrow|chapter_card|animated_chart|confetti_cannon|matrix_rain|like_comment_share|custom_shader|custom_html'),
    durationSec: z.number().min(0.2).max(120).default(2.5),
    fps: z.number().int().min(12).max(60).default(30),
    width: z.number().int().min(128).max(3840).default(1080),
    height: z.number().int().min(128).max(3840).default(1920),
    outputFormat: z.enum(['webm_alpha', 'mov_alpha', 'prores_alpha', 'mp4']).default('webm_alpha'),
    backgroundColor: z.string().optional(),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    handle: z.string().optional(),
    accentColor: z.string().optional(),
    audioPath: z.string().optional(),
    targetX: z.number().optional(),
    targetY: z.number().optional(),
    chapterNumber: z.string().optional(),
    chartData: z.array(z.object({ label: z.string(), value: z.number(), color: z.string().optional() })).optional(),
    shaderTemplate: z.enum(['plasma', 'aurora_sweep', 'portal_ring', 'neon_grid', 'fire_vortex', 'liquid_chrome', 'cyber_tunnel', 'caustic_water']).optional(),
    fragmentShader: z.string().optional().describe('GLSL 100 or #version 300 es; declare uniform sampler2D u_prevFrame for feedback'),
    customHtml: z.string().optional().describe('HTML/Canvas defining window.__setTime(t,f,n,audio); YTVFX v3.0 auto-injected'),
    motionBlurSamples: z.number().int().min(1).max(8).default(1),
    createPreviewSheet: z.boolean().default(true),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await createVfxAnimation(params as CreateVfxInput));
    } catch (err) {
      logEvent('error', 'vfx', 'vfx_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'create_transition',
  'Create cinema transitions offline with auto-synced SFX & preview sheet: mode="stinger" (12 alpha overlays: neon_slash|liquid_ink|shutter_blades|glitch_tear|light_leak_burn|geometric_tiles|branded_wipe|zoom_tunnel|smoke_billow|comic_halftone|glass_shatter|whip_streak + custom_html/custom_shader), mode="luma_matte" (10 grayscale maskedmerge mattes: ink_bleed|brush_sweep|radial_burst|diagonal_stripes|liquid_wave|pixel_blocks|diamond_grid|film_burn_matte|glitch_blocks|iris_portal), or mode="shader_blend" (true 2-clip WebGL2 GL-Transitions: whip_blur|zoom_through|liquid_morph|rgb_glitch_warp|swirl_vortex|flash_bloom|cube_3d|ripple_wave|film_burn|radial_blur|cross_warp|dream_dissolve + custom GLSL).',
  {
    mode: z.enum(['stinger', 'luma_matte', 'shader_blend']).default('stinger'),
    preset: z.string().optional(),
    direction: z.enum(['left', 'right', 'up', 'down', 'in', 'out']).default('right'),
    durationSec: z.number().min(0.2).max(4.0).optional(),
    fps: z.number().int().min(15).max(60).default(30),
    width: z.number().int().min(128).max(3840).optional(),
    height: z.number().int().min(128).max(3840).optional(),
    cutPoint: z.number().min(0.25).max(0.75).default(0.5),
    primaryColor: z.string().optional(),
    secondaryColor: z.string().optional(),
    accentColor: z.string().optional(),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    logoPath: z.string().optional(),
    intensity: z.number().min(0.3).max(2.0).default(1.0),
    outputFormat: z.enum(['webm_alpha', 'mov_alpha', 'prores_alpha', 'mp4']).optional(),
    customHtml: z.string().optional(),
    fragmentShader: z.string().optional().describe('For shader_blend: vec4 transition(vec2 uv) sampling u_from/u_to with u_progress; or full #version 300 es shader'),
    clipAPath: z.string().optional().describe('Required for mode="shader_blend"'),
    clipBPath: z.string().optional().describe('Required for mode="shader_blend"'),
    joinFullClips: z.boolean().default(true),
    includeSfx: z.boolean().optional(),
    sfxPreset: z.string().optional(),
    createPreviewSheet: z.boolean().default(true),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await createTransition(params as unknown as CreateTransitionInput));
    } catch (err) {
      logEvent('error', 'vfx', 'transition_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'create_split_screen',
  'Combine 2–4 videos into side_by_side, top_bottom, triple_stack, or grid_2x2 with labels.',
  {
    layout: z.enum(['side_by_side', 'top_bottom', 'triple_stack', 'grid_2x2']),
    videos: z.array(anyObj('{path,label?,startSec?,endSec?}')),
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
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await createSplitScreen(params as unknown as Parameters<typeof createSplitScreen>[0]));
    } catch (err) {
      logEvent('error', 'video', 'split_screen_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'export_subtitles',
  'Export .srt, .vtt, or animated .ass subtitles.',
  {
    format: z.enum(['srt', 'vtt', 'ass']),
    captions: anyObj('{style?:hormozi_pop|karaoke_fill|neon_glow|clean_minimal|typewriter|comic_slam|cinema_sub,wordsJsonPath?,srtPath?,segments?,scriptText?,fontSize?,primaryColor?,highlightColor?,position?,maxWordsPerGroup?}'),
    width: z.number().int().default(1080),
    height: z.number().int().default(1920),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(exportSubtitlesFile({ ...params, captions: params.captions as CaptionOptions }));
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'generate_chapters',
  'Format timed topics into YouTube description chapters.',
  {
    chapters: z.array(anyObj('{startSec,title}')),
  },
  READ_ONLY,
  async ({ chapters }) => {
    try {
      return okJson(generateYouTubeChapters(chapters as Array<{ startSec: number; title: string }>));
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'generate_captions_file',
  'Generate styled animated .ass captions.',
  {
    captions: anyObj('{style?:hormozi_pop|karaoke_fill|neon_glow|clean_minimal|typewriter|comic_slam|cinema_sub,wordsJsonPath?,srtPath?,segments?,scriptText?,fontName?,fontSize?,primaryColor?,highlightColor?,position?,maxWordsPerGroup?}'),
    width: z.number().int().default(1080),
    height: z.number().int().default(1920),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async ({ captions, width, height, outputFileName, outputPath }) => {
    try {
      const caps = captions as CaptionOptions;
      const dest = outputPath
        ? path.resolve(outputPath)
        : path.join(getStudioSubdir('vfx'), safeFileName(outputFileName || `captions-${Date.now()}.ass`, '.ass'));
      const result = buildAssCaptions(caps, width, height, dest);
      if (!result) throw new Error('No caption text/timestamps provided.');
      return okJson({ assPath: result, style: caps.style ?? 'hormozi_pop', width, height });
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'craft_effect',
  'Author, validate, and save a reusable custom effect or transition (canvas_vfx, glsl_shader, babylon_3d, ffmpeg_filter, or transition) with {{param}} & {{width}}/{{height}}.',
  {
    id: z.string().min(2).max(48),
    name: z.string().min(1).max(80),
    kind: z.enum(['canvas_vfx', 'glsl_shader', 'ffmpeg_filter', 'babylon_3d', 'transition']),
    description: z.string().min(1).max(400),
    tags: z.array(z.string()).max(12).optional(),
    params: z.array(anyObj('{name,type:string|number|color|boolean,default,description?}')).optional(),
    code: z.string().min(1),
    defaultDurationSec: z.number().min(0.2).max(120).optional(),
    defaultWidth: z.number().int().min(128).max(3840).optional(),
    defaultHeight: z.number().int().min(128).max(3840).optional(),
    defaultFps: z.number().int().min(12).max(60).optional(),
    validateRender: z.boolean().default(true),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      const res = await craftEffect(params as unknown as Parameters<typeof craftEffect>[0]);
      return okJson({
        id: res.effect.id,
        name: res.effect.name,
        kind: res.effect.kind,
        validated: res.validated,
        previewPath: res.previewPath,
      });
    } catch (err) {
      logEvent('error', 'vfx', 'craft_effect_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'list_custom_effects',
  'List saved effects/transitions in your FX Library (omits raw code by default to save tokens).',
  {
    kind: z.enum(['canvas_vfx', 'glsl_shader', 'ffmpeg_filter', 'babylon_3d', 'transition']).optional(),
    includeCode: z.boolean().default(false),
  },
  READ_ONLY,
  async ({ kind, includeCode }) => {
    try {
      const raw = listCustomEffects(kind);
      const effects = includeCode
        ? raw
        : raw.map(({ code: _c, ...meta }) => meta);
      return okJson({ count: effects.length, effects });
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'render_custom_effect',
  'Render a saved FX Library effect or transition with optional param overrides, audioPath reactivity, or inputVideoPath (for ffmpeg_filter).',
  {
    id: z.string(),
    params: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
    durationSec: z.number().min(0.2).max(120).optional(),
    width: z.number().int().min(128).max(3840).optional(),
    height: z.number().int().min(128).max(3840).optional(),
    fps: z.number().int().min(12).max(60).optional(),
    outputFormat: z.enum(['webm_alpha', 'mov_alpha', 'prores_alpha', 'mp4']).optional(),
    backgroundColor: z.string().optional(),
    audioPath: z.string().optional(),
    motionBlurSamples: z.number().int().min(1).max(8).optional(),
    createPreviewSheet: z.boolean().default(true),
    inputVideoPath: z.string().optional(),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await renderCustomEffect(params));
    } catch (err) {
      logEvent('error', 'vfx', 'render_custom_effect_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'delete_custom_effect',
  'Delete a saved custom effect from your FX Library.',
  { id: z.string() },
  DESTRUCTIVE_LOCAL,
  async ({ id }) => {
    try {
      return okJson(deleteCustomEffect(id));
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'create_3d_model',
  'Offline PBR 3D studio (Babylon.js 9.40 piped or Blender via engine="blender"): presets, custom parts, .glb/.gltf/.obj/.blend/.fbx import, customJs/blenderScript, 26 materials, 18 textures, 7 camera moves, studio floors, 3D particles, alpha/ProRes, and .glb export.',
  {
    engine: z.enum(['auto', 'babylon', 'blender']).optional(),
    renderEngine: z.enum(['EEVEE', 'CYCLES']).optional(),
    samples: z.number().int().min(8).max(256).optional(),
    blenderScript: z.string().optional(),
    preset: z.string().optional().describe('water_bottle|soda_can|smartphone|mug|potion_flask|speaker|trophy|sword|planet_ringed|gem_crystal|shield_badge'),
    parts: z.array(anyObj('{shape,size?,radius?,height?,points?,position?,rotationDeg?,scale?,material?,explodeOffset?}')).optional(),
    modelPath: z.string().optional(),
    customJs: z.string().optional().describe('Babylon.js body with ctx={BABYLON,scene,root,makeMaterial,makeLabelTexture,params,accentColor}'),
    params: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
    material: anyObj('{preset?,color?,metalness?,roughness?,transmission?,opacity?,emissive?,textureEffect?,textureEffects?:[brushed_linear|carbon_weave|condensation_droplets|frost_ice|hex_grid|knurled_metal|glowing_circuits|...]}').optional(),
    accentColor: z.string().optional(),
    label: anyObj('{text,subtext?,color?,bgColor?,accentColor?,fontSize?,vertical?}').optional(),
    showInternalCore: z.boolean().optional(),
    lighting: z.string().optional().describe('studio_dark|studio_bright|cyber_neon|golden_hour|arctic_ice|underwater|dramatic_rim'),
    animation: z.string().optional().describe('turntable_360|hero_float|pendulum|reveal_zoom|pulse_glow|explode_parts|static_still'),
    cameraMove: z.string().optional().describe('static|orbit_360|dolly_in|dolly_out|crane_up|low_hero_pan|handheld_drift'),
    groundFloor: z.enum(['none', 'matte_shadow', 'glossy_mirror']).optional(),
    atmosphereParticles: z.enum(['none', 'dust_motes', 'sparks', 'bubbles', 'snow']).optional(),
    bloom: z.boolean().optional(),
    dofFstop: z.number().min(0).max(22).optional(),
    durationSec: z.number().min(0.2).max(120).optional(),
    fps: z.number().int().min(12).max(60).optional(),
    width: z.number().int().min(128).max(3840).optional(),
    height: z.number().int().min(128).max(3840).optional(),
    outputFormat: z.enum(['png_alpha', 'png', 'webm_alpha', 'mov_alpha', 'prores_alpha', 'mp4']).default('webm_alpha'),
    backgroundColor: z.string().optional(),
    cameraDistance: z.number().optional(),
    fov: z.number().optional(),
    exportGlb: z.boolean().default(false),
    createPreviewSheet: z.boolean().default(true),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await create3DModel(params as unknown as Create3DModelInput));
    } catch (err) {
      logEvent('error', 'vfx', 'model3d_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'render_with_blender',
  'Render photoreal 3D via local Blender (EEVEE / GPU-auto CYCLES, AgX, DoF, optional bloom, .blend/.glb/.fbx/.obj import, custom bpy).',
  {
    preset: z.enum(['water_bottle', 'gem_crystal', 'soda_can']).optional(),
    modelPath: z.string().optional(),
    blenderScript: z.string().optional(),
    color: z.string().optional(),
    accentColor: z.string().optional(),
    materialPreset: z.string().optional(),
    showInternalCore: z.boolean().optional(),
    textureEffect: z.string().optional(),
    lighting: z.enum(['studio_dark', 'studio_bright', 'golden_hour', 'cyber_neon']).optional(),
    animation: z.enum(['turntable_360', 'hero_float', 'explode_parts', 'static_still']).optional(),
    cameraMove: z.enum(['static', 'orbit_360', 'dolly_in', 'dolly_out', 'crane_up', 'low_hero_pan', 'handheld_drift']).optional(),
    groundFloor: z.enum(['none', 'matte_shadow', 'glossy_mirror']).optional(),
    bloom: z.boolean().default(false),
    dofFstop: z.number().min(0).max(22).optional(),
    renderEngine: z.enum(['EEVEE', 'CYCLES']).default('EEVEE'),
    samples: z.number().int().min(8).max(256).optional(),
    durationSec: z.number().min(0.2).max(60).optional(),
    fps: z.number().int().min(12).max(60).optional(),
    width: z.number().int().min(128).max(3840).optional(),
    height: z.number().int().min(128).max(3840).optional(),
    outputFormat: z.enum(['png_alpha', 'png', 'webm_alpha', 'mov_alpha', 'prores_alpha', 'mp4']).default('png_alpha'),
    backgroundColor: z.string().optional(),
    exportGlb: z.boolean().default(false),
    createPreviewSheet: z.boolean().default(true),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      const info = detectBlender();
      if (!info.available) {
        return errJson('Blender is not installed. Install Blender or use engine="babylon" in create_3d_model.');
      }
      return okJson(await renderWithBlender(params as BlenderRenderInput));
    } catch (err) {
      logEvent('error', 'vfx', 'blender_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'create_thumbnail',
  'Render 1280x720 YouTube thumbnail / TikTok cover PNG (left_bold, center_impact, split_contrast, or custom_html with {{bgDataUrl}}).',
  {
    videoPath: z.string().optional(),
    frameTimeSec: z.number().min(0).optional(),
    imagePath: z.string().optional(),
    title: z.string().min(1).max(80),
    subtitle: z.string().max(100).optional(),
    badgeText: z.string().max(24).optional(),
    accentColor: z.string().optional(),
    backgroundColor: z.string().optional(),
    layout: z.enum(['left_bold', 'center_impact', 'split_contrast', 'custom_html']).default('left_bold'),
    customHtml: z.string().optional(),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await createThumbnail(params));
    } catch (err) {
      return errJson(err);
    }
  }
);

/* ---------------- 5. Full Video Studio & Editor ---------------- */

registerTool(
  'edit_video',
  'GPU-accelerated Rec.709/48kHz parallel timeline editor: jump-cuts, speed/optical-flow/mid-clip freeze, 57 xfade + 12 cinema transitions (whip_left/right/up/down, zoom_in_blur, flash_white_cut, glitch_cut, spin_cw), custom alpha stingers (transitionStingerPath), luma mattes (transitionMattePath), J/L-cut audio overlaps (jCutSec/lCutSec), auto transition SFX, grades + .cube LUT, keyframed overlays, blurs/spotlights, beat-sync VFX, ASS captions, waveform, progressBar, and -14 LUFS ducked audio.',
  {
    clips: z.array(anyObj('{path?,durationSec?,backgroundColor?,startSec?,endSec?,speed?,reverse?,flipH?,flipV?,rotateDeg?,mute?,volume?,kenBurns?,opticalFlowFps?,freezeAtSec?,freezeDurationSec?,crop?,removeSilence?,transitionOut?,transitionDurationSec?,transitionStingerPath?,transitionCutPoint?,transitionMattePath?,transitionXfadeExpr?,transitionSfx?:auto|none|whoosh|swipe_fast|glitch|impact_boom|path,transitionSfxVolume?,jCutSec?,lCutSec?}')),
    format: z.enum(['vertical_9x16', 'landscape_16x9', 'square_1x1', 'portrait_4x5', 'custom']).default('vertical_9x16'),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    fps: z.number().int().min(15).max(120).default(30),
    fitMode: z.enum(['crop_center', 'blur_background', 'fit_pad']).default('crop_center'),
    padColor: z.string().optional(),
    colorGrade: z.string().default('none').describe('none|auto_enhance|cinematic_teal_orange|moody_dark|crisp_bright|vintage_film|warm_golden|cyberpunk_neon|noir_bw|duotone_bw_red|sunset_glow|arctic_cool|high_contrast_punch'),
    lutPath: z.string().optional(),
    customVideoFilter: z.string().optional(),
    customAudioFilter: z.string().optional(),
    hwAccel: z.boolean().default(true),
    brightness: z.number().optional(),
    contrast: z.number().optional(),
    saturation: z.number().optional(),
    vignette: z.boolean().optional(),
    filmGrain: z.number().optional(),
    anamorphicBars: z.boolean().optional(),
    privacyBlurs: z.array(anyObj('{x,y,width,height,startSec?,endSec?,sigma?}')).optional(),
    spotlights: z.array(anyObj('{x,y,width,height,startSec?,endSec?,dim?,borderColor?}')).optional(),
    autoBeatSync: anyObj('{audioPath?,effect:zoom_punch|flash_white|camera_shake|rgb_glitch,strongDropsOnly?,pulseDurationSec?,intensity?,maxHits?}').optional(),
    vfxEvents: z.array(anyObj('{type:zoom_punch|camera_shake|rgb_glitch|vhs_retro|flash_white|flash_black|blur_soft|glow_bloom|motion_trail,startSec,endSec,intensity?}')).optional(),
    overlays: z.array(anyObj('{path,startSec?,endSec?,x?,y?,width?,height?,opacity?,rotationDeg?,keyframes?:[{t,x?,y?,rotationDeg?}],motion?,chromaKey?,blendMode?,loop?}')).optional(),
    captions: anyObj('{style?:hormozi_pop|karaoke_fill|neon_glow|clean_minimal|typewriter|comic_slam|cinema_sub,wordsJsonPath?,srtPath?,segments?,scriptText?,fontSize?,primaryColor?,highlightColor?,position?,maxWordsPerGroup?}').optional(),
    progressBar: anyObj('{enabled,color?,heightPx?,position?:top|bottom}').optional(),
    waveform: anyObj('{enabled,color?,heightPx?,position?,mode?:line|p2p|cline}').optional(),
    voiceoverPath: z.string().optional(),
    voiceoverVolume: z.number().optional(),
    musicPath: z.string().optional(),
    musicVolume: z.number().optional(),
    musicLoop: z.boolean().optional(),
    duckMusic: z.boolean().optional(),
    sfxEvents: z.array(anyObj('{path,atSec,volume?}')).optional(),
    denoiseOriginalAudio: z.boolean().optional(),
    normalizeAudio: z.boolean().optional(),
    audioCrossfadeCurve: z.enum(['qsin', 'exp', 'tri', 'log', 'nofade']).default('qsin'),
    quality: z.enum(['draft_fast', 'shorts_tiktok', 'youtube_1080p', 'youtube_4k', 'high_bitrate', 'cinema_master']).default('shorts_tiktok'),
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await editVideo(params as unknown as EditVideoInput));
    } catch (err) {
      logEvent('error', 'video', 'edit_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'create_video',
  'Quick storyboard slideshow or simple trim/resize video creator.',
  {
    outputFileName: z.string().optional(),
    outputPath: z.string().optional(),
    format: z.enum(['vertical_9x16', 'landscape_16x9', 'square_1x1']).default('vertical_9x16'),
    fps: z.number().int().min(15).max(60).default(30),
    sourceVideoPath: z.string().optional(),
    trimStartSec: z.number().optional(),
    trimDurationSec: z.number().optional(),
    overlayText: z.string().optional(),
    audioPath: z.string().optional(),
    scenes: z.array(anyObj('{imagePath?,durationSec,text?,subtext?,backgroundColor?,textColor?,zoom?}')).optional(),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await createVideo(params as unknown as Parameters<typeof createVideo>[0]));
    } catch (err) {
      logEvent('error', 'video', 'create_video', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'inspect_video',
  'Inspect duration, resolution, codecs, fps, and size via FFprobe.',
  { filePath: z.string() },
  READ_ONLY,
  async ({ filePath }) => {
    try {
      return okJson(await inspectVideo(filePath));
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'run_ffmpeg',
  'Unlimited shell-safe FFmpeg tool: pass any FFmpeg args array for custom filtergraphs, LUTs, remuxing, or transcoding.',
  {
    args: z.array(z.string()).min(1),
    outputPath: z.string().optional(),
    timeoutSec: z.number().int().min(5).max(900).default(240),
  },
  CREATE_LOCAL,
  async (params) => {
    try {
      return okJson(await runCustomFfmpeg(params));
    } catch (err) {
      logEvent('error', 'video', 'ffmpeg_custom_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

registerTool(
  'transcribe_audio',
  'Transcribe video/audio to word-level .words.json + .srt (local faster-whisper/whisper or OPENAI_API_KEY).',
  {
    filePath: z.string(),
    language: z.string().optional(),
    model: z.string().optional(),
    engine: z.enum(['auto', 'faster-whisper', 'whisper', 'openai']).default('auto'),
    includeWords: z.boolean().default(false),
    outputFileName: z.string().optional(),
  },
  CREATE_LOCAL,
  async ({ includeWords, ...params }) => {
    try {
      const res = await transcribeAudioFile(params);
      if (includeWords) return okJson(res);
      const { words: _w, ...lean } = res;
      return okJson(lean);
    } catch (err) {
      logEvent('error', 'audio', 'transcribe_error', err instanceof Error ? err.message : String(err));
      return errJson(err);
    }
  }
);

/* ---------------- 6. Publishing ---------------- */

registerTool(
  'upload_youtube_video',
  'Upload video (+ optional thumbnailPath, auto-compressed if >2MB) to YouTube (browser session or OAuth API) with preflight checks & publish verification.',
  {
    accountId: z.string().optional(),
    filePath: z.string(),
    title: z.string().min(1).max(100),
    description: z.string().max(5000).optional(),
    tags: z.array(z.string()).max(50).optional(),
    categoryId: z.string().optional(),
    privacyStatus: z.enum(['private', 'unlisted', 'public']).optional(),
    madeForKids: z.boolean().optional(),
    thumbnailPath: z.string().optional(),
    publishAt: z.string().optional(),
  },
  PUBLISH_EXT,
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

registerTool(
  'query_tiktok_creator_info',
  'Query TikTok OAuth creator posting limits and privacy levels.',
  { accountId: z.string().optional() },
  READ_NET,
  async ({ accountId }) => {
    try {
      return okJson(await queryTikTokCreatorInfo(accountId));
    } catch (err) {
      return errJson(err);
    }
  }
);

registerTool(
  'upload_tiktok_video',
  'Upload MP4/MOV/WebM video (+ optional cover thumbnailPath) to TikTok (browser session or OAuth API) with preflight checks & publish verification.',
  {
    accountId: z.string().optional(),
    filePath: z.string(),
    mode: z.enum(['inbox_draft', 'direct_post']).optional(),
    title: z.string().max(2200).optional(),
    privacyLevel: z.enum(['SELF_ONLY', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'PUBLIC_TO_EVERYONE']).optional(),
    disableComment: z.boolean().optional(),
    disableDuet: z.boolean().optional(),
    disableStitch: z.boolean().optional(),
    videoCoverTimestampMs: z.number().int().min(0).optional(),
    thumbnailPath: z.string().optional(),
    pollStatus: z.boolean().optional(),
  },
  PUBLISH_EXT,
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

registerTool(
  'check_tiktok_publish_status',
  'Check TikTok OAuth API upload publish status.',
  { accountId: z.string().optional(), publishId: z.string() },
  READ_NET,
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
  logEvent(
    'info',
    'mcp',
    'server_connected',
    `External AI agent connected to YouAndTik Studio MCP v4.1 (${registeredCount} tools${IS_SLIM_MODE ? ', slim mode' : ''}).`
  );
}

main().catch((err) => {
  const msg = err instanceof Error ? err.stack || err.message : String(err);
  logEvent('error', 'mcp', 'server_fatal', msg);
  process.stderr.write(`[youandtik-mcp] Fatal error: ${msg}\n`);
  process.exit(1);
});
