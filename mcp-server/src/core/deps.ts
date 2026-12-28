import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectBlender } from './blender.js';
import { detectChromiumBrowser } from './browser.js';
import { resolveExecutable, resolvePython, runCommand } from './media-bin.js';
import { logEvent } from './store.js';

export interface DependencyCheck {
  id: 'ffmpeg' | 'ffprobe' | 'babylon' | 'blender' | 'sfx_engine' | 'node' | 'chromium' | 'python' | 'edge_tts' | 'vb_cable';
  label: string;
  category: string;
  ok: boolean;
  required: boolean;
  bundled: boolean;
  autoInstallable: boolean;
  detail: string;
}

export interface DependenciesReport {
  allRequiredOk: boolean;
  missingAutoInstallable: string[];
  items: DependencyCheck[];
  installScriptPath?: string;
}

function findInstallScriptPath(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../../scripts/install-deps.ps1'),
    path.resolve(here, '../../install-deps.ps1'),
    path.resolve(process.cwd(), 'scripts/install-deps.ps1'),
    path.resolve(path.dirname(process.execPath), 'install-deps.ps1'),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

function checkBabylonBundled(): { ok: boolean; detail: string } {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../node_modules/babylonjs'),
    path.resolve(process.cwd(), 'mcp-server/node_modules/babylonjs'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'babylon.js'))) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: string };
        return { ok: true, detail: `v${pkg.version || 'bundled'} (offline PBR + Bloom + GLB)` };
      } catch {
        return { ok: true, detail: 'Bundled (offline PBR + Bloom + GLB)' };
      }
    }
  }
  return { ok: false, detail: 'Missing — run npm --prefix mcp-server install' };
}

export async function checkAllDependencies(): Promise<DependenciesReport> {
  const items: DependencyCheck[] = [];

  // 1. FFmpeg
  const ffmpeg = await resolveExecutable('ffmpeg');
  items.push({
    id: 'ffmpeg',
    label: 'FFmpeg',
    category: 'Video, Audio & Editing',
    ok: Boolean(ffmpeg),
    required: true,
    bundled: ffmpeg?.source === 'bundled',
    autoInstallable: false,
    detail: ffmpeg ? `${ffmpeg.source} (${path.basename(ffmpeg.path)})` : 'Missing bundled FFmpeg binary',
  });

  // 2. FFprobe
  const ffprobe = await resolveExecutable('ffprobe');
  items.push({
    id: 'ffprobe',
    label: 'FFprobe',
    category: 'Media Inspection',
    ok: Boolean(ffprobe),
    required: true,
    bundled: ffprobe?.source === 'bundled',
    autoInstallable: false,
    detail: ffprobe ? `${ffprobe.source} (${path.basename(ffprobe.path)})` : 'Missing bundled FFprobe binary',
  });

  // 3. Babylon.js 3D Engine
  const babylon = checkBabylonBundled();
  items.push({
    id: 'babylon',
    label: 'Babylon.js 3D Engine',
    category: '3D Models, Bloom & PBR',
    ok: babylon.ok,
    required: true,
    bundled: true,
    autoInstallable: false,
    detail: babylon.detail,
  });

  // 3b. Optional Blender (for photoreal EEVEE / Cycles renders & .blend/.fbx files!)
  const blender = detectBlender();
  items.push({
    id: 'blender',
    label: 'Blender (Optional)',
    category: 'Photoreal Cycles/EEVEE 3D',
    ok: blender.available,
    required: false,
    bundled: false,
    autoInstallable: false,
    detail: blender.available ? `Blender ${blender.version} ready` : 'Optional: install Blender for photoreal EEVEE/Cycles renders',
  });

  // 4. Built-in SFX & Music Synth
  items.push({
    id: 'sfx_engine',
    label: 'SFX & Music Synth',
    category: '45 SFX + 7 Music Presets',
    ok: true,
    required: true,
    bundled: true,
    autoInstallable: false,
    detail: 'Built-in pure Node.js 44.1 kHz stereo WAV synth',
  });

  // 5. Node.js runtime
  const nodeMajor = Number(process.versions.node.split('.')[0] || 0);
  items.push({
    id: 'node',
    label: 'Node.js Runtime',
    category: 'MCP Server & Bridge',
    ok: nodeMajor >= 20,
    required: true,
    bundled: false,
    autoInstallable: false,
    detail: `v${process.versions.node}${nodeMajor < 20 ? ' (Node 20+ recommended)' : ''}`,
  });

  // 6. Chromium browser (VFX, shaders, 3D renders, thumbnails, sign-in)
  const browser = detectChromiumBrowser();
  items.push({
    id: 'chromium',
    label: 'Chromium VFX/3D Browser',
    category: 'VFX, Shaders, 3D & Sign-In',
    ok: Boolean(browser),
    required: true,
    bundled: false,
    autoInstallable: true,
    detail: browser ? `${browser.name}${browser.isDefault ? ' (default)' : ''}` : 'No Chromium browser found — can install Playwright Chromium',
  });

  // 7. Python 3
  const py = await resolvePython();
  let pyDetail = 'Not found (Windows SAPI voice fallback still works)';
  if (py) {
    try {
      const r = await runCommand(py, ['--version'], 4000);
      pyDetail = (r.stdout || r.stderr).trim() || py;
    } catch {
      pyDetail = py;
    }
  }
  items.push({
    id: 'python',
    label: 'Python 3',
    category: 'Neural Voiceover Runtime',
    ok: Boolean(py),
    required: false,
    bundled: false,
    autoInstallable: false,
    detail: pyDetail,
  });

  // 8. edge-tts (neural TTS + word timestamps)
  let edgeOk = false;
  let edgeDetail = py ? 'Not installed — click Install missing for neural voices' : 'Requires Python 3 (Windows SAPI fallback active)';
  if (py) {
    try {
      const r = await runCommand(py, ['-c', 'import edge_tts; print(getattr(edge_tts, "__version__", "installed"))'], 5000);
      if (r.code === 0) {
        edgeOk = true;
        edgeDetail = `edge-tts ${r.stdout.trim()}`;
      }
    } catch {
      // keep missing
    }
  }
  items.push({
    id: 'edge_tts',
    label: 'Neural Voice (edge-tts)',
    category: 'Voiceover & Word Sync',
    ok: edgeOk,
    required: false,
    bundled: false,
    autoInstallable: Boolean(py),
    detail: edgeDetail,
  });

  // 9. Optional VB-Audio Virtual Cable (for capturing game/system audio cleanly)
  if (process.platform === 'win32' && ffmpeg) {
    let cableOk = false;
    try {
      const r = await runCommand(ffmpeg.path, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], 6000);
      cableOk = /CABLE Output/i.test(r.stderr);
    } catch {
      cableOk = false;
    }
    items.push({
      id: 'vb_cable',
      label: 'VB-Audio Virtual Cable',
      category: 'Game / System Audio (Optional)',
      ok: cableOk,
      required: false,
      bundled: false,
      autoInstallable: false,
      detail: cableOk ? 'Detected — ready for game/app audio recording' : 'Optional: install VB-Cable to capture game audio separately from mic',
    });
  }

  const allRequiredOk = items.filter((i) => i.required).every((i) => i.ok);
  const missingAutoInstallable = items.filter((i) => !i.ok && i.autoInstallable).map((i) => i.id);

  return {
    allRequiredOk,
    missingAutoInstallable,
    items,
    installScriptPath: findInstallScriptPath(),
  };
}

export async function installMissingDependencies(): Promise<{
  installed: string[];
  failed: Array<{ id: string; error: string }>;
  status: DependenciesReport;
}> {
  const before = await checkAllDependencies();
  const installed: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];

  // Install edge-tts via Python pip when Python is present and edge-tts is missing
  const edgeItem = before.items.find((i) => i.id === 'edge_tts');
  if (edgeItem && !edgeItem.ok && edgeItem.autoInstallable) {
    const py = await resolvePython();
    if (py) {
      logEvent('info', 'system', 'deps_install', 'Installing edge-tts for neural voiceovers & word timestamps...');
      try {
        const r = await runCommand(py, ['-m', 'pip', 'install', '--user', '--upgrade', 'edge-tts'], 180_000);
        if (r.code === 0) {
          installed.push('edge_tts');
          logEvent('success', 'system', 'deps_installed', 'Installed edge-tts successfully.');
        } else {
          const msg = (r.stderr || r.stdout).slice(-400);
          failed.push({ id: 'edge_tts', error: msg });
          logEvent('error', 'system', 'deps_failed', `edge-tts install failed: ${msg}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failed.push({ id: 'edge_tts', error: msg });
      }
    }
  }

  // Install Playwright Chromium only if no Chromium browser is installed on the machine
  const browserItem = before.items.find((i) => i.id === 'chromium');
  if (browserItem && !browserItem.ok) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const cliCandidates = [
      path.resolve(here, '../../node_modules/playwright-core/cli.js'),
      path.resolve(process.cwd(), 'mcp-server/node_modules/playwright-core/cli.js'),
    ];
    const cliPath = cliCandidates.find((p) => fs.existsSync(p));
    if (cliPath) {
      logEvent('info', 'system', 'deps_install', 'No Chromium browser found — installing Playwright Chromium for VFX, shaders, and 3D renders...');
      try {
        const r = await runCommand(process.execPath, [cliPath, 'install', 'chromium'], 300_000);
        if (r.code === 0) {
          installed.push('chromium');
          logEvent('success', 'system', 'deps_installed', 'Installed Playwright Chromium successfully.');
        } else {
          const msg = (r.stderr || r.stdout).slice(-400);
          failed.push({ id: 'chromium', error: msg });
          logEvent('error', 'system', 'deps_failed', `Chromium install failed: ${msg}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failed.push({ id: 'chromium', error: msg });
      }
    } else {
      failed.push({ id: 'chromium', error: 'playwright-core CLI not found.' });
    }
  }

  return {
    installed,
    failed,
    status: await checkAllDependencies(),
  };
}
