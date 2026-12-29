---
name: youandtik
description: Record screen/webcam/mic, analyze music beats, generate neural voiceovers with word timestamps, synthesize copyright-free SFX/music, craft reusable custom VFX/shaders/FFmpeg filters (FX Library), render 19 built-in VFX presets + WebGL GLSL shaders + custom HTML/Canvas alpha animations (with built-in YTVFX runtime & beat reactivity), edit/jump-cut/crop/grade/blur/spotlight/caption/split-screen videos with FFmpeg, export SRT/VTT/ASS & YouTube chapters, build 1280x720 or custom HTML thumbnails, inspect frames, and upload videos + thumbnails directly to YouTube and TikTok via the YouAndTik MCP server. Use whenever the user asks to record, edit, caption, score, animate, craft/create VFX or shaders, thumbnail, or post a YouTube or TikTok video.
---

# YouAndTik Studio Workflow

Use the `youandtik` MCP server tools (40 tools) to handle real AAA video production end to end. Never fabricate video paths, upload IDs, or URLs—always call the real tools and inspect the outputs before posting.

## Recommended End-to-End Pipeline

1. **Inspect tools & accounts first**
   - Call `check_video_tools` to confirm FFmpeg, FFprobe, and output directories.
   - Call `list_connected_accounts` before attempting any upload. If none are connected, ask the user to open the YouAndTik desktop app → **Management**, click **YouTube** or **TikTok**, and sign in with their browser account (no API keys required).

2. **Acquire source footage**
   - **User provides a long recording / VOD (hours of footage!):** call `scan_long_footage` first! It scans hours of audio + keyframe scene cuts in seconds/minutes, ranks top reactions/action bursts, generates ONE stamped contact sheet PNG so you can visually inspect highlights without reading thousands of frames, and optionally exports lossless `-c copy` sub-clips!
   - **Short recording:** call `inspect_video`, `analyze_audio` (LUFS loudness, true peak, clipping, silence %, recommendations), and `detect_silence`.
   - **Record live:** call `list_capture_devices` (returns webcams, mics, virtual audio cables, and desktop resolution), then `record_media` (`screen`, `screen_with_audio`, `screen_webcam_pip`, `camera`, or `audio_only`). Pass `durationSec` to auto-stop, or use `action="start"` then `action="stop"`.

3. **Create audio & timed narration**
   - **Voiceover:** call `generate_voiceover` (auto-selects ElevenLabs / OpenAI `gpt-4o-mini-tts` if keys are in `.env`, else upgraded native `en-US-BrianNeural` + natural sentence breath pauses + FFmpeg `studio_broadcast` vocal mastering EQ/de-ess/compressor!). Keep returned `audioPath` and `transcriptPath` (`.words.json`).
   - **Speech-to-Text for Existing Recordings:** call `transcribe_audio` (uses local `faster-whisper`, local `whisper`, or `OPENAI_API_KEY`) to extract exact `.words.json` + `.srt` timestamps from any uploaded video/audio for synced captions!
   - **Huge SFX Library, Music & Custom DSP Synth:** call `generate_audio` (`45` offline SFX + `7` music beds, OR pass `customDsp` JS stereo sample generator to synthesize ANY custom sound effect or musical synth at 44.1 kHz WAV!), OR call `search_sfx` across local `sfx_library`, Freesound, and free Openverse Audio!
   - **Images, Photos, GIFs, Memes, Stickers, B-Roll & Emojis:** call `search_media` (`kind: "any" | "image" | "photo" | "gif" | "sticker" | "meme" | "video" | "emoji"`). Searches local `reactions/` & `broll/` folders, Pexels/Pixabay (photos + MP4 B-roll with keys), Giphy (GIFs/stickers with key), **Imgflip** (free HD meme templates), **Openverse Images** (free, 800M+ CC photos/graphics/GIFs), **Wikimedia Commons** (free photos/logos/GIFs), and transparent **Twemoji** PNGs (placed last on `kind="any"` so real images come first). Pass `download=true` (and `removeBackground=true` for static PNG sticker cutouts), then overlay them in `edit_video` using `motion: "pop_in" | "bounce" | "shake_funny"`! Use `save_reaction_asset` to save custom user assets permanently.
   - Use `mix_audio_tracks` when you need standalone audio stems with sidechain ducking and `-14 LUFS` normalization.

4. **Craft reusable custom effects OR render VFX, shaders & beat-reactive motion graphics**
   - **Reusable Custom FX Library (build your own tools/effects!):**
     - Call `craft_effect` to author, test-render (`validateRender: true` by default), and save a reusable custom effect to `%APPDATA%\YouAndTik\effects\<id>.json`:
       - `kind="canvas_vfx"`: HTML/Canvas/SVG with `window.YTVFX` v3.0 auto-injected, `window.__PARAMS`, and built-in `{{width}}`/`{{height}}`/`{{durationSec}}`/`{{fps}}` placeholders.
       - `kind="glsl_shader"`: WebGL2/GLSL fragment shader (GLSL 100 or `#version 300 es`, optional `uniform sampler2D u_prevFrame;` for ping-pong fluid/trail feedback!).
       - `kind="babylon_3d"`: custom Babylon.js 3D JS script (`customJs`).
       - `kind="ffmpeg_filter"`: linear FFmpeg `-vf` filter chain.
     - Call `list_custom_effects` to browse saved effects before authoring duplicates.
     - Call `render_custom_effect` to render any saved effect with overridden `params`, optional `audioPath` beat reactivity, `motionBlurSamples`, or (for `ffmpeg_filter`) `inputVideoPath`.
     - Call `delete_custom_effect` to remove an effect and its preview image.
   - **Real Offline 3D PBR Models (`create_3d_model` & `render_with_blender`):**
     - **Babylon.js 9.40 (default, 100% offline):** studio-grade PBR with ACES tone mapping, procedural softbox IBL, FXAA, and bloom. Supports multi-part presets (`water_bottle` with `showInternalCore: true` cutaway glowing filter, `soda_can`, `smartphone`, `mug`, `trophy`, `planet_ringed`, `gem_crystal`), custom multi-part `parts`, `.glb`/`.gltf`/`.obj` import, and raw `customJs` receiving `{ BABYLON, scene, root, makeMaterial, makeLabelTexture, params, accentColor }`.
     - **Optional Blender Headless (`engine="blender"` or `render_with_blender`):** runs locally installed Blender (`EEVEE` or `CYCLES`, Principled BSDF PBR + Voronoi/Noise/Checker procedural bump nodes, 3-point softbox AREA lights, AgX color management). Supports `water_bottle`, `gem_crystal`, `soda_can`, importing `.blend`/`.glb`/`.gltf`/`.obj`/`.fbx`, or custom `blenderScript` (`bpy`).
     - **26 PBR materials**, **18 stackable 1024×1024 procedural texture effects (`textureEffects`)**, wrapped labels (`label`), 9 studio lighting rigs, 7 animations (`turntable_360`, `hero_float`, `pendulum`, `reveal_zoom`, `pulse_glow`, `explode_parts`, `static_still`), `png_alpha`/`webm_alpha`/`mov_alpha`/`mp4`, 4-angle QA contact sheet, and `exportGlb: true`.
   - Call `analyze_audio_beats` on music/voice tracks to get exact BPM, `beatTimesSec`, and `strongDropsSec`.
   - Call `create_vfx_animation` to render deterministic one-off alpha-transparent `.webm` (`webm_alpha`) or `.mov` (`mov_alpha`) overlays (automatically produces a 4-frame `previewSheetPath` so you can visually inspect your VFX!):
     - **19 built-in presets:** `subscribe_callout`, `lower_third`, `title_card`, `countdown`, `particles_burst`, `embers_float`, `speed_lines`, `shockwave_ring`, `glitch_bars`, `lightning_strike`, `lens_flare_sweep`, `audio_reactor`, `kinetic_hook`, `callout_arrow`, `chapter_card`, `animated_chart`, `confetti_cannon`, `matrix_rain`, `like_comment_share`.
     - **WebGL GLSL Shaders (`preset="custom_shader"`):** use `shaderTemplate` (`plasma`, `aurora_sweep`, `portal_ring`, `neon_grid`) or pass your own `fragmentShader` using uniforms `u_resolution`, `u_time`, `u_progress`, `u_frame`, `u_accent`, `u_rms`, `u_bass`, `u_mid`, `u_high`, `u_beat`.
     - **Custom HTML/Canvas (`preset="custom_html"`):** `window.YTVFX` v2.2 is auto-injected with easings (`YTVFX.ease.*`, `spring`), keyframes (`YTVFX.kf`), `rng`, `noise2D`, `fbm`, `project3D`, `drawSpherePoints3D`, `drawOrbitalRings3D`, `drawCube3D`, `godRays`, `energyField`, `hudReticle`, `morphBlob`, `animatedCounter`, `glitchSlice`, `chromaticSplit`, `lightningBolt`, `lensFlare`, `glowText`, `kineticText`, and `createEmitter`! Pass `motionBlurSamples: 2..4` for silky After-Effects-style sub-frame motion blur. Expose:
       ```js
       window.__setTime = (tSec, frame, totalFrames, audio) => {
         // audio = { rms, bass, mid, high, isBeat } when audioPath is passed
       };
       ```
       Do not rely on `requestAnimationFrame`, `setTimeout`, or external network URLs—keep everything deterministic inside `window.__setTime`.

5. **Edit, composite, mask, beat-sync, split-screen & caption**
   - Call `create_split_screen` for `side_by_side`, `top_bottom`, `triple_stack`, or `grid_2x2` multi-video layouts with labels and dividers.
   - **Unlimited Raw FFmpeg Escape Hatch (`run_ffmpeg`):** whenever you want a custom FFmpeg filtergraph, 3D LUT, optical flow, or complex multi-stream composite beyond `edit_video`'s parameters, call `run_ffmpeg` with a safe `args` array!
   - Call `edit_video` to assemble clips non-destructively (GPU H.264 auto-accelerated + parallel 4-worker clip normalization, `lutPath` `.cube` LUTs, `customVideoFilter`/`customAudioFilter`, keyframed overlay `keyframes` + `rotationDeg`, `opticalFlowFps`, `freezeAtSec`/`freezeDurationSec`, `cinema_master` quality, up to `120fps`):
     - Auto jump-cut dead air with `removeSilence: true` (or `{ thresholdDb, minSilenceSec, paddingSec }`).
     - Reframe landscape recordings to vertical `9:16` using `fitMode: "blur_background"` (or `crop_center` / `fit_pad`).
     - Join clips with `transitionOut` (`fade`, `fadeblack`, `fadewhite`, `slideleft`, `slideright`, `wipeleft`, `wiperight`, `circleopen`, `pixelize`, `zoomin`, `dissolve`, `hblur`, etc.).
     - Apply `colorGrade` (`auto_enhance`, `cinematic_teal_orange`, `moody_dark`, `crisp_bright`, `vintage_film`, `warm_golden`, `cyberpunk_neon`, `noir_bw`, `duotone_bw_red`, `sunset_glow`, `arctic_cool`, `pastel_soft`, `high_contrast_punch`) plus manual sliders, `vignette`, `filmGrain`, and `anamorphicBars`.
     - Protect secrets/faces with `privacyBlurs: [{ x, y, width, height, startSec, endSec, sigma }]` or guide attention with `spotlights`.
     - Pulse automatically on music beats with `autoBeatSync: { audioPath, effect: "zoom_punch" | "flash_white" | "camera_shake" | "rgb_glitch", strongDropsOnly }`.
     - Composite alpha VFX overlays, looped static PNG logos (with `motion: "slide_in_left" | "slide_in_right" | "slide_in_bottom" | "float_bob"`), or webcam PiP (supports `chromaKey` green screen and `blendMode`).
     - Burn synced animated `.ass` captions (`hormozi_pop`, `karaoke_fill`, `neon_glow`, `clean_minimal`, `typewriter`, `comic_slam`, `cinema_sub`), add `progressBar` / `waveform`, and mix `voiceoverPath`, ducked `musicPath`, and `sfxEvents` normalized to `-14 LUFS`.
   - Use `export_subtitles` (`.srt`/`.vtt`/`.ass`) and `generate_chapters` for YouTube SEO descriptions.
   - Check the returned `warnings` array (for example, if narration is longer than the video timeline).

6. **Visual QA & thumbnail**
   - Call `extract_frames` (`createContactSheet: true`) and inspect the output frames before posting to verify framing, caption readability, safe zones, and transitions.
   - Call `create_thumbnail` (`left_bold`, `center_impact`, `split_contrast`, or `custom_html` with `{{bgDataUrl}}`) to render a crisp `1280x720` YouTube thumbnail / TikTok cover PNG.

7. **Publish responsibly**
   - Always confirm the target platform, account, title/caption, and visibility (`private` / `unlisted` / `public` on YouTube; `inbox_draft` vs `direct_post` on TikTok) with the user unless they explicitly asked you to post directly.
   - Call `upload_youtube_video` (pass `thumbnailPath` — uploaded in **both** browser session mode via YouTube Studio and OAuth API mode!) or `upload_tiktok_video` (pass `thumbnailPath` to upload a custom cover image via TikTok Studio "Edit cover" in browser session mode).
   - Default to `private` on YouTube and `inbox_draft` on TikTok when the user hasn't specified otherwise.
