import fs from 'node:fs';
import { ensureValidAccessToken } from './oauth.js';
import { getSettings, logEvent, resolveAccount } from './store.js';
import { fetchWithRetry, guessVideoMimeType, preflightUploadMedia } from './upload-preflight.js';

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
  publicPostIds?: string[];
  warnings?: string[];
  bytesUploaded: number;
  method: 'oauth_api';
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

function explainTikTokApiError(code?: string, message?: string): string {
  const c = (code || '').toLowerCase();
  if (c.includes('unaudited_client_can_only_post_to_private_users')) {
    return 'TikTok requires unaudited API apps to post with privacyLevel="SELF_ONLY" (or mode="inbox_draft"). Use privacyLevel="SELF_ONLY", mode="inbox_draft", or connect TikTok with direct browser sign-in in Management.';
  }
  if (c.includes('spam_risk') || c.includes('rate_limit')) {
    return 'TikTok temporarily rate-limited posting on this account. Wait a few minutes before retrying.';
  }
  if (c.includes('scope_not_authorized')) {
    return 'TikTok OAuth token is missing required video.upload / video.publish scope. Reconnect the account in Management.';
  }
  if (c.includes('access_token_invalid')) {
    return 'TikTok access token expired or was revoked. Reconnect TikTok in Management.';
  }
  return message || code || 'Unknown error';
}

export async function queryTikTokCreatorInfo(accountId?: string): Promise<Record<string, unknown>> {
  const account = resolveAccount('tiktok', accountId);
  const accessToken = await ensureValidAccessToken(account.id);
  const res = await fetchWithRetry(
    'https://open.tiktokapis.com/v2/post/publish/creator_info/query/',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
    },
    { maxAttempts: 2, timeoutMs: 30_000 }
  );
  const json = (await res.json()) as {
    data?: Record<string, unknown>;
    error?: { code?: string; message?: string };
  };
  if (!res.ok || (json.error?.code && json.error.code !== 'ok')) {
    throw new Error(
      `TikTok creator_info query failed (${res.status}): ${explainTikTokApiError(json.error?.code, json.error?.message)}`
    );
  }
  return json.data ?? {};
}

export async function uploadTikTokVideo(input: TikTokUploadInput): Promise<TikTokUploadResult> {
  const account = resolveAccount('tiktok', input.accountId);
  if (!account.aiPostingEnabled) {
    throw new Error(
      `AI posting is disabled for TikTok account "${account.displayName}". Enable "AI posting" in the Management tab.`
    );
  }

  const preflight = await preflightUploadMedia(input.filePath, 'tiktok');
  const { resolvedPath, sizeBytes, warnings } = preflight;

  const settings = getSettings();
  const mode = input.mode ?? settings.tiktokDefaultMode;
  const privacyLevel = input.privacyLevel ?? settings.tiktokDefaultPrivacy;
  const accessToken = await ensureValidAccessToken(account.id);
  const mimeType = guessVideoMimeType(resolvedPath);

  if (mode === 'direct_post' && !account.scopes.includes('video.publish')) {
    throw new Error(
      `TikTok account "${account.displayName}" does not have the "video.publish" scope. Either post with mode="inbox_draft" (requires video.upload) or reconnect with Direct Post enabled.`
    );
  }

  const { chunkSize, totalChunkCount } = computeChunkPlan(sizeBytes);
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
            video_size: sizeBytes,
            chunk_size: chunkSize,
            total_chunk_count: totalChunkCount,
          },
        }
      : {
          source_info: {
            source: 'FILE_UPLOAD',
            video_size: sizeBytes,
            chunk_size: chunkSize,
            total_chunk_count: totalChunkCount,
          },
        };

  logEvent(
    'info',
    'tiktok',
    'upload_start',
    `Starting TikTok API ${mode === 'direct_post' ? 'direct post' : 'draft upload'} (${(sizeBytes / (1024 * 1024)).toFixed(1)} MB) to ${account.displayName}.`,
    { accountId: account.id, mode, filePath: resolvedPath, sizeBytes }
  );

  const initRes = await fetchWithRetry(
    endpoint,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify(payload),
    },
    { maxAttempts: 3, timeoutMs: 45_000 }
  );
  const initJson = (await initRes.json()) as {
    data?: { publish_id?: string; upload_url?: string };
    error?: { code?: string; message?: string };
  };

  if (!initRes.ok || (initJson.error?.code && initJson.error.code !== 'ok') || !initJson.data?.publish_id || !initJson.data?.upload_url) {
    const msg = `TikTok upload init failed (${initRes.status}): ${explainTikTokApiError(initJson.error?.code, initJson.error?.message)}`;
    logEvent('error', 'tiktok', 'upload_init_failed', msg, { accountId: account.id, mode });
    throw new Error(msg);
  }

  const { publish_id: publishId, upload_url: uploadUrl } = initJson.data;

  // Upload binary chunks to TikTok's signed upload_url with retries
  const fd = fs.openSync(resolvedPath, 'r');
  try {
    let offset = 0;
    for (let i = 0; i < totalChunkCount; i++) {
      const isLast = i === totalChunkCount - 1;
      const currentLength = isLast ? sizeBytes - offset : chunkSize;
      const buffer = Buffer.allocUnsafe(currentLength);
      const bytesRead = fs.readSync(fd, buffer, 0, currentLength, offset);
      const chunk = bytesRead === currentLength ? buffer : buffer.subarray(0, bytesRead);
      const endByte = offset + bytesRead - 1;

      const putRes = await fetchWithRetry(
        uploadUrl,
        {
          method: 'PUT',
          headers: {
            'Content-Type': mimeType,
            'Content-Length': String(bytesRead),
            'Content-Range': `bytes ${offset}-${endByte}/${sizeBytes}`,
          },
          body: chunk,
        },
        { maxAttempts: 3, timeoutMs: 120_000 }
      );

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
  let publicPostIds: string[] | undefined;

  if (input.pollStatus !== false) {
    for (let attempt = 0; attempt < 6; attempt++) {
      await new Promise((r) => setTimeout(r, attempt < 2 ? 3000 : 4500));
      try {
        const st = await fetchTikTokPublishStatus(account.id, publishId);
        status = st.status;
        failReason = st.failReason;
        publicPostIds = st.publicPostIds;
        if (status === 'PUBLISH_COMPLETE' || status === 'FAILED' || status === 'SEND_TO_USER_INBOX') {
          break;
        }
      } catch {
        break;
      }
    }
  }

  if (status === 'FAILED') {
    const msg = `TikTok publish failed: ${explainTikTokApiError(failReason, failReason)}`;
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
    publicPostIds,
    warnings: warnings.length > 0 ? warnings : undefined,
    bytesUploaded: sizeBytes,
    method: 'oauth_api',
  };
}

export async function fetchTikTokPublishStatus(
  accountId: string | undefined,
  publishId: string
): Promise<{ status: string; failReason?: string; uploadedBytes?: number; publicPostIds?: string[] }> {
  const account = resolveAccount('tiktok', accountId);
  const accessToken = await ensureValidAccessToken(account.id);
  const res = await fetchWithRetry(
    'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({ publish_id: publishId }),
    },
    { maxAttempts: 2, timeoutMs: 30_000 }
  );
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
      `TikTok status fetch failed (${res.status}): ${explainTikTokApiError(json.error?.code, json.error?.message)}`
    );
  }
  return {
    status: json.data?.status ?? 'UNKNOWN',
    failReason: json.data?.fail_reason || undefined,
    uploadedBytes: json.data?.uploaded_bytes,
    publicPostIds: json.data?.publicaly_available_post_id,
  };
}
