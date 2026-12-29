import { ApiError } from './errors.js';
import { MAX_UPLOAD_BYTES } from './mediaKeys.js';
import sharp from './sharp.js';

/**
 * The photo check (O-HEIC; designs/o-heic.md §2). Both upload roads in `routes/media.ts` run every
 * photo through {@link cleanPhoto} before they store or record anything, so an image row exists
 * only if its original opens, and what the store keeps is the server's own copy: a JPEG or PNG,
 * upright, saying nothing about where it was taken.
 *
 * A photo is judged by decoding it. The declared type is unsigned, and a header is not proof:
 * `metadata()` reads a HEIC this server cannot decode, and half a JPEG. The derivatives worker then
 * reads the clean copy, never the sent file, so "accepted here" means "the worker can make its
 * copies".
 */

/** 64 megapixels, over any phone's photo: above it sharp refuses on the header, before a pixel. */
export const IMAGE_PIXEL_LIMIT = 8192 * 8192;

/**
 * How many pixels a photo may have, by how much of it must be held at once: the rule is 600 MB for
 * any one photo, and two are open at a time (`./photoTurns.js`). Each figure was measured on the
 * worst file found of its kind (O-HEIC part 2, round 1), sideways, since turning a photo holds it
 * whole.
 *
 *   - A plain JPEG or PNG is read in strips: the full {@link IMAGE_PIXEL_LIMIT}.
 *   - A progressive JPEG, or one in several scans, is held as its coefficients: 50 million, over a
 *     48-megapixel phone photo.
 *   - Four channels (transparency, or a CMYK JPEG that is progressive) or 16 bits take more of
 *     either: 40 million.
 *   - An interlaced PNG and a WebP are held as whole pictures: 25 million, over a 24-megapixel
 *     phone photo.
 *   - A WebP with transparency is held whole and opened twice: 15 million. No phone known takes one.
 */
function pixelLimit({ format, isProgressive, channels, depth, hasAlpha }: sharp.Metadata): number {
  const heavy = channels === 4 || depth === 'ushort';
  if (format === 'jpeg') {
    if (!isProgressive) return IMAGE_PIXEL_LIMIT;
    return heavy ? 40_000_000 : 50_000_000;
  }
  if (format === 'png' && !isProgressive) return heavy ? 40_000_000 : IMAGE_PIXEL_LIMIT;
  if (format === 'webp' && hasAlpha) return 15_000_000;
  return 25_000_000;
}

/** No format and no next step: the clients say what to do, each in its own words. */
export const PHOTO_UNREADABLE_MESSAGE = "This photo couldn't be opened, so it wasn't saved.";
const VIDEO_UNREADABLE_MESSAGE = "This video couldn't be opened, so it wasn't saved.";

/** How much of a file {@link imageSignature} reads. */
export const IMAGE_SIGNATURE_BYTES = 16;

type PhotoFormat = 'jpeg' | 'png' | 'webp' | 'heif';

/**
 * The formats this server decodes, by sharp's names. No HEIF: it cannot open an iPhone's HEIC, and
 * an AVIF, which it could, took 1.47 GB from 1,066 bytes, can give a false size, and can call
 * itself a HEIC. So the format decides, never `compression`, which goes by the file's own word.
 */
const DECODED_FORMATS: ReadonlySet<string> = new Set<PhotoFormat>(['jpeg', 'png', 'webp']);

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
 * frame). A PNG that would be over `maxPngBytes` becomes a JPEG on white instead: 4 MB of WebP can
 * be 43 MB of PNG, which every screen that shows it would download. Any HEIF, and anything that does
 * not open, is 422 `media_unreadable`, with one warn line saying what came and which step refused
 * it, never its bytes.
 *
 * Call it in a turn (`./photoTurns.js`): it can hold hundreds of megabytes.
 */
export async function cleanPhoto(
  bytes: Uint8Array,
  { log, maxPngBytes = MAX_UPLOAD_BYTES }: { log: WarnLog; maxPngBytes?: number },
): Promise<CleanPhoto> {
  // `failOn: 'error'`: a photo that decodes whole is taken though the decoder warns, as every viewer
  // takes it. A cut one still fails.
  const open = () => sharp(bytes, { limitInputPixels: IMAGE_PIXEL_LIMIT, failOn: 'error' });
  let stage: 'signature' | 'header' | 'format' | 'decode' = 'signature';
  let metadata: sharp.Metadata | null = null;
  try {
    // Not shaped like an upload type: no loader sees it.
    if (imageSignature(bytes) === null) throw new Error('no photo signature');
    stage = 'header';
    metadata = await open().metadata();
    stage = 'format';
    // Every HEIF stops here. So would a file shaped like an upload type and read as another (an SVG
    // can carry a HEIC's signature) if `./sharp.js` ever let its loader back in; today the header
    // read refuses it first.
    if (!DECODED_FORMATS.has(metadata.format)) throw new Error(`format ${metadata.format}`);
    const { width, height } = metadata;
    if (width * height > pixelLimit(metadata)) throw new Error(`${width}x${height} is too large`);
    stage = 'decode';
    if (metadata.format === 'png' || metadata.hasAlpha) {
      const png = await open().rotate().png().toBuffer();
      if (png.byteLength <= maxPngBytes) return { bytes: png, contentType: 'image/png' };
    }
    // Without `optimiseCoding: false` the encoder holds the whole picture in memory for ~10% fewer
    // bytes: 48 megapixels, 359 MB against 83 (§0 P6).
    const jpeg = await open()
      .rotate()
      .flatten({ background: '#ffffff' }) // nothing to do for a photo with no transparency
      .jpeg({ quality: 90, optimiseCoding: false })
      .toBuffer();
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
    throw unreadable(PHOTO_UNREADABLE_MESSAGE);
  }
}

/** An upload that landed empty, as a failed read on a phone leaves it: refused in its own kind's words. */
export function refuseEmptyUpload(kind: 'image' | 'video', { log }: { log: WarnLog }): never {
  log.warn({ photoCheck: 'refused', stage: 'empty', kind }, 'empty upload refused');
  throw unreadable(kind === 'video' ? VIDEO_UNREADABLE_MESSAGE : PHOTO_UNREADABLE_MESSAGE);
}

/**
 * A video is stored as sent, so a photo declared as one would escape {@link cleanPhoto} and keep
 * its position: refuse it. `head` is the file's first {@link IMAGE_SIGNATURE_BYTES} bytes or more.
 */
export function refusePhotoSentAsVideo(head: Uint8Array, { log }: { log: WarnLog }): void {
  const format = imageSignature(head);
  if (format === null) return;
  log.warn({ photoCheck: 'refused', stage: 'sent-as-video', format }, 'photo refused at upload');
  throw unreadable(PHOTO_UNREADABLE_MESSAGE);
}

function unreadable(message: string): ApiError {
  return new ApiError('media_unreadable', message);
}
