import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getStudioSubdir, requireFfmpeg, resolvePython, runCommand, safeFileName } from './media-bin.js';
import { logEvent } from './store.js';

export interface SearchSfxResultItem {
  index: number;
  title: string;
  source: 'local' | 'freesound' | 'openverse';
  durationSec?: number;
  license?: string;
  author?: string;
  downloadUrl?: string;
  localPath?: string;
  tags?: string[];
}

export interface SearchMediaResultItem {
  index: number;
  title: string;
  source: 'local' | 'emoji_pack' | 'openverse' | 'wikimedia' | 'imgflip' | 'giphy' | 'pexels' | 'pixabay';
  mediaType?: 'image' | 'gif' | 'sticker' | 'emoji' | 'meme' | 'video';
  width?: number;
  height?: number;
  durationSec?: number;
  license?: string;
  author?: string;
  downloadUrl?: string;
  localPath?: string;
  transparent?: boolean;
}

// High-res transparent Twemoji PNG codes (CC-BY-4.0, verified HTTP 200 on jsDelivr CDN)
const EMOJI_REACTION_MAP: Array<{ keys: string[]; code: string; name: string }> = [
  { keys: ['goofy', 'zany', 'crazy', 'silly', 'derp'], code: '1F92A', name: 'Zany Face' },
  { keys: ['freaky', 'wild', 'tongue', 'drool'], code: '1F924', name: 'Drooling Face' },
  { keys: ['skull', 'dead', 'rip', 'ded', 'bruh'], code: '1F480', name: 'Skull' },
  { keys: ['shock', 'shocked', 'omg', 'surprised', 'gasp', 'scream'], code: '1F631', name: 'Screaming Fear' },
  { keys: ['mind_blown', 'mindblown', 'explode', 'boom'], code: '1F92F', name: 'Exploding Head' },
  { keys: ['crying', 'laugh', 'laughing', 'rofl', 'funny', 'hilarious'], code: '1F923', name: 'Rolling On Floor Laughing' },
  { keys: ['sob', 'cry', 'sad', 'tears'], code: '1F62D', name: 'Loudly Crying Face' },
  { keys: ['clown', 'fool', 'dumb', 'fail'], code: '1F921', name: 'Clown Face' },
  { keys: ['nerd', 'ackchyually', 'glasses', 'smart'], code: '1F913', name: 'Nerd Face' },
  { keys: ['eyes', 'look', 'sus', 'suspicious', 'stare', 'side_eye'], code: '1F440', name: 'Eyes' },
  { keys: ['fire', 'lit', 'hot', 'goat'], code: '1F525', name: 'Fire' },
  { keys: ['angry', 'mad', 'rage', 'furious'], code: '1F92C', name: 'Symbols On Mouth' },
  { keys: ['cool', 'sunglasses', 'sigma', 'chill'], code: '1F60E', name: 'Sunglasses Face' },
  { keys: ['smirk', 'sly', 'rizz', 'smooth'], code: '1F60F', name: 'Smirking Face' },
  { keys: ['woozy', 'drunk', 'dizzy', 'cursed'], code: '1F974', name: 'Woozy Face' },
  { keys: ['melting', 'awkward', 'cringe', 'help'], code: '1FAE0', name: 'Melting Face' },
  { keys: ['peek', 'peeking', 'scared', 'nervous', 'horror'], code: '1FAE3', name: 'Peeking Eye' },
  { keys: ['salute', 'respect', 'rip_salute', 'gg'], code: '1FAE1', name: 'Saluting Face' },
  { keys: ['money', 'rich', 'cash', 'profit', 'dollar'], code: '1F911', name: 'Money-Mouth Face' },
  { keys: ['ghost', 'spooky', 'creepy'], code: '1F47B', name: 'Ghost' },
  { keys: ['hundred', '100', 'perfect', 'facts', 'real'], code: '1F4AF', name: 'Hundred Points' },
  { keys: ['crown', 'king', 'winner', 'win', 'victory'], code: '1F451', name: 'Crown' },
  { keys: ['warning', 'alert', 'danger', 'caution'], code: '26A0', name: 'Warning' },
  { keys: ['sweat', 'nervous_laugh', 'phew'], code: '1F605', name: 'Grinning Sweat' },
  { keys: ['shrug', 'idk', 'whatever'], code: '1F937', name: 'Shrug' },
  { keys: ['heart', 'love', 'wholesome'], code: '2764', name: 'Red Heart' },
  { keys: ['thumbs_up', 'approve', 'good', 'yes'], code: '1F44D', name: 'Thumbs Up' },
  { keys: ['water', 'splash', 'drop', 'droplet', 'hydrate'], code: '1F4A7', name: 'Droplet' },
  { keys: ['devil', 'evil', 'devious', 'demon'], code: '1F608', name: 'Smiling Devil' },
  { keys: ['alien', 'weird', 'ufo'], code: '1F47D', name: 'Alien' },
  { keys: ['flushed', 'blush', 'embarrassed', 'shy'], code: '1F633', name: 'Flushed Face' },
  { keys: ['moai', 'stone', 'bruh_face', 'gigachad'], code: '1F5FF', name: 'Moai' },
];

function isSafeDownloadUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

async function fetchJsonWithTimeout<T>(url: string, headers: Record<string, string> = {}, timeoutMs = 12_000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'YouAndTik-Studio/3.0.1 (https://github.com/devresu/YouAndTik)',
        ...headers,
      },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadBinary(url: string, destPath: string, maxBytes = 40 * 1024 * 1024): Promise<string> {
  if (!isSafeDownloadUrl(url)) throw new Error(`Blocked unsafe URL: ${url}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'YouAndTik-Studio/3.0.1' },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error(`Asset too large (${Math.round(ab.byteLength / 1048576)} MB).`);
    if (ab.byteLength < 64) throw new Error('Downloaded file was unexpectedly empty.');
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, Buffer.from(ab));
    return destPath;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Removes solid/light border backgrounds (white, pale blue, gray, green screen) from memes & reaction emojis
 * using fast Python Pillow border flood-fill with soft anti-aliased edge feathering!
 */
export async function removeSolidBackground(
  inputPath: string,
  outputPath?: string,
  tolerance = 42
): Promise<{ outputPath: string; method: string }> {
  const src = path.resolve(inputPath);
  if (!fs.existsSync(src)) throw new Error(`Image not found: ${src}`);
  const out = outputPath
    ? path.resolve(outputPath)
    : path.join(getStudioSubdir('reactions'), `${path.basename(src, path.extname(src))}-cutout.png`);
  fs.mkdirSync(path.dirname(out), { recursive: true });

  const py = await resolvePython();
  if (!py) throw new Error('Python + Pillow required for automatic sticker background removal.');

  const script = [
    'from PIL import Image',
    'from collections import deque',
    'import sys',
    'src, dst, tol = sys.argv[1], sys.argv[2], float(sys.argv[3])',
    'img = Image.open(src).convert("RGBA")',
    'w, h = img.size',
    'px = img.load()',
    'corners = [px[0,0][:3], px[w-1,0][:3], px[0,h-1][:3], px[w-1,h-1][:3]]',
    'bg = tuple(sorted(c[i] for c in corners)[1] for i in range(3))',
    'def dist(rgb): return ((rgb[0]-bg[0])**2 + (rgb[1]-bg[1])**2 + (rgb[2]-bg[2])**2) ** 0.5',
    'visited = [[False]*w for _ in range(h)]',
    'q = deque()',
    'for x in range(w):',
    '  for y in (0, h-1):',
    '    if not visited[y][x] and dist(px[x,y][:3]) <= tol:',
    '      visited[y][x] = True; q.append((x,y))',
    'for y in range(h):',
    '  for x in (0, w-1):',
    '    if not visited[y][x] and dist(px[x,y][:3]) <= tol:',
    '      visited[y][x] = True; q.append((x,y))',
    'while q:',
    '  x, y = q.popleft()',
    '  d = dist(px[x,y][:3])',
    '  if d <= tol * 0.72: px[x,y] = (px[x,y][0], px[x,y][1], px[x,y][2], 0)',
    '  else:',
    '    a = int(min(255, max(0, ((d - tol*0.72) / max(1, tol*0.28)) * 255)))',
    '    px[x,y] = (px[x,y][0], px[x,y][1], px[x,y][2], min(px[x,y][3], a))',
    '  for nx, ny in ((x+1,y),(x-1,y),(x,y+1),(x,y-1)):',
    '    if 0 <= nx < w and 0 <= ny < h and not visited[ny][nx]:',
    '      if dist(px[nx,ny][:3]) <= tol:',
    '        visited[ny][nx] = True; q.append((nx,ny))',
    'bbox = img.getbbox()',
    'if bbox: img = img.crop(bbox)',
    'img.save(dst, "PNG")',
    'print("OK")',
  ].join('\n');

  const tmpPy = path.join(os.tmpdir(), `yt-cutout-${Date.now()}.py`);
  fs.writeFileSync(tmpPy, script, 'utf8');
  try {
    const r = await runCommand(py, [tmpPy, src, out, String(Math.max(10, Math.min(120, tolerance)))], 45_000);
    if (r.code !== 0 || !fs.existsSync(out)) {
      throw new Error(`Background removal failed: ${r.stderr.slice(-400)}`);
    }
    return { outputPath: out, method: 'pillow_border_floodfill' };
  } finally {
    try {
      if (fs.existsSync(tmpPy)) fs.unlinkSync(tmpPy);
    } catch {
      // ignore
    }
  }
}

/* ==========================================================================
 * Real Huge SFX Library Search (Local + Freesound API + Openverse Audio!)
 * ========================================================================== */

export async function searchSfx(input: {
  query: string;
  limit?: number;
  download?: boolean;
  downloadIndex?: number;
  maxDurationSec?: number;
}): Promise<{
  query: string;
  results: SearchSfxResultItem[];
  downloadedPath?: string;
  sourcesChecked: string[];
  notes: string[];
}> {
  const query = input.query.trim();
  if (!query) throw new Error('Search query cannot be empty.');
  const limit = Math.max(1, Math.min(20, input.limit ?? 8));
  const results: SearchSfxResultItem[] = [];
  const sourcesChecked: string[] = [];
  const notes: string[] = [];
  const qLower = query.toLowerCase();

  // 1. Local custom SFX library first (instant offline reuse!)
  const localDir = getStudioSubdir('sfx_library');
  sourcesChecked.push('local_sfx_library');
  for (const f of fs.readdirSync(localDir)) {
    if (!/\.(wav|mp3|m4a|ogg|flac)$/i.test(f)) continue;
    if (f.toLowerCase().includes(qLower) || qLower.split(/\s+/).some((t) => t.length > 2 && f.toLowerCase().includes(t))) {
      const full = path.join(localDir, f);
      results.push({
        index: results.length,
        title: path.basename(f, path.extname(f)),
        source: 'local',
        license: 'local-user-file',
        localPath: full,
      });
    }
  }

  // 2. Freesound API (600,000+ real CC sound effects when FREESOUND_API_KEY is configured)
  const freesoundKey = (process.env.FREESOUND_API_KEY || '').trim();
  if (freesoundKey && results.length < limit) {
    sourcesChecked.push('freesound');
    try {
      const durFilter = input.maxDurationSec ? `&filter=duration:[0 TO ${input.maxDurationSec}]` : '';
      const url = `https://freesound.org/apiv2/search/text/?query=${encodeURIComponent(query)}&page_size=${limit}&fields=id,name,duration,license,username,previews,tags${durFilter}&token=${encodeURIComponent(freesoundKey)}`;
      const data = await fetchJsonWithTimeout<{
        results?: Array<{
          id: number;
          name: string;
          duration?: number;
          license?: string;
          username?: string;
          tags?: string[];
          previews?: { 'preview-hq-mp3'?: string; 'preview-lq-mp3'?: string };
        }>;
      }>(url);
      for (const item of data.results ?? []) {
        const dl = item.previews?.['preview-hq-mp3'] || item.previews?.['preview-lq-mp3'];
        if (!dl) continue;
        results.push({
          index: results.length,
          title: item.name,
          source: 'freesound',
          durationSec: item.duration ? Math.round(item.duration * 100) / 100 : undefined,
          license: item.license,
          author: item.username,
          tags: item.tags?.slice(0, 6),
          downloadUrl: dl,
        });
      }
    } catch (err) {
      notes.push(`Freesound lookup skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 3. Openverse Audio API (100% FREE, NO API KEY, millions of CC audio/SFX clips!)
  if (results.length < limit) {
    sourcesChecked.push('openverse_audio');
    try {
      const url = `https://api.openverse.org/v1/audio/?q=${encodeURIComponent(query)}&page_size=${limit}`;
      const data = await fetchJsonWithTimeout<{
        results?: Array<{
          title?: string;
          url?: string;
          duration?: number;
          license?: string;
          creator?: string;
          tags?: Array<{ name?: string }>;
        }>;
      }>(url);
      for (const item of data.results ?? []) {
        if (!item.url || !isSafeDownloadUrl(item.url)) continue;
        const durSec = item.duration ? Math.round((item.duration / 1000) * 100) / 100 : undefined;
        if (input.maxDurationSec && durSec && durSec > input.maxDurationSec) continue;
        results.push({
          index: results.length,
          title: item.title || 'Sound Effect',
          source: 'openverse',
          durationSec: durSec,
          license: item.license ? `CC-${item.license.toUpperCase()}` : undefined,
          author: item.creator,
          tags: item.tags?.map((t) => t.name || '').filter(Boolean).slice(0, 6),
          downloadUrl: item.url,
        });
        if (results.length >= limit) break;
      }
    } catch (err) {
      notes.push(`Openverse Audio lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!freesoundKey) {
    notes.push(`Tip: add FREESOUND_API_KEY in .env for 600,000+ dedicated SFX, or drop meme MP3/WAV files in ${localDir}.`);
  }

  let downloadedPath: string | undefined;
  if (input.download && results.length > 0) {
    const idx = Math.max(0, Math.min(results.length - 1, input.downloadIndex ?? 0));
    const chosen = results[idx];
    if (chosen.localPath) {
      downloadedPath = chosen.localPath;
    } else if (chosen.downloadUrl) {
      const extGuess = path.extname(new URL(chosen.downloadUrl).pathname).toLowerCase() || '.mp3';
      const rawName = safeFileName(`sfx-${chosen.title.slice(0, 36)}-${Date.now()}${extGuess}`, extGuess);
      const rawDest = path.join(os.tmpdir(), rawName);
      const wavDest = path.join(localDir, safeFileName(`${query}-${chosen.title.slice(0, 28)}.wav`, '.wav'));
      try {
        await downloadBinary(chosen.downloadUrl, rawDest);
        const ffmpeg = await requireFfmpeg();
        const conv = await runCommand(
          ffmpeg,
          ['-y', '-i', rawDest, '-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2', wavDest],
          45_000
        );
        if (conv.code !== 0) {
          throw new Error(`Audio normalize failed: ${conv.stderr.slice(-400)}`);
        }
        chosen.localPath = wavDest;
        downloadedPath = wavDest;
        logEvent('success', 'audio', 'sfx_downloaded', `Downloaded SFX "${chosen.title}" (${chosen.source}) -> ${path.basename(wavDest)}.`);
      } finally {
        try {
          if (fs.existsSync(rawDest)) fs.unlinkSync(rawDest);
        } catch {
          // ignore
        }
      }
    }
  }

  return { query, results, downloadedPath, sourcesChecked, notes };
}

/* ==========================================================================
 * Universal Media Search: Images, Photos, GIFs, Memes, Stickers, B-Roll & Emojis
 * ========================================================================== */

export type MediaSearchKind = 'any' | 'image' | 'photo' | 'gif' | 'sticker' | 'meme' | 'video' | 'emoji';

let imgflipCache: { at: number; memes: Array<{ name: string; url: string; width: number; height: number }> } | null = null;

async function fetchImgflipMemes(): Promise<Array<{ name: string; url: string; width: number; height: number }>> {
  if (imgflipCache && Date.now() - imgflipCache.at < 10 * 60 * 1000) return imgflipCache.memes;
  const data = await fetchJsonWithTimeout<{
    success?: boolean;
    data?: { memes?: Array<{ name?: string; url?: string; width?: number; height?: number }> };
  }>('https://api.imgflip.com/get_memes');
  const memes = (data.data?.memes ?? [])
    .filter((m): m is { name: string; url: string; width: number; height: number } => Boolean(m.name && m.url && isSafeDownloadUrl(m.url)))
    .map((m) => ({ name: m.name, url: m.url, width: m.width || 0, height: m.height || 0 }));
  imgflipCache = { at: Date.now(), memes };
  return memes;
}

export async function searchMedia(input: {
  query: string;
  kind?: MediaSearchKind;
  limit?: number;
  download?: boolean;
  downloadIndex?: number;
  removeBackground?: boolean;
  bgTolerance?: number;
}): Promise<{
  query: string;
  results: SearchMediaResultItem[];
  downloadedPath?: string;
  sourcesChecked: string[];
  notes: string[];
}> {
  const query = input.query.trim();
  if (!query) throw new Error('Search query cannot be empty.');
  const kind: MediaSearchKind = input.kind ?? 'any';
  const limit = Math.max(1, Math.min(20, input.limit ?? 8));
  const results: SearchMediaResultItem[] = [];
  const sourcesChecked: string[] = [];
  const notes: string[] = [];
  const qLower = query.toLowerCase();
  const qTerms = qLower.split(/\s+/).filter((t) => t.length >= 2);
  const wantVideo = kind === 'video';
  const wantImage = kind === 'any' || kind === 'image' || kind === 'photo';
  const wantGif = kind === 'gif' || kind === 'sticker' || kind === 'any';
  const wantMeme = kind === 'meme' || kind === 'any';

  // 1. Local personal asset folders first (reactions/ + broll/ — instant offline reuse!)
  const localDir = getStudioSubdir('reactions');
  const brollDir = getStudioSubdir('broll');
  sourcesChecked.push('local_assets');
  const scanDirs = wantVideo ? [brollDir, localDir] : [localDir, brollDir];
  for (const dir of scanDirs) {
    for (const f of fs.readdirSync(dir)) {
      const low = f.toLowerCase();
      const isVid = /\.(mp4|webm|mov|mkv)$/i.test(low);
      const isGif = /\.gif$/i.test(low);
      const isImg = /\.(png|jpe?g|webp)$/i.test(low);
      if (!isVid && !isGif && !isImg) continue;
      if (wantVideo && !isVid) continue;
      if (kind === 'gif' && !isGif) continue;
      if ((kind === 'image' || kind === 'photo') && !isImg) continue;
      if (low.includes(qLower) || qTerms.some((t) => low.includes(t))) {
        results.push({
          index: results.length,
          title: path.basename(f, path.extname(f)),
          source: 'local',
          mediaType: isVid ? 'video' : isGif ? 'gif' : 'image',
          license: 'local-user-file',
          localPath: path.join(dir, f),
          transparent: low.endsWith('.png'),
        });
        if (results.length >= limit) break;
      }
    }
    if (results.length >= limit) break;
  }

  const pushTwemoji = () => {
    sourcesChecked.push('twemoji_png');
    for (const em of EMOJI_REACTION_MAP) {
      const hit = em.keys.some((k) => qLower.includes(k) || qTerms.some((t) => k.includes(t)));
      if (!hit) continue;
      results.push({
        index: results.length,
        title: `${em.name} (Transparent Emoji)`,
        source: 'emoji_pack',
        mediaType: 'emoji',
        width: 72,
        height: 72,
        license: 'CC-BY-4.0 (Twemoji)',
        author: 'Twemoji',
        downloadUrl: `https://cdn.jsdelivr.net/gh/jdecked/twemoji@latest/assets/72x72/${em.code.toLowerCase()}.png`,
        transparent: true,
      });
      if (results.length >= limit) break;
    }
  };

  // Explicit emoji lookup gets priority when the user specifically asks for emojis
  if (kind === 'emoji') {
    pushTwemoji();
  }

  // 2. Pexels API (HD stock photos & MP4 B-roll videos when PEXELS_API_KEY is configured)
  const pexelsKey = (process.env.PEXELS_API_KEY || '').trim();
  if (pexelsKey && results.length < limit && (wantVideo || wantImage)) {
    sourcesChecked.push(wantVideo ? 'pexels_videos' : 'pexels_photos');
    try {
      if (wantVideo) {
        const data = await fetchJsonWithTimeout<{
          videos?: Array<{
            id: number;
            duration?: number;
            width?: number;
            height?: number;
            user?: { name?: string };
            video_files?: Array<{ link?: string; width?: number; height?: number; file_type?: string }>;
          }>;
        }>(
          `https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&per_page=${limit}`,
          { Authorization: pexelsKey }
        );
        for (const v of data.videos ?? []) {
          const mp4s = (v.video_files ?? []).filter((f) => f.link && f.file_type === 'video/mp4').sort((a, b) => Math.abs((a.width || 0) - 1080) - Math.abs((b.width || 0) - 1080));
          const best = mp4s[0];
          if (!best?.link || !isSafeDownloadUrl(best.link)) continue;
          results.push({
            index: results.length,
            title: `Pexels Video #${v.id}`,
            source: 'pexels',
            mediaType: 'video',
            width: best.width || v.width,
            height: best.height || v.height,
            durationSec: v.duration,
            license: 'Pexels License',
            author: v.user?.name,
            downloadUrl: best.link,
          });
          if (results.length >= limit) break;
        }
      } else {
        const data = await fetchJsonWithTimeout<{
          photos?: Array<{
            alt?: string;
            width?: number;
            height?: number;
            photographer?: string;
            src?: { large2x?: string; large?: string; original?: string };
          }>;
        }>(
          `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=${limit}`,
          { Authorization: pexelsKey }
        );
        for (const p of data.photos ?? []) {
          const u = p.src?.large2x || p.src?.large || p.src?.original;
          if (!u || !isSafeDownloadUrl(u)) continue;
          results.push({
            index: results.length,
            title: p.alt || 'Pexels Photo',
            source: 'pexels',
            mediaType: 'image',
            width: p.width,
            height: p.height,
            license: 'Pexels License',
            author: p.photographer,
            downloadUrl: u,
          });
          if (results.length >= limit) break;
        }
      }
    } catch (err) {
      notes.push(`Pexels lookup skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 3. Pixabay API (photos, illustrations, vectors & MP4 B-roll videos when PIXABAY_API_KEY is configured)
  const pixabayKey = (process.env.PIXABAY_API_KEY || '').trim();
  if (pixabayKey && results.length < limit && (wantVideo || wantImage)) {
    sourcesChecked.push(wantVideo ? 'pixabay_videos' : 'pixabay_images');
    try {
      if (wantVideo) {
        const data = await fetchJsonWithTimeout<{
          hits?: Array<{
            tags?: string;
            duration?: number;
            user?: string;
            videos?: { large?: { url?: string; width?: number; height?: number }; medium?: { url?: string; width?: number; height?: number } };
          }>;
        }>(`https://pixabay.com/api/videos/?key=${encodeURIComponent(pixabayKey)}&q=${encodeURIComponent(query)}&per_page=${Math.max(3, limit)}`);
        for (const h of data.hits ?? []) {
          const v = h.videos?.medium?.url ? h.videos.medium : h.videos?.large;
          if (!v?.url || !isSafeDownloadUrl(v.url)) continue;
          results.push({
            index: results.length,
            title: h.tags || 'Pixabay Video',
            source: 'pixabay',
            mediaType: 'video',
            width: v.width,
            height: v.height,
            durationSec: h.duration,
            license: 'Pixabay License',
            author: h.user,
            downloadUrl: v.url,
          });
          if (results.length >= limit) break;
        }
      } else {
        const imgType = kind === 'photo' ? 'photo' : 'all';
        const data = await fetchJsonWithTimeout<{
          hits?: Array<{
            tags?: string;
            user?: string;
            largeImageURL?: string;
            imageWidth?: number;
            imageHeight?: number;
          }>;
        }>(`https://pixabay.com/api/?key=${encodeURIComponent(pixabayKey)}&q=${encodeURIComponent(query)}&image_type=${imgType}&per_page=${Math.max(3, limit)}`);
        for (const h of data.hits ?? []) {
          if (!h.largeImageURL || !isSafeDownloadUrl(h.largeImageURL)) continue;
          results.push({
            index: results.length,
            title: h.tags || 'Pixabay Image',
            source: 'pixabay',
            mediaType: 'image',
            width: h.imageWidth,
            height: h.imageHeight,
            license: 'Pixabay License',
            author: h.user,
            downloadUrl: h.largeImageURL,
          });
          if (results.length >= limit) break;
        }
      }
    } catch (err) {
      notes.push(`Pixabay lookup skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 4. Giphy GIFs & transparent stickers (when GIPHY_API_KEY is configured)
  const giphyKey = (process.env.GIPHY_API_KEY || '').trim();
  if (giphyKey && results.length < limit && wantGif) {
    sourcesChecked.push(kind === 'sticker' ? 'giphy_stickers' : 'giphy_gifs');
    try {
      const endpoint = kind === 'sticker' ? 'stickers' : 'gifs';
      const url = `https://api.giphy.com/v1/${endpoint}/search?api_key=${encodeURIComponent(giphyKey)}&q=${encodeURIComponent(query)}&limit=${limit}&rating=pg-13`;
      const data = await fetchJsonWithTimeout<{
        data?: Array<{ title?: string; images?: { original?: { url?: string; width?: string; height?: string } } }>;
      }>(url);
      for (const item of data.data ?? []) {
        const u = item.images?.original?.url;
        if (!u || !isSafeDownloadUrl(u)) continue;
        results.push({
          index: results.length,
          title: item.title || (kind === 'sticker' ? 'Giphy Sticker' : 'Giphy GIF'),
          source: 'giphy',
          mediaType: kind === 'sticker' ? 'sticker' : 'gif',
          width: Number(item.images?.original?.width || 0) || undefined,
          height: Number(item.images?.original?.height || 0) || undefined,
          downloadUrl: u,
          transparent: kind === 'sticker',
        });
        if (results.length >= limit) break;
      }
    } catch (err) {
      notes.push(`Giphy search skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 5. Imgflip HD meme templates (100% FREE, zero API key!)
  if (results.length < limit && wantMeme) {
    try {
      const memes = await fetchImgflipMemes();
      const matched = memes.filter((m) => {
        const ml = m.name.toLowerCase();
        return ml.includes(qLower) || qTerms.some((t) => ml.includes(t));
      });
      const pool = kind === 'meme' ? (matched.length > 0 ? matched : memes) : matched;
      if (pool.length > 0 || kind === 'meme') sourcesChecked.push('imgflip_memes');
      for (const m of pool) {
        results.push({
          index: results.length,
          title: `${m.name} (Meme Template)`,
          source: 'imgflip',
          mediaType: 'meme',
          width: m.width,
          height: m.height,
          license: 'Imgflip Meme Template',
          downloadUrl: m.url,
        });
        if (results.length >= limit) break;
      }
    } catch (err) {
      if (kind === 'meme') notes.push(`Imgflip lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 6. Openverse Images API (100% FREE, zero API key, 800M+ CC/public-domain photos, graphics & GIFs!)
  if (results.length < limit && (wantImage || kind === 'gif' || kind === 'sticker')) {
    sourcesChecked.push('openverse_images');
    try {
      const ovQuery = kind === 'sticker' ? `${query} transparent png` : query;
      const extParam = kind === 'gif' ? '&extension=gif' : kind === 'sticker' ? '&extension=png' : '';
      const url = `https://api.openverse.org/v1/images/?q=${encodeURIComponent(ovQuery)}&page_size=${limit}${extParam}`;
      const data = await fetchJsonWithTimeout<{
        results?: Array<{
          title?: string;
          url?: string;
          width?: number;
          height?: number;
          license?: string;
          creator?: string;
        }>;
      }>(url);
      for (const item of data.results ?? []) {
        if (!item.url || !isSafeDownloadUrl(item.url)) continue;
        const isGifUrl = /\.gif(\?|$)/i.test(item.url);
        results.push({
          index: results.length,
          title: item.title || 'Image',
          source: 'openverse',
          mediaType: kind === 'gif' || isGifUrl ? 'gif' : kind === 'sticker' ? 'sticker' : 'image',
          width: item.width,
          height: item.height,
          license: item.license ? `CC-${item.license.toUpperCase()}` : undefined,
          author: item.creator,
          downloadUrl: item.url,
        });
        if (results.length >= limit) break;
      }
    } catch (err) {
      notes.push(`Openverse Images lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 7. Wikimedia Commons API (100% FREE, zero API key — photos, logos, historical media, animated GIFs; skips cleanly if busy)
  if (results.length < limit && (wantImage || kind === 'gif')) {
    sourcesChecked.push('wikimedia_commons');
    try {
      const wmQuery = kind === 'gif' ? `${query} filetype:gif` : query;
      const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=${limit}&gsrsearch=${encodeURIComponent(wmQuery)}&prop=imageinfo&iiprop=url|size|mime&format=json`;
      const data = await fetchJsonWithTimeout<{
        error?: { info?: string };
        query?: {
          pages?: Record<
            string,
            { title?: string; imageinfo?: Array<{ url?: string; width?: number; height?: number; mime?: string }> }
          >;
        };
      }>(url);
      if (!data.error && data.query?.pages) {
        for (const p of Object.values(data.query.pages)) {
          const info = p.imageinfo?.[0];
          if (!info?.url || !isSafeDownloadUrl(info.url)) continue;
          if (!/^image\/(jpeg|png|webp|gif)$/i.test(info.mime || '')) continue;
          if (kind === 'gif' && info.mime !== 'image/gif') continue;
          results.push({
            index: results.length,
            title: (p.title || 'Wikimedia Media').replace(/^File:/i, ''),
            source: 'wikimedia',
            mediaType: info.mime === 'image/gif' ? 'gif' : 'image',
            width: info.width,
            height: info.height,
            license: 'Wikimedia Commons',
            downloadUrl: info.url,
          });
          if (results.length >= limit) break;
        }
      }
    } catch {
      // Wikimedia search can throttle transiently; keep other sources fast and clean
    }
  }

  // 8. Twemoji reaction stickers LAST on kind='any' (never crowds out real photos, GIFs, or memes!)
  if (results.length < limit && (kind === 'any' || kind === 'sticker')) {
    pushTwemoji();
  }

  const tips: string[] = [];
  if (!giphyKey && (kind === 'gif' || kind === 'sticker' || kind === 'any')) tips.push('GIPHY_API_KEY (GIFs/stickers)');
  if (!pexelsKey && (wantVideo || wantImage)) tips.push('PEXELS_API_KEY (stock photos/MP4 B-roll)');
  if (!pixabayKey && (wantVideo || wantImage)) tips.push('PIXABAY_API_KEY (photos/vectors/MP4)');
  if (tips.length > 0) {
    notes.push(`Optional .env keys for even more results: ${tips.join(', ')}. Drop custom images/GIFs/videos in ${localDir} or ${brollDir}.`);
  }

  let downloadedPath: string | undefined;
  if (input.download && results.length > 0) {
    const idx = Math.max(0, Math.min(results.length - 1, input.downloadIndex ?? 0));
    const chosen = results[idx];
    if (chosen.localPath) {
      downloadedPath = chosen.localPath;
    } else if (chosen.downloadUrl) {
      const rawExt = path.extname(new URL(chosen.downloadUrl).pathname).toLowerCase();
      const allowedExts = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm', '.mov'];
      const fallbackExt = chosen.mediaType === 'video' ? '.mp4' : chosen.mediaType === 'gif' ? '.gif' : '.png';
      const ext = allowedExts.includes(rawExt) ? rawExt : fallbackExt;
      const isVid = ext === '.mp4' || ext === '.webm' || ext === '.mov';
      const destDir = isVid ? brollDir : localDir;
      const dest = path.join(destDir, safeFileName(`${query}-${chosen.title.slice(0, 24)}${ext}`, ext));
      await downloadBinary(chosen.downloadUrl, dest, isVid ? 80 * 1024 * 1024 : 40 * 1024 * 1024);
      downloadedPath = dest;
      chosen.localPath = dest;
      logEvent('success', 'vfx', 'media_downloaded', `Downloaded ${chosen.mediaType || 'media'} "${chosen.title}" -> ${path.basename(dest)}.`);
    }

    if (downloadedPath && input.removeBackground && !/\.(mp4|webm|mov|gif)$/i.test(downloadedPath)) {
      const cut = await removeSolidBackground(downloadedPath, undefined, input.bgTolerance ?? 42);
      downloadedPath = cut.outputPath;
      chosen.localPath = cut.outputPath;
      chosen.transparent = true;
    }
  }

  return { query, results, downloadedPath, sourcesChecked, notes };
}

export async function saveReactionAsset(input: {
  filePath: string;
  kind: 'reaction' | 'sfx';
  name: string;
  removeBackground?: boolean;
  bgTolerance?: number;
}): Promise<{ savedPath: string; kind: 'reaction' | 'sfx'; backgroundRemoved: boolean }> {
  const src = path.resolve(input.filePath);
  if (!fs.existsSync(src)) throw new Error(`File not found: ${src}`);

  if (input.kind === 'sfx') {
    const dir = getStudioSubdir('sfx_library');
    const dest = path.join(dir, safeFileName(input.name, '.wav'));
    const ffmpeg = await requireFfmpeg();
    const r = await runCommand(ffmpeg, ['-y', '-i', src, '-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2', dest], 60_000);
    if (r.code !== 0) throw new Error(`Failed saving SFX: ${r.stderr.slice(-400)}`);
    logEvent('success', 'audio', 'sfx_saved', `Saved custom SFX "${input.name}" to library.`);
    return { savedPath: dest, kind: 'sfx', backgroundRemoved: false };
  }

  const dir = getStudioSubdir('reactions');
  const ext = input.removeBackground ? '.png' : path.extname(src).toLowerCase() || '.png';
  const dest = path.join(dir, safeFileName(input.name, ext));
  if (input.removeBackground) {
    const cut = await removeSolidBackground(src, dest, input.bgTolerance ?? 42);
    logEvent('success', 'vfx', 'reaction_saved', `Saved cutout reaction sticker "${input.name}" to library.`);
    return { savedPath: cut.outputPath, kind: 'reaction', backgroundRemoved: true };
  }
  fs.copyFileSync(src, dest);
  logEvent('success', 'vfx', 'reaction_saved', `Saved reaction image "${input.name}" to library.`);
  return { savedPath: dest, kind: 'reaction', backgroundRemoved: false };
}
