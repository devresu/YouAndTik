import fs from 'node:fs';
import path from 'node:path';
import { ensureValidAccessToken } from './oauth.js';
import { getSettings, logEvent, resolveAccount } from './store.js';

export interface YouTubeUploadInput {
  accountId?: string;
  filePath: string;
  title: string;
  description?: string;
  tags?: string[];
  categoryId?: string;
  privacyStatus?: 'private' | 'unlisted' | 'public';
  madeForKids?: boolean;
  thumbnailPath?: string;
  publishAt?: string;
}

export interface YouTubeUploadResult {
  accountId: string;
  channelTitle: string;
  videoId: string;
  url: string;
  studioUrl: string;
  privacyStatus: string;
  thumbnailUploaded: boolean;
  bytesUploaded: number;
}

const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB (multiple of 256 KiB)

export async function uploadYouTubeVideo(input: YouTubeUploadInput): Promise<YouTubeUploadResult> {
  const account = resolveAccount('youtube', input.accountId);
  if (!account.aiPostingEnabled) {
    throw new Error(
      `AI posting is disabled for YouTube account "${account.displayName}". Enable "Allow AI Posting" in the Management tab.`
    );
  }

  const resolvedPath = path.resolve(input.filePath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Video file not found: ${resolvedPath}`);
  }
  const stat = fs.statSync(resolvedPath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`Video file is invalid or empty: ${resolvedPath}`);
  }

  const settings = getSettings();
  const privacyStatus = input.privacyStatus ?? settings.youtubeDefaultPrivacy;
  const accessToken = await ensureValidAccessToken(account.id);

  logEvent('info', 'youtube', 'upload_start', `Starting YouTube upload "${input.title}" (${(stat.size / (1024 * 1024)).toFixed(1)} MB) to ${account.displayName}.`, {
    accountId: account.id,
    filePath: resolvedPath,
    privacyStatus,
    sizeBytes: stat.size,
  });

  const metadata: Record<string, unknown> = {
    snippet: {
      title: input.title.slice(0, 100),
      description: (input.description ?? '').slice(0, 5000),
      tags: input.tags?.slice(0, 50),
      categoryId: input.categoryId ?? '22',
    },
    status: {
      privacyStatus,
      selfDeclaredMadeForKids: input.madeForKids ?? false,
      ...(input.publishAt ? { publishAt: input.publishAt } : {}),
    },
  };

  // Step 1: Initiate resumable upload session
  const initRes = await fetch(
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(stat.size),
        'X-Upload-Content-Type': guessVideoMimeType(resolvedPath),
      },
      body: JSON.stringify(metadata),
    }
  );

  if (!initRes.ok) {
    const errText = await initRes.text();
    const msg = `YouTube upload init failed (${initRes.status}): ${errText}`;
    logEvent('error', 'youtube', 'upload_init_failed', msg, { accountId: account.id });
    throw new Error(msg);
  }

  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) {
    throw new Error('YouTube API did not return a resumable upload Location header.');
  }

  // Step 2: Upload video in chunks
  const fd = fs.openSync(resolvedPath, 'r');
  let offset = 0;
  let videoId = '';
  let lastLoggedPct = -1;

  try {
    const contentType = guessVideoMimeType(resolvedPath);
    while (offset < stat.size) {
      const length = Math.min(CHUNK_SIZE, stat.size - offset);
      const buffer = Buffer.allocUnsafe(length);
      const bytesRead = fs.readSync(fd, buffer, 0, length, offset);
      const chunk = bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
      const endByte = offset + bytesRead - 1;

      const putRes = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(bytesRead),
          'Content-Range': `bytes ${offset}-${endByte}/${stat.size}`,
        },
        body: chunk,
      });

      if (putRes.status === 308) {
        offset += bytesRead;
        const pct = Math.floor((offset / stat.size) * 100);
        if (pct >= lastLoggedPct + 25) {
          lastLoggedPct = pct;
          logEvent('info', 'youtube', 'upload_progress', `Uploaded ${pct}% of "${input.title}".`, {
            accountId: account.id,
            bytesUploaded: offset,
            totalBytes: stat.size,
          });
        }
        continue;
      }

      if (putRes.ok) {
        const json = (await putRes.json()) as { id?: string; status?: { privacyStatus?: string } };
        if (!json.id) {
          throw new Error('YouTube upload completed but returned no video ID.');
        }
        videoId = json.id;
        offset = stat.size;
        break;
      }

      const errText = await putRes.text();
      throw new Error(`YouTube chunk upload failed (${putRes.status}): ${errText}`);
    }
  } finally {
    fs.closeSync(fd);
  }

  let thumbnailUploaded = false;
  if (input.thumbnailPath) {
    const thumbPath = path.resolve(input.thumbnailPath);
    if (!fs.existsSync(thumbPath)) {
      logEvent('warn', 'youtube', 'thumbnail_missing', `Thumbnail not found at ${thumbPath}; skipping thumbnail upload.`, {
        videoId,
      });
    } else {
      const thumbData = fs.readFileSync(thumbPath);
      const thumbRes = await fetch(
        `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': guessImageMimeType(thumbPath),
          },
          body: thumbData,
        }
      );
      if (thumbRes.ok) {
        thumbnailUploaded = true;
      } else {
        const tErr = await thumbRes.text();
        logEvent('warn', 'youtube', 'thumbnail_failed', `Thumbnail upload failed (${thumbRes.status}): ${tErr}`, {
          videoId,
        });
      }
    }
  }

  const result: YouTubeUploadResult = {
    accountId: account.id,
    channelTitle: account.displayName,
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    studioUrl: `https://studio.youtube.com/video/${videoId}/edit`,
    privacyStatus,
    thumbnailUploaded,
    bytesUploaded: stat.size,
  };

  logEvent('success', 'youtube', 'upload_complete', `Uploaded "${input.title}" to YouTube (${privacyStatus}): ${result.url}`, {
    accountId: account.id,
    videoId,
    url: result.url,
    privacyStatus,
    thumbnailUploaded,
  });

  return result;
}

function guessVideoMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.mov':
      return 'video/quicktime';
    case '.webm':
      return 'video/webm';
    case '.mkv':
      return 'video/x-matroska';
    case '.avi':
      return 'video/x-msvideo';
    default:
      return 'video/mp4';
  }
}

function guessImageMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}
