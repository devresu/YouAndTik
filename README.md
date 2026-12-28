# YouAndTik — AI Video Studio MCP Server & Desktop App

Turn **Claude Code**, **Claude Desktop**, and **Google Antigravity** into a complete video production studio that can **record, generate voiceovers/music/SFX, author custom VFX & animations, edit/jump-cut/crop/grade/caption recordings, build thumbnails, inspect frames, and post directly to YouTube and TikTok**.

Ships as:
- **Universal AI Skill & Plugin** (compatible with **Claude Code** via `.claude-plugin/` + `skills/youandtik/SKILL.md` and **Google Antigravity** via `plugin.json` + `skills/youandtik/SKILL.md`).
- **28-Tool Stdio MCP Server** (`mcp-server/dist/index.js`).
- **Monochrome Tauri v2 Desktop App** with **2 clean tabs**: **Console** (live SSE tool log, self-test, copyable agent configs) and **Management** (click **YouTube** or **TikTok** to sign straight into your account via your default browser — no OAuth API keys required).

---

## How It Works

```mermaid
flowchart LR
  A["Claude Code / Claude Desktop / Antigravity"] -- "MCP (stdio JSON-RPC)" --> B["YouAndTik MCP Server (23 tools)"]
  B --> C["Recorder (FFmpeg gdigrab + dshow)"]
  B --> D["Audio Studio (edge-tts + WAV Synth + Mixer)"]
  B --> E["VFX Engine (Default Chromium Alpha Renderer)"]
  B --> F["Timeline Editor (FFmpeg + libass)"]
  B --> G["Publisher (Saved Browser Session or OAuth API)"]
  B -. "events.jsonl" .-> H["Local Authenticated Bridge (127.0.0.1:47321)"]
  H -- "Live SSE" --> I["YouAndTik Desktop App (Console & Management)"]
  I -- "Manage Accounts & Sign-In" --> G
```

1. **AI agents talk over stdio MCP** (`mcp-server/dist/index.js`) using 23 real, strongly typed tools. Zero stdout pollution — every action logs cleanly to `%APPDATA%\YouAndTik\events.jsonl`.
2. **The Desktop App** (Tauri v2 + React) spawns a per-session Bearer-authenticated local bridge that streams those events live over SSE into the **Console** tab so you can watch every render, recording, caption pass, and upload in real time.
3. **No API keys needed to connect accounts:** in **Management**, you click **YouTube** or **TikTok** and sign in directly using your **default Chromium browser** (e.g., Helium, Chrome, Brave, Vivaldi, Edge) inside an isolated profile folder (`%APPDATA%\YouAndTik\profiles\<accountId>`). Your password is never seen by YouAndTik; only the isolated browser session is stored locally (and deleted if you disconnect). Optional OAuth API mode (`YOUTUBE_CLIENT_ID` / `TIKTOK_CLIENT_KEY` in `.env`) is tucked inside a collapsed *Advanced* drawer for power users.

---

## How It Edits Videos

Every edit is **real media processing** — zero mocks, zero fake outputs:

| Stage | Engine | What It Does |
| --- | --- | --- |
| **Record** | Bundled `ffmpeg` (`gdigrab` + `dshow`) | Captures desktop screen, window/region, webcam, mic, or **screen + webcam PiP + mic** simultaneously. Supports fixed duration or clean `start`/`stop` (sends `q` so MP4 finalizes cleanly). |
| **Jump-Cuts** | FFmpeg `silencedetect` | Finds pauses/dead air, pads consonants so speech never clips, merges overlapping keep-segments, and cuts dead air automatically while preserving transitions. |
| **Reframe & Crop** | FFmpeg `scale` / `crop` / `boxblur` | Converts between `9:16`, `16:9`, `1:1`, `4:5`, or custom dimensions with `crop_center`, `blur_background` (blurred zoomed fill behind sharp foreground), `fit_pad`, or exact pixel crops. |
| **Transitions & Grade** | FFmpeg `xfade` + `acrossfade` + `eq` / `colorbalance` / `curves` | 17 smooth transitions (`slideleft`, `fadeblack`, `wipeleft`, `circleopen`, `pixelize`, `zoomin`, `dissolve`, etc.) + 9 color presets (`cinematic_teal_orange`, `moody_dark`, `cyberpunk_neon`, `vintage_film`, `noir_bw`, etc.) + vignette, grain, sharpness. |
| **Voiceover** | `edge-tts` (Windows SAPI fallback) | Generates natural neural narration MP3 **plus exact millisecond word-by-word timestamps (`.words.json`)**. |
| **Music & SFX** | Pure-Node 44.1 kHz Stereo WAV Synth | Synthesizes copyright-free audio instantaneously (no downloads): **15 SFX** (`whoosh`, `riser`, `impact_boom`, `bass_drop`, `glitch`, `pop`, `click`, `sparkle_chime`, `tape_stop`, `heartbeat`, `typing`, `camera_shutter`, `notification`, `sweep_up`, `sweep_down`) & **7 music styles** (`lofi_chill`, `synth_pulse`, `dark_ambient`, `trap_beat`, `upbeat_electronic`, `cinematic_drone`, `tension_build`). |
| **Audio Mixing** | FFmpeg `sidechaincompress` + `loudnorm` | Auto-ducks background music whenever voice speaks, applies denoise/reverb/speed (`atempo` chains for `0.25x`–`4x`), fades, and normalizes loudness to **`-14 LUFS`** (YouTube/TikTok standard). |
| **Custom VFX, Shaders & Animations** | Default Chromium headless (`playwright-core` + WebGL) | Renders **deterministic alpha-channel `.webm` / `.mov` overlays** + 4-frame preview sheets: **19 built-in presets** (`subscribe_callout`, `lower_third`, `title_card`, `countdown`, `particles_burst`, `embers_float`, `speed_lines`, `shockwave_ring`, `glitch_bars`, `lightning_strike`, `lens_flare_sweep`, `audio_reactor`, `kinetic_hook`, `callout_arrow`, `chapter_card`, `animated_chart`, `confetti_cannon`, `matrix_rain`, `like_comment_share`), **real WebGL GLSL fragment shaders (`custom_shader`)**, **OR `custom_html`** with `window.YTVFX` auto-injected (easings, springs, keyframes, noise/fbm, 3D projection, lightning, lens flare, particles, kinetic text) and **real-time beat reactivity via `audioPath`**. |
| **Beat Sync & Multi-Screen** | Pure-Node DSP + FFmpeg `overlay` | `analyze_audio_beats` extracts real 3-band energy (bass/mid/high), BPM, and drop timestamps for `autoBeatSync` punches/flashes/shakes/glitches and reactive VFX; `create_split_screen` builds `side_by_side`, `top_bottom`, `triple_stack`, and `grid_2x2` edits with labels. |
| **Animated Captions & Exports** | `libass` (`.ass` subtitles) + SRT/VTT | Burns word-synced kinetic captions directly in FFmpeg (`hormozi_pop`, `karaoke_fill`, `neon_glow`, `clean_minimal`, `typewriter`, `comic_slam`, `cinema_sub`), exports `.srt`/`.vtt`/`.ass`, and generates valid YouTube description chapters. |
| **Overlays, Masks & VFX FX** | FFmpeg `overlay` / `chromakey` / `rgbashift` / `zoompan` | Composites alpha VFX, looped static PNG logos with motion (`slide_in_left`/`right`/`bottom`, `float_bob`), green-screen clips, blend modes (`screen`, `add`, `multiply`, `overlay`), `privacyBlurs` (redact secrets/faces), `spotlights`, 13 color grades, `anamorphicBars` (2.39:1), progress bars, and live audio waveforms. |
| **Visual QA & Thumbnail** | FFmpeg `xstack` + Chromium | Extracts PNG keyframes + tiled contact sheets so the AI can visually review its edit, and renders crisp **`1280x720` YouTube thumbnails** (`left_bold`, `center_impact`, `split_contrast`). |

> You can also hand **any existing recording** (`.mp4`, `.mov`, `.mkv`, etc.) straight to the AI and ask it to cut dead air, reframe to vertical, add captions/music/VFX, create a thumbnail, and post it.

---

## How to Install & Use (Windows — Easiest)

### 1. Download & Install the App
1. Go to the **[Releases page](https://github.com/devresu/YouAndTik/releases/latest)**.
2. Download **`YouAndTik_2.1.0_x64-setup.exe`** and run the installer (bundles the desktop app, the 27-tool MCP server, FFmpeg, and FFprobe — no extra cloning or `npm install` required).
   - **Prerequisites:** **Node.js 20+** (to run the bundled MCP server) and any **Chromium-based browser** (Chrome, Helium, Brave, Vivaldi, or Edge). Optional: `pip install edge-tts` for neural voiceovers (Windows built-in voices work offline as a fallback).

### 2. Sign In to YouTube or TikTok (No API Keys Needed)
1. Launch **YouAndTik**.
2. Open the **Management** tab.
3. Click **YouTube** or **TikTok** → click **Sign in with Google** or **Sign in with TikTok**.
4. Your default browser opens in an isolated local profile. Sign in normally (2FA and passkeys work normally; YouAndTik never sees your password). Once logged in, your account saves locally and the login window closes automatically.
5. Keep **AI posting** toggled **ON** for the account you want your AI agents to use.

### 3. Connect to Claude or Antigravity
1. Open the **Console** tab inside **YouAndTik**.
2. Pick **Antigravity**, **Claude Desktop**, or **Claude Code**, and click **Copy** (the paths are pre-filled automatically for your install location!):
   - **Claude Code:** paste the `claude mcp add ...` command into a terminal once.
   - **Claude Desktop:** paste the JSON into `%APPDATA%\Claude\claude_desktop_config.json` and restart Claude Desktop.
   - **Antigravity:** paste the JSON into `~/.gemini/antigravity/mcp_config.json` and reload.

### 4. Ask the AI to Make, Edit, or Post Videos
Once connected, watch every tool call stream live in the **Console** tab while you prompt your agent:

- **Edit an existing recording:**
  > *"Take `C:\Users\me\Videos\gameplay.mp4`, remove dead air/pauses, reframe it to a 9:16 Short with blurred background, add `hormozi_pop` captions, mix a `synth_pulse` beat underneath that ducks when I speak, blur the top-left corner, show me a contact sheet, and upload to YouTube as Private with a thumbnail."*
- **Record Roblox (or any app) gameplay and edit it:**
  > *"Start recording my Roblox window with `CABLE Output (VB-Audio Virtual Cable)` audio."* → *(play)* → *"Stop recording, cut boring pauses, add beat-synced zoom punches + a lightning VFX hit, build a `1280x720` thumbnail, and save it as a TikTok draft."*
  *(Tip: YouAndTik records your screen/window while **you** play. To capture game sound instead of your mic, route game audio into VB-Audio Virtual Cable.)*
- **Create a video from scratch:**
  > *"Make a 20-second vertical YouTube Short about 3 facts about space. Generate a neural voiceover, a custom WebGL glowing portal shader behind it, synced karaoke captions, a lofi beat, a progress bar, and inspect the frames before posting."*

---

## Install for Claude Code

### Option 1: Install as a Skill + Plugin (from GitHub)

Once you clone or add this repository as a marketplace in Claude Code:

```text
/plugin marketplace add devresu/YouAndTik
/plugin install youandtik@youandtik-marketplace
```

Then build the local MCP server once:

```powershell
cd <path-to-YouAndTik>
npm --prefix mcp-server install
npm --prefix mcp-server run build
```

*(Or run `./scripts/install-skill.ps1 -RegisterClaudeCode -InstallSkillCopies` on Windows to install dependencies, build `mcp-server`, copy `SKILL.md`, and register the MCP server in one step.)*

### Option 2: Direct MCP + Skill Setup (Manual)

```powershell
git clone https://github.com/devresu/YouAndTik.git
cd YouAndTik
npm --prefix mcp-server install
npm --prefix mcp-server run build

# Register MCP server
claude mcp add --scope user youandtik -- "C:\Program Files\nodejs\node.exe" "$PWD\mcp-server\dist\index.js"

# Install the Skill (optional, teaches Claude the full studio workflow)
New-Item -ItemType Directory -Force "$env:USERPROFILE\.claude\skills\youandtik" | Out-Null
Copy-Item -Force -Recurse "skills\youandtik\*" "$env:USERPROFILE\.claude\skills\youandtik"
```

---

## Install for Claude Desktop

1. Clone and build the MCP server:
   ```powershell
   git clone https://github.com/devresu/YouAndTik.git
   cd YouAndTik
   npm --prefix mcp-server install
   npm --prefix mcp-server run build
   ```
2. Open `%APPDATA%\Claude\claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`) and add:
   ```json
   {
     "mcpServers": {
       "youandtik": {
         "command": "C:\\Program Files\\nodejs\\node.exe",
         "args": ["C:\\FULL\\PATH\\TO\\YouAndTik\\mcp-server\\dist\\index.js"]
       }
     }
   }
   ```
3. Restart Claude Desktop. *(Or open the YouAndTik desktop app → **Console** tab and click **Copy** with the exact paths pre-filled!)*

---

## Install for Google Antigravity

### Option 1: Install as an Antigravity Plugin (Skill + MCP bundled)

Copy or clone the repo into your global Antigravity plugins folder (`%USERPROFILE%\.gemini\config\plugins\youandtik` on Windows, `~/.gemini/config/plugins/youandtik` on macOS/Linux):

```powershell
git clone https://github.com/devresu/YouAndTik.git "$env:USERPROFILE\.gemini\config\plugins\youandtik"
cd "$env:USERPROFILE\.gemini\config\plugins\youandtik"
npm --prefix mcp-server install
npm --prefix mcp-server run build
```

Update `mcp_config.json` inside that folder to point to the full path of `mcp-server/dist/index.js` if needed, then enable **youandtik** in Antigravity's **Plugins** / **Customizations** view.

### Option 2: Standalone MCP Server + Skill

```powershell
git clone https://github.com/devresu/YouAndTik.git
cd YouAndTik
npm --prefix mcp-server install
npm --prefix mcp-server run build

# Copy the Skill
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\skills\youandtik" | Out-Null
Copy-Item -Force -Recurse "skills\youandtik\*" "$env:USERPROFILE\.gemini\config\skills\youandtik"
```

Then add this entry to `~/.gemini/antigravity/mcp_config.json`:

```json
{
  "mcpServers": {
    "youandtik": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\FULL\\PATH\\TO\\YouAndTik\\mcp-server\\dist\\index.js"]
    }
  }
}
```

---

## Desktop App Quick Start (Connect Your Accounts)

On Windows, double-click **`start.bat`** and pick **`[1] Run Dev`** (or run manually):

```powershell
npm install
npm --prefix mcp-server install
npm run mcp:build
npm run tauri dev
```

1. Open the **Management** tab.
2. Click **YouTube** or **TikTok**.
3. Click **Sign in with Google** or **Sign in with TikTok** — your default Chromium browser opens in an isolated local profile. Sign in normally (2FA & passkeys supported).
4. Toggle **AI posting** per account and pick your default account/visibility.
5. Open the **Console** tab to watch live MCP calls, run a **Self-test**, and copy exact configs for **Antigravity**, **Claude Desktop**, or **Claude Code**.

### Optional Requirements

- **Node.js 20+** (required for the MCP server)
- **Rust + Cargo** (only needed to run/build the Tauri desktop app)
- **Python + `edge-tts`** (`pip install edge-tts`, optional — enables realistic neural voiceovers with exact word timestamps; otherwise Windows SAPI is used as fallback)
- **Chromium-based browser** (Helium, Chrome, Brave, Vivaldi, or Edge — used for direct sign-in, alpha VFX rendering, and `1280x720` thumbnails)
- **FFmpeg & FFprobe** are **bundled automatically** via `ffmpeg-static` and `ffprobe-static`.

---

## All 28 MCP Tools

| Category | Tools |
| --- | --- |
| **Accounts & System** | `list_connected_accounts`, `get_account_status`, `check_video_tools`, `list_recent_activity` |
| **Recording & Analysis** | `list_capture_devices`, `record_media`, `detect_silence`, `extract_frames` |
| **Audio & Voice Studio** | `list_voices`, `generate_voiceover`, `generate_audio`, `mix_audio_tracks`, `extract_audio`, `analyze_audio`, `analyze_audio_beats` |
| **VFX, Shaders & Thumbnails** | `create_vfx_animation`, `generate_captions_file`, `export_subtitles`, `generate_chapters`, `create_thumbnail` |
| **Editing & Inspection** | `edit_video`, `create_split_screen`, `create_video`, `inspect_video` |
| **Publishing** | `upload_youtube_video`, `query_tiktok_creator_info`, `upload_tiktok_video`, `check_tiktok_publish_status` |

---

## Security & Privacy

- Direct browser sessions stay in isolated local profiles under `%APPDATA%\YouAndTik\profiles\` and are removed on disconnect.
- Optional OAuth API credentials live in `.env` (gitignored; see [.env.example](.env.example)), and API tokens are encrypted at rest with **AES-256-GCM**.
- Secrets and tokens are **never** returned to AI agents.
- The local desktop bridge (`127.0.0.1:47321`) enforces a random per-session Bearer token generated by the Tauri host.

## License

[MIT](LICENSE)
