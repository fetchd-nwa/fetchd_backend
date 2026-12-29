import { randomUUID } from 'node:crypto';
import type { Principal } from '../auth/principal.js';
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
 * write outside its own scope namespace. `POST /media` takes the key back from
 * the client, so it asks {@link assertOwnUploadKey} before it reads anything.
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
 * 422 `media_too_large`, with one sentence wherever it is refused: by the claim at
 * `POST /uploads/sign`, or by what landed at `POST /media`.
 */
export function uploadTooLarge(): ApiError {
  const megabytes = MAX_UPLOAD_BYTES / (1024 * 1024);
  return new ApiError('media_too_large', `This file is over ${megabytes} MB, so it wasn't saved.`);
}

/**
 * `Image/JPEG; charset=binary` is `image/jpeg`: a type's case and parameters carry nothing here. A
 * parameter can hold a file name, so a type is logged, and recorded, bare.
 */
export function bareContentType(contentType: string): string {
  return (contentType.split(';')[0] ?? '').trim().toLowerCase();
}

/**
 * Enforce the per-purpose content-type rule. Image purposes accept image/*;
 * `report-video` accepts video MIMEs; `message-attachment` accepts EITHER
 * (owners send both photos and videos in chat). Day-17 ships sharp-only — a
 * video's derivatives job parks until ffmpeg lands, but the source is still
 * stored + readable. Throws 400 on a mismatch.
 */
export function assertContentTypeMatchesPurpose(purpose: MediaPurpose, contentType: string): void {
  const isImage = IMAGE_TYPES.has(bareContentType(contentType));
  const isVideo = VIDEO_TYPES.has(bareContentType(contentType));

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
  return bareContentType(contentType).startsWith('video/') ? 'video' : 'image';
}

/** The part of an upload key that names who signed it: only that principal may register it. */
export function uploadScope(principal: Principal): string {
  return principal.kind === 'owner' ? `owner-${principal.ownerId}` : `staff-${principal.staffId}`;
}

/** Server-generated R2 object key: `{purpose}/{principal-scope}/{uuid}.{ext}`. */
export function mediaObjectKey(
  purpose: MediaPurpose,
  principalScope: string,
  contentType: string,
): string {
  return `${purpose}/${principalScope}/${randomUUID()}${extensionForContentType(contentType)}`;
}

/**
 * 400 unless `key` is one `POST /uploads/sign` could have given this caller for this purpose:
 * `{purpose}/{scope}/` and one plain name. The register road reads that object and writes the
 * photo's clean copy beside it, so a key of another family's, or of another purpose, stops here.
 */
export function assertOwnUploadKey(key: string, purpose: MediaPurpose, scope: string): void {
  const folder = `${purpose}/${scope}/`;
  const name = key.startsWith(folder) ? key.slice(folder.length) : '';
  if (!/^[\w-]+(\.[\w-]+)*$/.test(name)) {
    throw new ApiError('bad_request', `key is not an upload of yours for purpose '${purpose}'`);
  }
}

/**
 * Where the clean copy of the photo sent at `key` lives: `…/<uuid>.clean.jpg`, beside it. The same
 * key each time, so a replayed register rewrites the same object.
 */
export function cleanKey(key: string, contentType: string): string {
  return `${key.replace(/\.[\w-]+$/, '')}.clean${extensionForContentType(contentType)}`;
}

function extensionForContentType(contentType: string): string {
  switch (bareContentType(contentType)) {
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
