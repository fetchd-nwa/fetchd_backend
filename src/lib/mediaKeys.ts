import { randomUUID } from 'node:crypto';
import type { MediaPurpose } from '../contracts/wire.js';
import { ApiError } from './errors.js';

/**
 * Shared media key-generation + content-type validation (Day-17 + Day-19c).
 * Two call sites: `POST /uploads/sign` (presign-direct, the mobile path) and
 * `POST /media/upload` (server-side proxy, the portal path). Extracted at the
 * rule-of-two so both produce identical R2 keys + enforce the same MIME rules.
 *
 * The R2 object key is always SERVER-generated (`{purpose}/{scope}/{uuid}.{ext}`)
 * so a client can't choose or collide a key, and a leaked credential can't
 * write outside its own scope namespace.
 */

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB — generous for high-res phone photos

// Promoted to the contract at 1.13.0 — re-exported so no consumer moves
// (designs/wire-contract-completion.md §6; digest reports/S). Member-for-member
// identical to the union it replaces.
export type { MediaPurpose };

// The content types a photo or a video may carry. Exported (9.3.0-pre.1) only so
// `test/uploadLimitsMirror.test.ts` can hold them equal to the contract's
// `UPLOAD_IMAGE_CONTENT_TYPES` / `UPLOAD_VIDEO_CONTENT_TYPES`, which the clients import
// (build DECISIONS 863 (ii)); read-only, so no importer can widen what a route accepts.
export const IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);
export const VIDEO_TYPES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
]);

/**
 * Enforce the per-purpose content-type rule. Image purposes accept image/*;
 * `report-video` accepts video MIMEs; `message-attachment` accepts EITHER
 * (owners send both photos and videos in chat). Day-17 ships sharp-only — a
 * video's derivatives job parks until ffmpeg lands, but the source is still
 * stored + readable. Throws 400 on a mismatch.
 */
export function assertContentTypeMatchesPurpose(purpose: MediaPurpose, contentType: string): void {
  const isImage = IMAGE_TYPES.has(contentType);
  const isVideo = VIDEO_TYPES.has(contentType);

  // A class week's file (item 110 Slice 2) is a photo or a video, as a chat attachment is.
  if (purpose === 'message-attachment' || purpose === 'class-week') {
    if (!isImage && !isVideo) {
      throw new ApiError(
        'bad_request',
        `purpose '${purpose}' requires an image or video content_type, got '${contentType}'`,
      );
    }
    return;
  }

  const wantsVideo = purpose === 'report-video';
  if (wantsVideo && !isVideo) {
    throw new ApiError(
      'bad_request',
      `purpose '${purpose}' requires a video content_type (mp4/quicktime/webm), got '${contentType}'`,
    );
  }
  if (!wantsVideo && !isImage) {
    throw new ApiError(
      'bad_request',
      `purpose '${purpose}' requires an image content_type (jpeg/png/webp/heic/heif), got '${contentType}'`,
    );
  }
}

/**
 * The purposes staff upload only through `POST /media/upload` (wire 9.3.0-pre.11,
 * item 110 Slice 2: `'class-week'`; wire 9.3.0-pre.16, O-ANNOUNCE-FIXES S3: `'announcement-image'`,
 * DECISIONS 1523 (4)). The owner roads, `POST /uploads/sign` and `POST /media`, refuse each of
 * them for any caller, before any signing or storing, with one sentence.
 */
export const PROXY_ONLY_PURPOSES: ReadonlySet<MediaPurpose> = new Set<MediaPurpose>([
  'class-week',
  'announcement-image',
]);

/** 403 `forbidden` when `purpose` is uploaded only through the staff proxy (R3.1's sentence). */
export function assertNotProxyOnly(purpose: MediaPurpose): void {
  if (PROXY_ONLY_PURPOSES.has(purpose)) {
    throw new ApiError(
      'forbidden',
      `purpose '${purpose}' is uploaded by staff through POST /media/upload`,
    );
  }
}

/** Map a content type to its media kind. Videos are `video/*`; everything else image. */
export function mediaKindForContentType(contentType: string): 'image' | 'video' {
  return contentType.startsWith('video/') ? 'video' : 'image';
}

/** Server-generated R2 object key: `{purpose}/{principal-scope}/{uuid}.{ext}`. */
export function mediaObjectKey(
  purpose: MediaPurpose,
  principalScope: string,
  contentType: string,
): string {
  return `${purpose}/${principalScope}/${randomUUID()}${extensionForContentType(contentType)}`;
}

function extensionForContentType(contentType: string): string {
  switch (contentType) {
    case 'image/jpeg':
      return '.jpg';
    case 'image/png':
      return '.png';
    case 'image/webp':
      return '.webp';
    case 'image/heic':
      return '.heic';
    case 'image/heif':
      return '.heif';
    case 'video/mp4':
      return '.mp4';
    case 'video/quicktime':
      return '.mov';
    case 'video/webm':
      return '.webm';
    default:
      return '';
  }
}
