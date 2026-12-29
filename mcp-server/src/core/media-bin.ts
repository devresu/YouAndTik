import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getSettings } from './store.js';

const require = createRequire(import.meta.url);

export function resolveBundledBinary(pkg: 'ffmpeg-static' | 'ffprobe-static'): string | undefined {
  try {
    if (pkg === 'ffmpeg-static') {
      const mod = require('ffmpeg-static') as string | null;
      if (mod && fs.existsSync(mod)) return mod;
    } else {
      const mod = require('ffprobe-static') as { path?: string } | null;
      if (mod?.path && fs.existsSync(mod.path)) return mod.path;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

export function runCommand(
  bin: string,
  args: string[],
  timeoutMs = 240_000,
  stdinData?: string
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s: ${path.basename(bin)}`));
    }, timeoutMs);

    if (stdinData !== undefined && proc.stdin) {
      proc.stdin.write(stdinData);
      proc.stdin.end();
    }

    proc.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? -1 });
    });
  });
}

export async function resolveExecutable(
  name: 'ffmpeg' | 'ffprobe'
): Promise<{ path: string; source: 'system' | 'bundled' } | null> {
  try {
    const res = await runCommand(name, ['-version'], 5000);
    if (res.code === 0) return { path: name, source: 'system' };
  } catch {
    // fall through
  }
  const bundled = resolveBundledBinary(name === 'ffmpeg' ? 'ffmpeg-static' : 'ffprobe-static');
  if (bundled) return { path: bundled, source: 'bundled' };
  return null;
}

export async function requireFfmpeg(): Promise<string> {
  const found = await resolveExecutable('ffmpeg');
  if (!found) {
    throw new Error('FFmpeg is not available. Reinstall mcp-server dependencies or install FFmpeg.');
  }
  return found.path;
}

export async function requireFfprobe(): Promise<string> {
  const found = await resolveExecutable('ffprobe');
  if (!found) {
    throw new Error('FFprobe is not available. Reinstall mcp-server dependencies or install FFmpeg.');
  }
  return found.path;
}

export async function resolvePython(): Promise<string | null> {
  const candidates = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    try {
      const r = await runCommand(cmd, ['--version'], 4000);
      if (r.code === 0) return cmd;
    } catch {
      // try next
    }
  }
  return null;
}

export function getStudioSubdir(
  subdir: 'audio' | 'vfx' | 'recordings' | 'edits' | 'thumbnails' | 'frames' | 'models' | 'reactions' | 'broll' | 'sfx_library'
): string {
  const base = getSettings().outputDirectory;
  const dir = path.join(base, subdir);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function safeFileName(raw: string, ext: string): string {
  const cleaned = raw.replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').trim() || `asset-${Date.now()}`;
  return cleaned.toLowerCase().endsWith(ext.toLowerCase()) ? cleaned : `${cleaned}${ext}`;
}

export function findSystemFont(bold = true): string | undefined {
  const candidates =
    process.platform === 'win32'
      ? bold
        ? [
            'C:\\Windows\\Fonts\\impact.ttf',
            'C:\\Windows\\Fonts\\segoeuib.ttf',
            'C:\\Windows\\Fonts\\arialbd.ttf',
            'C:\\Windows\\Fonts\\segoeui.ttf',
            'C:\\Windows\\Fonts\\arial.ttf',
          ]
        : [
            'C:\\Windows\\Fonts\\segoeui.ttf',
            'C:\\Windows\\Fonts\\arial.ttf',
            'C:\\Windows\\Fonts\\calibri.ttf',
          ]
      : process.platform === 'darwin'
      ? bold
        ? [
            '/System/Library/Fonts/Supplemental/Impact.ttf',
            '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
            '/System/Library/Fonts/Helvetica.ttc',
          ]
        : [
            '/System/Library/Fonts/Supplemental/Arial.ttf',
            '/System/Library/Fonts/Helvetica.ttc',
          ]
      : [
          '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
          '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
        ];
  return candidates.find((p) => fs.existsSync(p));
}

export function escapeFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

export function sanitizeHexColor(input: string | undefined, fallback: string): string {
  if (!input) return fallback;
  const cleaned = input.trim();
  if (/^#?[0-9a-fA-F]{6}$/.test(cleaned)) {
    return cleaned.startsWith('#') ? cleaned : `#${cleaned}`;
  }
  return fallback;
}
