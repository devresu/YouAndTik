---
name: youandtik
description: Record screen/webcam/mic, generate neural voiceovers with exact word timestamps, synthesize copyright-free SFX and music, render built-in or custom HTML/CSS/SVG/Canvas alpha VFX animations, edit/jump-cut/crop/grade/caption videos with FFmpeg, build 1280x720 thumbnails, inspect frames, and upload directly to YouTube and TikTok via the YouAndTik MCP server. Use whenever the user asks to record, edit, caption, score, animate, thumbnail, or post a YouTube or TikTok video.
---

# YouAndTik Studio Workflow

Use the `youandtik` MCP server tools (23 tools) to handle real video production end to end. Never fabricate video paths, upload IDs, or URLs—always call the real tools and inspect the outputs before posting.

## Recommended End-to-End Pipeline

1. **Inspect tools & accounts first**
   - Call `check_video_tools` to confirm FFmpeg, FFprobe, and output directories.
   - Call `list_connected_accounts` before attempting any upload. If none are connected, ask the user to open the YouAndTik desktop app → **Management**, click **YouTube** or **TikTok**, and sign in with their browser account (no API keys required).

2. **Acquire source footage**
   - **User provides a recording:** call `inspect_video` and `detect_silence` to inspect resolution, fps, duration, codecs, and dead air.
   - **Record live:** call `list_capture_devices` (returns webcams, mics, virtual audio cables, and desktop resolution), then `record_media` (`screen`, `screen_with_audio`, `screen_webcam_pip`, `camera`, or `audio_only`). Pass `durationSec` to auto-stop, or use `action="start"` then `action="stop"`.

3. **Create audio & timed narration**
   - **Voiceover:** call `generate_voiceover` (uses neural `edge-tts` with Windows SAPI fallback). Keep the returned `audioPath` AND `words` / `transcriptPath` (`.words.json`) for perfectly synced kinetic captions.
   - **Music & SFX:** call `generate_audio` (`kind="music"` or `kind="sfx"`) for copyright-free 44.1 kHz stereo WAV beds and hit cues (`whoosh`, `riser`, `impact_boom`, `bass_drop`, `glitch`, `pop`, `click`, `sparkle_chime`, `tape_stop`, `heartbeat`, `typing`, `camera_shutter`, `notification`, `sweep_up`, `sweep_down`; music: `lofi_chill`, `synth_pulse`, `dark_ambient`, `trap_beat`, `upbeat_electronic`, `cinematic_drone`, `tension_build`).
   - Use `mix_audio_tracks` when you need standalone audio stems with sidechain ducking and `-14 LUFS` normalization.

4. **Author VFX & motion graphics**
   - Call `create_vfx_animation` to render deterministic alpha-transparent `.webm` (`webm_alpha`) or `.mov` (`mov_alpha`) overlays:
     - Built-in presets: `subscribe_callout`, `lower_third`, `title_card`, `countdown`, `particles_burst`, `embers_float`, `speed_lines`, `shockwave_ring`, `glitch_bars`.
     - **Custom AI animation (`preset="custom_html"`):** write a self-contained HTML/CSS/SVG/Canvas document with a transparent background that exposes:
       ```js
       window.__setTime = (tSec, frame, totalFrames) => {
         // Render the exact deterministic state for timestamp tSec
       };
       ```
       Do not rely on `requestAnimationFrame`, `setTimeout`, or external network URLs—only deterministic state inside `window.__setTime`.

5. **Edit, composite, grade & caption**
   - Call `edit_video` to assemble clips non-destructively:
     - Auto jump-cut dead air with `removeSilence: true` (or `{ thresholdDb, minSilenceSec, paddingSec }`).
     - Reframe landscape recordings to vertical `9:16` using `fitMode: "blur_background"` (or `crop_center` / `fit_pad`).
     - Join clips with `transitionOut` (`fade`, `fadeblack`, `fadewhite`, `slideleft`, `slideright`, `wipeleft`, `wiperight`, `circleopen`, `pixelize`, `zoomin`, `dissolve`, `hblur`, etc.).
     - Apply `colorGrade` (`cinematic_teal_orange`, `moody_dark`, `crisp_bright`, `vintage_film`, `warm_golden`, `cyberpunk_neon`, `noir_bw`, `pastel_soft`, `high_contrast_punch`) plus manual sliders, `vignette`, and `filmGrain`.
     - Layer timed post VFX (`zoom_punch`, `camera_shake`, `rgb_glitch`, `flash_white`, `flash_black`, `blur_soft`, `glow_bloom`, `motion_trail`).
     - Composite alpha VFX overlays, static PNG logos (auto-looped), or webcam PiP (supports `chromaKey` green screen and `blendMode`).
     - Burn synced animated `.ass` captions using `captions: { style: "hormozi_pop" | "karaoke_fill" | "neon_glow" | "clean_minimal" | "typewriter" | "comic_slam" | "cinema_sub", words: [...] }`.
     - Add `progressBar` and/or reactive `waveform`, plus `voiceoverPath`, `musicPath` (`duckMusic: true`), `sfxEvents`, and `normalizeAudio: true` (`-14 LUFS`).
   - Check the returned `warnings` array (for example, if narration is longer than the video timeline).

6. **Visual QA & thumbnail**
   - Call `extract_frames` (`createContactSheet: true`) and inspect the output frames before posting to verify framing, caption readability, safe zones, and transitions.
   - Call `create_thumbnail` (`left_bold`, `center_impact`, or `split_contrast`) to render a crisp `1280x720` YouTube thumbnail PNG.

7. **Publish responsibly**
   - Always confirm the target platform, account, title/caption, and visibility (`private` / `unlisted` / `public` on YouTube; `inbox_draft` vs `direct_post` on TikTok) with the user unless they explicitly asked you to post directly.
   - Call `upload_youtube_video` (pass `thumbnailPath` when uploading via OAuth API) or `upload_tiktok_video`.
   - Default to `private` on YouTube and `inbox_draft` on TikTok when the user hasn't specified otherwise.
