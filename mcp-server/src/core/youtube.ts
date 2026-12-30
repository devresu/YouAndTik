import fs from 'node:fs';
import { ensureValidAccessToken } from './oauth.js';
import { getSettings, logEvent, resolveAccount } from './store.js';
import {
  fetchWithRetry,
  guessImageMimeType,
  guessVideoMimeType,
  preflightUploadMedia,
  prepareUploadThumbnail,
  sanitizeYouTubeTags,
} from './upload-preflight.js';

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
  thumbnailWarning?: string;
  warnings?: string[];
  bytesUploaded: number;
  method: 'oauth_api';
}

const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB (multiple of 256 KiB)

export async function uploadYouTubeVideo(input: YouTubeUploadInput): Promise<YouTubeUploadResult> {
  const account = resolveAccount('youtube', input.accountId);
  if (!account.aiPostingEnabled) {
    throw new Error(
      `AI posting is disabled for YouTube account "${account.displayName}". Enable "AI posting" in the Management tab.`
    );
  }

  const preflight = await preflightUploadMedia(input.filePath, 'youtube');
  const { resolvedPath, sizeBytes, warnings } = preflight;

  const settings = getSettings();
  let privacyStatus = input.privacyStatus ?? settings.youtubeDefaultPrivacy;
  // YouTube Data API v3 strictly requires privacyStatus="private" whenever publishAt is specified.
  if (input.publishAt && privacyStatus !== 'private') {
    warnings.push(`YouTube API requires privacyStatus="private" for scheduled uploads (publishAt); switched from "${privacyStatus}" to "private".`);
    privacyStatus = 'private';
  }

  const cleanTags = sanitizeYouTubeTags(input.tags);
  const accessToken = await ensureValidAccessToken(account.id);
  const contentType = guessVideoMimeType(resolvedPath);

  logEvent(
    'info',
    'youtube',
    'upload_start',
    `Starting YouTube API upload "${input.title}" (${(sizeBytes / (1024 * 1024)).toFixed(1)} MB) to ${account.displayName}.`,
    {
      accountId: account.id,
      filePath: resolvedPath,
      privacyStatus,
      sizeBytes,
    }
  );

  const metadata: Record<string, unknown> = {
    snippet: {
      title: input.title.trim().slice(0, 100),
      description: (input.description ?? '').slice(0, 5000),
      ...(cleanTags ? { tags: cleanTags } : {}),
      categoryId: input.categoryId ?? '22',
    },
    status: {
      privacyStatus,
      selfDeclaredMadeForKids: input.madeForKids ?? false,
      ...(input.publishAt ? { publishAt: input.publishAt } : {}),
    },
  };

  // Step 1: Initiate resumable upload session (with retry on 429/5xx)
  const initRes = await fetchWithRetry(
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(sizeBytes),
        'X-Upload-Content-Type': contentType,
      },
      body: JSON.stringify(metadata),
    },
    { maxAttempts: 3, timeoutMs: 45_000 }
  );

  if (!initRes.ok) {
    const errText = await initRes.text();
    let hint = '';
    if (initRes.status === 401) {
      hint = ' Your Google OAuth token expired — reconnect YouTube in Management.';
    } else if (initRes.status === 403 && /quotaExceeded/i.test(errText)) {
      hint = ' Your Google Cloud YouTube API daily quota is exhausted. Switch to browser-session sign-in in Management to upload without API quotas.';
    } else if (initRes.status === 400 && /uploadLimitExceeded/i.test(errText)) {
      hint = ' YouTube daily upload limit reached for this channel.';
    }
    const msg = `YouTube upload init failed (${initRes.status}): ${errText}${hint}`;
    logEvent('error', 'youtube', 'upload_init_failed', msg, { accountId: account.id });
    throw new Error(msg);
  }

  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) {
    throw new Error('YouTube API did not return a resumable upload Location header.');
  }

  // Step 2: Upload video in chunks (honors Google's 308 Range header + transient retries)
  const fd = fs.openSync(resolvedPath, 'r');
  let offset = 0;
  let videoId = '';
  let lastLoggedPct = -1;

  try {
    while (offset < sizeBytes) {
      const length = Math.min(CHUNK_SIZE, sizeBytes - offset);
      const buffer = Buffer.allocUnsafe(length);
      const bytesRead = fs.readSync(fd, buffer, 0, length, offset);
      const chunk = bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
      const endByte = offset + bytesRead - 1;

      const putRes = await fetchWithRetry(
        uploadUrl,
        {
          method: 'PUT',
          headers: {
            'Content-Type': contentType,
            'Content-Length': String(bytesRead),
            'Content-Range': `bytes ${offset}-${endByte}/${sizeBytes}`,
          },
          body: chunk,
        },
        { maxAttempts: 3, timeoutMs: 120_000 }
      );

      if (putRes.status === 308) {
        const rangeHdr = putRes.headers.get('range');
        const rangeMatch = rangeHdr?.match(/bytes=0-(\d+)/i);
        offset = rangeMatch ? Number(rangeMatch[1]) + 1 : offset + bytesRead;
        const pct = Math.floor((offset / sizeBytes) * 100);
        if (pct >= lastLoggedPct + 25) {
          lastLoggedPct = pct;
          logEvent('info', 'youtube', 'upload_progress', `Uploaded ${pct}% of "${input.title}".`, {
            accountId: account.id,
            bytesUploaded: offset,
            totalBytes: sizeBytes,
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
        offset = sizeBytes;
        break;
      }

      const errText = await putRes.text();
      throw new Error(`YouTube chunk upload failed (${putRes.status}): ${errText}`);
    }
  } finally {
    fs.closeSync(fd);
  }

  let thumbnailUploaded = false;
  let thumbnailWarning: string | undefined;
  if (input.thumbnailPath) {
    try {
      const prepared = await prepareUploadThumbnail(input.thumbnailPath);
      try {
        const thumbData = fs.readFileSync(prepared.path);
        const thumbRes = await fetchWithRetry(
          `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': guessImageMimeType(prepared.path),
            },
            body: thumbData,
          },
          { maxAttempts: 2, timeoutMs: 45_000 }
        );
        if (thumbRes.ok) {
          thumbnailUploaded = true;
        } else {
          const tErr = await thumbRes.text();
          thumbnailWarning =
            thumbRes.status === 403
              ? 'YouTube rejected custom thumbnail (channel may require phone verification for custom thumbnails).'
              : `Thumbnail upload failed (${thumbRes.status}): ${tErr.slice(0, 300)}`;
          logEvent('warn', 'youtube', 'thumbnail_failed', thumbnailWarning, { videoId });
        }
      } finally {
        prepared.cleanup();
      }
    } catch (err) {
      thumbnailWarning = err instanceof Error ? err.message : String(err);
      logEvent('warn', 'youtube', 'thumbnail_missing', thumbnailWarning, { videoId });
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
    thumbnailWarning,
    warnings: warnings.length > 0 ? warnings : undefined,
    bytesUploaded: sizeBytes,
    method: 'oauth_api',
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
