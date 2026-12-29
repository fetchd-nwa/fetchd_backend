import { ApiError } from './errors.js';
import sharp from './sharp.js';

/**
 * The photo check (O-HEIC; designs/o-heic.md §2). Both upload roads in `routes/media.ts` run every
 * photo through {@link cleanPhoto} before they store or record anything, so an image row exists
 * only if its original opens, and what the store keeps is the server's own copy: a JPEG or PNG,
 * upright, saying nothing about where it was taken.
 *
 * A photo is judged by decoding it, with the library and options the derivatives worker uses, so
 * "accepted here" means "the worker can make its copies". The declared type is unsigned, and a
 * header is not proof: `metadata()` reads a HEIC this server cannot decode, and half a JPEG.
 */

/** 64 megapixels, over any phone's photo: above it sharp refuses on the header, before a pixel. */
export const IMAGE_PIXEL_LIMIT = 8192 * 8192;

/** No format and no next step: the clients say what to do, each in its own words. */
export const PHOTO_UNREADABLE_MESSAGE = "This photo couldn't be opened, so it wasn't saved.";

/** How much of a file {@link imageSignature} reads. */
export const IMAGE_SIGNATURE_BYTES = 16;

type PhotoFormat = 'jpeg' | 'png' | 'webp' | 'heif';

/** The formats of the contract's `UPLOAD_IMAGE_CONTENT_TYPES`, by sharp's names. */
const PHOTO_FORMATS: ReadonlySet<string> = new Set<PhotoFormat>(['jpeg', 'png', 'webp', 'heif']);

/** The `ftyp` major brands a HEIF or AVIF file carries (ISO 23008-12 annex B; AVIF §2). */
const HEIF_BRANDS: ReadonlySet<string> = new Set([
  'heic',
  'heix',
  'heim',
  'heis',
  'hevc',
  'hevx',
  'hevm',
  'hevs',
  'mif1',
  'msf1',
  'avif',
  'avis',
]);

const PNG_SIGNATURE = '\x89PNG\r\n\x1a\n';

/** What a file's first {@link IMAGE_SIGNATURE_BYTES} bytes say it is, or null: not shaped like a photo. */
export function imageSignature(bytes: Uint8Array): PhotoFormat | null {
  const head = Buffer.from(bytes.subarray(0, IMAGE_SIGNATURE_BYTES)).toString('latin1');
  if (head.startsWith('\xff\xd8\xff')) return 'jpeg';
  if (head.startsWith(PNG_SIGNATURE)) return 'png';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  if (head.slice(4, 8) === 'ftyp' && HEIF_BRANDS.has(head.slice(8, 12))) return 'heif';
  return null;
}

/** A request's logger, as far as a refusal needs it. */
interface WarnLog {
  warn(obj: Record<string, unknown>, msg?: string): void;
}

export interface CleanPhoto {
  bytes: Uint8Array;
  contentType: 'image/jpeg' | 'image/png';
}

/**
 * Open the photo and re-encode it: upright, colors converted to sRGB, no EXIF, XMP or profile. A
 * PNG, or anything with transparency, becomes a PNG; the rest a JPEG (an animated WebP, its first
 * frame). Anything that does not open is 422 `media_unreadable`, with one warn line saying what
 * came and which step refused it, never its bytes.
 */
export async function cleanPhoto(
  bytes: Uint8Array,
  { log }: { log: WarnLog },
): Promise<CleanPhoto> {
  const open = () => sharp(bytes, { limitInputPixels: IMAGE_PIXEL_LIMIT });
  let stage: 'signature' | 'header' | 'format' | 'decode' = 'signature';
  let metadata: sharp.Metadata | null = null;
  try {
    // Not shaped like an upload type: no loader sees it.
    if (imageSignature(bytes) === null) throw new Error('no photo signature');
    stage = 'header';
    metadata = await open().metadata();
    stage = 'format';
    // Shaped like one, read as another (an SVG can carry a HEIC's signature). `./sharp.js` blocks
    // those loaders, so the header read refuses first; this holds if a loader is ever let back in.
    if (!PHOTO_FORMATS.has(metadata.format)) throw new Error(`format ${metadata.format}`);
    stage = 'decode';
    const upright = open().rotate();
    if (metadata.format === 'png' || metadata.hasAlpha) {
      return { bytes: await upright.png().toBuffer(), contentType: 'image/png' };
    }
    // Without `optimiseCoding: false` the encoder holds the whole picture in memory for ~10% fewer
    // bytes: 48 megapixels, 359 MB against 83 (§0 P6).
    const jpeg = await upright.jpeg({ quality: 90, optimiseCoding: false }).toBuffer();
    return { bytes: jpeg, contentType: 'image/jpeg' };
  } catch (err) {
    log.warn(
      {
        photoCheck: 'refused',
        stage,
        format: metadata?.format ?? null,
        compression: metadata?.compression ?? null,
        err: String(err).slice(0, 200),
      },
      'photo refused at upload',
    );
    throw photoUnreadable();
  }
}

/**
 * A video is stored as sent, so a photo declared as one would escape {@link cleanPhoto} and keep
 * its position: refuse it. `head` is the file's first {@link IMAGE_SIGNATURE_BYTES} bytes or more.
 */
export function refusePhotoSentAsVideo(head: Uint8Array, { log }: { log: WarnLog }): void {
  const format = imageSignature(head);
  if (format === null) return;
  log.warn({ photoCheck: 'refused', stage: 'sent-as-video', format }, 'photo refused at upload');
  throw photoUnreadable();
}

export function photoUnreadable(): ApiError {
  return new ApiError('media_unreadable', PHOTO_UNREADABLE_MESSAGE);
}
