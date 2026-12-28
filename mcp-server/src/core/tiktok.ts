import fs from 'node:fs';
import path from 'node:path';
import { ensureValidAccessToken } from './oauth.js';
import { getSettings, logEvent, resolveAccount } from './store.js';

export type TikTokPrivacyLevel =
  | 'SELF_ONLY'
  | 'MUTUAL_FOLLOW_FRIENDS'
  | 'FOLLOWER_OF_CREATOR'
  | 'PUBLIC_TO_EVERYONE';

export interface TikTokUploadInput {
  accountId?: string;
  filePath: string;
  mode?: 'inbox_draft' | 'direct_post';
  title?: string;
  privacyLevel?: TikTokPrivacyLevel;
  disableComment?: boolean;
  disableDuet?: boolean;
  disableStitch?: boolean;
  videoCoverTimestampMs?: number;
  pollStatus?: boolean;
}

export interface TikTokUploadResult {
  accountId: string;
  accountName: string;
  mode: 'inbox_draft' | 'direct_post';
  publishId: string;
  status: string;
  failReason?: string;
  bytesUploaded: number;
}

// TikTok Content Posting API rules: chunk size 5MB..64MB (last chunk may be up to 128MB).
const MIN_CHUNK = 5 * 1024 * 1024;
const TARGET_CHUNK = 10 * 1024 * 1024;
const MAX_SINGLE_CHUNK = 64 * 1024 * 1024;

function computeChunkPlan(videoSize: number): { chunkSize: number; totalChunkCount: number } {
  if (videoSize <= MAX_SINGLE_CHUNK) {
    return { chunkSize: videoSize, totalChunkCount: 1 };
  }
  const chunkSize = Math.max(MIN_CHUNK, TARGET_CHUNK);
  const totalChunkCount = Math.floor(videoSize / chunkSize);
  return { chunkSize, totalChunkCount };
}

export async function queryTikTokCreatorInfo(accountId?: string): Promise<Record<string, unknown>> {
  const account = resolveAccount('tiktok', accountId);
  const accessToken = await ensureValidAccessToken(account.id);
  const res = await fetch('https://open.tiktokapis.com/v2/post/publish/creator_info/query/', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
  });
  const json = (await res.json()) as {
    data?: Record<string, unknown>;
    error?: { code?: string; message?: string };
  };
  if (!res.ok || (json.error?.code && json.error.code !== 'ok')) {
    throw new Error(
      `TikTok creator_info query failed (${res.status}): ${json.error?.message || json.error?.code || 'Unknown error'}`
    );
  }
  return json.data ?? {};
}

export async function uploadTikTokVideo(input: TikTokUploadInput): Promise<TikTokUploadResult> {
  const account = resolveAccount('tiktok', input.accountId);
  if (!account.aiPostingEnabled) {
    throw new Error(
      `AI posting is disabled for TikTok account "${account.displayName}". Enable "Allow AI Posting" in the Management tab.`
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
  const mode = input.mode ?? settings.tiktokDefaultMode;
  const privacyLevel = input.privacyLevel ?? settings.tiktokDefaultPrivacy;
  const accessToken = await ensureValidAccessToken(account.id);

  if (mode === 'direct_post' && !account.scopes.includes('video.publish')) {
    throw new Error(
      `TikTok account "${account.displayName}" does not have the "video.publish" scope. Either post with mode="inbox_draft" (requires video.upload) or reconnect with Direct Post enabled.`
    );
  }

  const { chunkSize, totalChunkCount } = computeChunkPlan(stat.size);
  const endpoint =
    mode === 'direct_post'
      ? 'https://open.tiktokapis.com/v2/post/publish/video/init/'
      : 'https://open.tiktokapis.com/v2/post/publish/inbox/video/init/';

  const payload =
    mode === 'direct_post'
      ? {
          post_info: {
            title: (input.title ?? '').slice(0, 2200),
            privacy_level: privacyLevel,
            disable_comment: input.disableComment ?? false,
            disable_duet: input.disableDuet ?? false,
            disable_stitch: input.disableStitch ?? false,
            video_cover_timestamp_ms: input.videoCoverTimestampMs ?? 1000,
          },
          source_info: {
            source: 'FILE_UPLOAD',
            video_size: stat.size,
            chunk_size: chunkSize,
            total_chunk_count: totalChunkCount,
          },
        }
      : {
          source_info: {
            source: 'FILE_UPLOAD',
            video_size: stat.size,
            chunk_size: chunkSize,
            total_chunk_count: totalChunkCount,
          },
        };

  logEvent(
    'info',
    'tiktok',
    'upload_start',
    `Starting TikTok ${mode === 'direct_post' ? 'direct post' : 'draft upload'} (${(stat.size / (1024 * 1024)).toFixed(1)} MB) to ${account.displayName}.`,
    { accountId: account.id, mode, filePath: resolvedPath, sizeBytes: stat.size }
  );

  const initRes = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify(payload),
  });
  const initJson = (await initRes.json()) as {
    data?: { publish_id?: string; upload_url?: string };
    error?: { code?: string; message?: string };
  };

  if (!initRes.ok || !initJson.data?.publish_id || !initJson.data?.upload_url) {
    const msg = `TikTok upload init failed (${initRes.status}): ${initJson.error?.message || initJson.error?.code || 'Unknown error'}`;
    logEvent('error', 'tiktok', 'upload_init_failed', msg, { accountId: account.id, mode });
    throw new Error(msg);
  }

  const { publish_id: publishId, upload_url: uploadUrl } = initJson.data;

  // Upload binary chunks to TikTok's signed upload_url
  const fd = fs.openSync(resolvedPath, 'r');
  try {
    let offset = 0;
    for (let i = 0; i < totalChunkCount; i++) {
      const isLast = i === totalChunkCount - 1;
      const currentLength = isLast ? stat.size - offset : chunkSize;
      const buffer = Buffer.allocUnsafe(currentLength);
      const bytesRead = fs.readSync(fd, buffer, 0, currentLength, offset);
      const chunk = bytesRead === currentLength ? buffer : buffer.subarray(0, bytesRead);
      const endByte = offset + bytesRead - 1;

      const putRes = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(bytesRead),
          'Content-Range': `bytes ${offset}-${endByte}/${stat.size}`,
        },
        body: chunk,
      });

      if (!putRes.ok && putRes.status !== 201 && putRes.status !== 206) {
        const errText = await putRes.text();
        throw new Error(`TikTok chunk ${i + 1}/${totalChunkCount} failed (${putRes.status}): ${errText}`);
      }
      offset += bytesRead;
    }
  } finally {
    fs.closeSync(fd);
  }

  let status = 'PROCESSING_UPLOAD';
  let failReason: string | undefined;

  if (input.pollStatus !== false) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await new Promise((r) => setTimeout(r, 3000));
      try {
        const st = await fetchTikTokPublishStatus(account.id, publishId);
        status = st.status;
        failReason = st.failReason;
        if (status === 'PUBLISH_COMPLETE' || status === 'FAILED' || status === 'SEND_TO_USER_INBOX') {
          break;
        }
      } catch {
        break;
      }
    }
  }

  if (status === 'FAILED') {
    const msg = `TikTok publish failed: ${failReason || 'Unknown reason'}`;
    logEvent('error', 'tiktok', 'upload_failed', msg, { accountId: account.id, publishId });
    throw new Error(msg);
  }

  logEvent(
    'success',
    'tiktok',
    'upload_complete',
    `Uploaded video to TikTok (${mode === 'direct_post' ? 'direct post' : 'inbox draft'}) — status: ${status}, publish_id: ${publishId}`,
    { accountId: account.id, publishId, mode, status }
  );

  return {
    accountId: account.id,
    accountName: account.displayName,
    mode,
    publishId,
    status,
    failReason,
    bytesUploaded: stat.size,
  };
}

export async function fetchTikTokPublishStatus(
  accountId: string | undefined,
  publishId: string
): Promise<{ status: string; failReason?: string; uploadedBytes?: number; publicPostIds?: string[] }> {
  const account = resolveAccount('tiktok', accountId);
  const accessToken = await ensureValidAccessToken(account.id);
  const res = await fetch('https://open.tiktokapis.com/v2/post/publish/status/fetch/', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify({ publish_id: publishId }),
  });
  const json = (await res.json()) as {
    data?: {
      status?: string;
      fail_reason?: string;
      uploaded_bytes?: number;
      publicaly_available_post_id?: string[];
    };
    error?: { code?: string; message?: string };
  };
  if (!res.ok || (json.error?.code && json.error.code !== 'ok')) {
    throw new Error(
      `TikTok status fetch failed (${res.status}): ${json.error?.message || json.error?.code || 'Unknown error'}`
    );
  }
  return {
    status: json.data?.status ?? 'UNKNOWN',
    failReason: json.data?.fail_reason || undefined,
    uploadedBytes: json.data?.uploaded_bytes,
    publicPostIds: json.data?.publicaly_available_post_id,
  };
}
