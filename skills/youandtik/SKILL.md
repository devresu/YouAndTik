---
name: youandtik
description: Record screen/webcam/mic, analyze music beats, generate neural voiceovers with word timestamps, synthesize copyright-free SFX/music/custom DSP, craft reusable custom VFX/shaders/transitions/FFmpeg filters (FX Library), create alpha stinger transitions, luma-matte wipes, and 2-clip WebGL2 GL-Transitions, render 19 built-in VFX presets + WebGL2 shaders + custom HTML/Canvas alpha animations (YTVFX v3.0) + Babylon.js/Blender 3D models, edit with 57 xfade + 12 cinema transitions, J/L-cut audio overlaps, Rec.709 48kHz mastering, jump-cuts, color grading, LUTs, captions & split-screen, build 1280x720 thumbnails, inspect frames, and reliably upload videos + thumbnails to YouTube and TikTok via the YouAndTik MCP server. Use whenever the user asks to record, edit, create transitions, caption, score, animate, craft VFX/shaders, thumbnail, or post a YouTube or TikTok video.
---

# YouAndTik Studio Workflow (v4.1 — Modern 2026 Production Standards)

Use the `youandtik` MCP server tools (41 tools full / 15 tools in `YOUANDTIK_MODE=slim`) to handle real AAA video production end to end. Never fabricate video paths, upload IDs, or URLs—always call the real tools and visually inspect outputs before posting.

## Modern Editing & Retention Best Practices (Apply Automatically)

- **Hook in the first 1.5s:** open immediately on motion, high-contrast kinetic typography or a 3D hero reveal + punchy SFX (never start with dead air or static slides).
- **Pattern interrupts every 2.5–4s:** alternate camera angles, B-roll cutaways (`search_media`), punch-in zooms, reaction overlays, or beat-synced VFX (`autoBeatSync`).
- **Motivated transitions (never overuse one wipe):**
  - Use **hard cuts + J-cuts (`jCutSec: 0.35`) / L-cuts (`lCutSec: 0.35`)** for fast dialogue and storytelling so audio leads cleanly across cuts.
  - Use **cinema motion transitions** (`whip_left`, `whip_right`, `zoom_in_blur`, `flash_white_cut`, `glitch_cut`, `spin_cw`) with **`transitionSfx: "auto"`** on energy shifts and beat drops.
  - Use **`create_transition`** for signature scene changes:
    - **`mode="stinger"`**: 12 alpha-transparent overlay wipes (`neon_slash`, `liquid_ink`, `shutter_blades`, `glitch_tear`, `light_leak_burn`, `geometric_tiles`, `branded_wipe` with title/logo, `zoom_tunnel`, `smoke_billow`, `comic_halftone`, `glass_shatter`, `whip_streak`) + `custom_html`/`custom_shader` → pass returned `outputPath` as `transitionStingerPath` + `cutPoint` as `transitionCutPoint` in `edit_video`.
    - **`mode="luma_matte"`**: 10 grayscale organic wipe mattes (`ink_bleed`, `brush_sweep`, `radial_burst`, `diagonal_stripes`, `liquid_wave`, `pixel_blocks`, `diamond_grid`, `film_burn_matte`, `glitch_blocks`, `iris_portal`) → pass returned `outputPath` as `transitionMattePath` in `edit_video` (full-range RGB `maskedmerge`, zero chroma ghosting).
    - **`mode="shader_blend"`**: true 2-clip WebGL2 GL-Transitions (`whip_blur`, `zoom_through`, `liquid_morph`, `rgb_glitch_warp`, `swirl_vortex`, `flash_bloom`, `cube_3d`, `ripple_wave`, `film_burn`, `radial_blur`, `cross_warp`, `dream_dissolve`, or custom GLSL `vec4 transition(vec2 uv)` sampling `u_from`/`u_to`)!
  - Save reusable custom transitions in your FX Library with `craft_effect(kind="transition")`.
- **Broadcast & Social Mastering:**
  - `edit_video` automatically tags **Rec.709 color (`bt709`)**, **48 kHz stereo AAC**, **`+faststart`**, smooth `qsin` S-curve audio crossfades, and **`-14 LUFS`** normalized ducked audio.
  - **9:16 Safe Zones (TikTok / YouTube Shorts):** keep captions and key graphics clear of the bottom 20% (caption/handle area) and right 15% (like/comment/share buttons). `hormozi_pop` / `neon_glow` default to safe `lower_third` margins.

## End-to-End Pipeline

1. **Inspect tools & accounts first**
   - Call `check_video_tools` to confirm FFmpeg, FFprobe, and output directories.
   - Call `list_connected_accounts` before attempting any upload. If none are connected (or `aiPostingEnabled` is false), ask the user to open the YouAndTik desktop app → **Management**, click **YouTube** or **TikTok**, sign in with their browser account, and verify **AI posting** is enabled.

2. **Acquire source footage**
   - **Long VOD / gameplay recording:** call `scan_long_footage` first — scans hours of audio + scene cuts quickly, generates ONE stamped contact sheet PNG, and optionally exports lossless clips.
   - **Short recording:** call `inspect_video`, `analyze_audio`, and `detect_silence`.
   - **Record live:** call `list_capture_devices`, then `record_media` (`screen`, `screen_with_audio`, `screen_webcam_pip`, `camera`, or `audio_only`).

3. **Create audio, narration & media assets**
   - **Voiceover:** call `generate_voiceover` (ElevenLabs / OpenAI / native `en-US-BrianNeural` + `studio_broadcast` mastering). Keep returned `audioPath` and `transcriptPath` (`.words.json`).
   - **Speech-to-Text for existing videos:** call `transcribe_audio` (`faster-whisper` / `whisper` / `OPENAI_API_KEY`) for exact `.words.json` + `.srt`.
   - **SFX, Music & Custom DSP:** call `generate_audio` (45 SFX presets, 7 music beds, or unlimited `customDsp` JS stereo synthesizer) or `search_sfx`.
   - **Images, GIFs, Memes, Stickers & B-Roll:** call `search_media` (`kind: "any" | "image" | "photo" | "gif" | "sticker" | "meme" | "video" | "emoji"`), with `download: true` and optional `removeBackground: true`.

4. **Create transitions, custom VFX, shaders & 3D hero assets**
   - **Transitions:** call `create_transition` (`stinger`, `luma_matte`, or 2-clip `shader_blend`) — auto-generates matched transition SFX (`includeSfx: true`) and a 4-frame `previewSheetPath`.
   - **Reusable FX Library:** call `craft_effect` (`canvas_vfx`, `glsl_shader`, `babylon_3d`, `ffmpeg_filter`, or `transition`), browse with `list_custom_effects`, and render with `render_custom_effect`.
   - **One-off VFX & Shaders:** call `create_vfx_animation` (19 presets, WebGL2 `custom_shader` with 8 templates + `u_prevFrame` ping-pong feedback, or `custom_html` with `window.YTVFX` v3.0 & audio reactivity).
   - **Offline 3D Models:** call `create_3d_model` (Babylon.js 9.40 piped or Blender via `engine="blender"`) or `render_with_blender` (EEVEE / Cycles GPU).

5. **Assemble & master in `edit_video`**
   - Combine clips with `removeSilence: true`, `fitMode: "blur_background"` (for landscape→vertical reframing), per-clip `transitionOut` (any of 57 native `xfade` + 12 cinema cuts + `custom_xfade`), `transitionStingerPath`, `transitionMattePath`, `transitionSfx: "auto"`, and `jCutSec` / `lCutSec` audio overlaps.
   - Add `colorGrade` or `.cube` `lutPath`, `autoBeatSync`, keyframed `overlays`, `privacyBlurs`/`spotlights`, burned animated `.ass` `captions`, `progressBar`/`waveform`, `voiceoverPath`, ducked `musicPath`, and `sfxEvents`.
   - Use `run_ffmpeg` whenever you need a custom raw FFmpeg filtergraph beyond `edit_video`.

6. **Visual QA & thumbnail**
   - Call `extract_frames` (`createContactSheet: true`) and inspect the frames before posting to verify framing, transitions, caption readability, and safe zones.
   - Call `create_thumbnail` (`left_bold`, `center_impact`, `split_contrast`, or `custom_html`) for a crisp `1280x720` cover PNG.

7. **Publish reliably**
   - Confirm target platform, account, title/caption, and visibility (`private` / `unlisted` / `public` on YouTube; `inbox_draft` vs `direct_post` on TikTok) unless the user asked to publish directly.
   - Call `upload_youtube_video` or `upload_tiktok_video` (both run automatic media preflight, thumbnail >2 MB auto-compression, graceful CDP browser shutdown so sessions stay logged in, confirmation verification, and save a diagnostic screenshot to `Videos/YouAndTik/frames/upload-debug-*.png` if a CAPTCHA, 2FA prompt, or session expiry blocks upload).
   - Default to `private` on YouTube and `inbox_draft` on TikTok when unspecified.
