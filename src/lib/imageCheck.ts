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
 * How many pixels a photo may have, by how much of it must be held at once. Measured (O-HEIC part
 * 2, rounds 1 and 2): opening the worst file found of each kind, at its limit and sideways, since
 * turning a photo holds it whole, took a process on a Mac at most 600 MB over what it held idle.
 *
 *   - A plain JPEG is read in strips: the full {@link IMAGE_PIXEL_LIMIT}.
 *   - A progressive JPEG, or one in several scans, is held as its coefficients: 50 million, over a
 *     48-megapixel phone photo; 40 million with a fourth channel (CMYK).
 *   - A PNG, and a WebP, which is held as a whole picture: 25 million, over a 24-megapixel phone
 *     photo. A PNG's copy is made whole in memory too, even one then thrown away for its size.
 *   - A WebP with transparency is held whole and opened twice: 15 million. No phone known takes one.
 */
function pixelLimit({ format, isProgressive, channels, depth, hasAlpha }: sharp.Metadata): number {
  const heavy = channels === 4 || depth === 'ushort';
  if (format === 'jpeg') {
    if (!isProgressive) return IMAGE_PIXEL_LIMIT;
    return heavy ? 40_000_000 : 50_000_000;
  }
  if (format === 'webp' && hasAlpha) return 15_000_000;
  return 25_000_000;
}

/**
 * How many marker segments, and how many scans, a JPEG may have. sharp's decoder keeps a record of
 * each marker, and goes over the whole picture once a scan, before or whatever its pixels: 26 MB of
 * tiny markers took the server to 2.2 GB, and 0.5 MB of scans took 18 seconds (O-HEIC part 2, round
 * 3). Far over any real photo: a color profile is at most 255 segments, a depth photo's XMP about
 * 200, and a progressive JPEG about 10 scans.
 */
const MAX_JPEG_SEGMENTS = 1_000;
const MAX_JPEG_SCANS = 100;

/**
 * Count a JPEG's marker segments and scans, up to its end marker: a phone may put a second picture
 * after it. One pass, holding nothing. It steps as libjpeg does (`next_marker` in jdmarker.c), so
 * that no segment the decoder reads is missed: past stray and fill bytes, and past only the two
 * bytes of a length that says less. A picture's data is read the same way: its `FF00` and restart
 * markers are not segments. It ends where the file does, cut or not; whether that opens is sharp's
 * to say.
 */
function jpegStructure(bytes: Uint8Array): { segments: number; scans: number } {
  const end = bytes.byteLength;
  let segments = 0;
  let scans = 0;
  let at = 2; // past the start marker
  while (at < end) {
    if (bytes[at] !== 0xff) {
      at += 1;
      continue;
    }
    while (bytes[at] === 0xff) at += 1;
    const marker = bytes[at] ?? 0;
    at += 1;
    if (marker === 0xd9) break; // the end marker
    // `FF00`, the restarts and the start marker have no length; below C0 there is nothing to read.
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    segments += 1;
    if (marker === 0xda) scans += 1;
    at += Math.max(2, ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0));
  }
  return { segments, scans };
}

/**
 * How many chunks a WebP may have. sharp's decoder reads an animation's whole list of frames, once
 * more for each frame, though only the first is used: 5 MB of tiny frames held a photo's turn for
 * 26 seconds, and twice the frames take four times as long. A frame is two chunks or three, so this
 * is over 3,000 frames, minutes of film.
 */
const MAX_WEBP_CHUNKS = 10_000;

/**
 * Count a WebP's chunks, those inside its frames too. One pass, holding nothing. It steps as
 * libwebp's demuxer does (demux.c), so that no chunk it reads is missed: into a frame (`ANMF`) and
 * on from there, whatever length the frame gives; over the byte that pads an odd length; and to the
 * end the file gives itself, since what lies behind it is never read. A length past that end ends
 * the count.
 */
function webpChunks(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = Math.min(bytes.byteLength, 8 + view.getUint32(4, true));
  let chunks = 0;
  let at = 12; // past `RIFF`, its length and `WEBP`
  while (at + 8 <= end) {
    chunks += 1;
    const isFrame = view.getUint32(at) === 0x414e4d46; // `ANMF`: 16 bytes, then its own chunks
    const length = view.getUint32(at + 4, true);
    at += 8 + (isFrame ? 16 : length + (length % 2));
  }
  return chunks;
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
 * itself a HEIC. Reading a HEIF's header alone can take 560 MB, so {@link cleanPhoto} refuses one
 * by its signature.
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

/** The four letters after `ftyp`: what an ISO file, a HEIF or a video, says it is. */
function majorBrand(bytes: Uint8Array): string {
  return Buffer.from(bytes.subarray(8, 12)).toString('latin1');
}

const PNG_SIGNATURE = '\x89PNG\r\n\x1a\n';

/** What a file's first {@link IMAGE_SIGNATURE_BYTES} bytes say it is, or null: not shaped like a photo. */
export function imageSignature(bytes: Uint8Array): PhotoFormat | null {
  const head = Buffer.from(bytes.subarray(0, IMAGE_SIGNATURE_BYTES)).toString('latin1');
  if (head.startsWith('\xff\xd8\xff')) return 'jpeg';
  if (head.startsWith(PNG_SIGNATURE)) return 'png';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  if (head.slice(4, 8) === 'ftyp' && HEIF_BRANDS.has(majorBrand(bytes))) return 'heif';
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
  let stage: 'signature' | 'structure' | 'header' | 'format' | 'decode' = 'signature';
  let metadata: sharp.Metadata | null = null;
  try {
    // Not shaped like an upload type: no loader sees it.
    const signature = imageSignature(bytes);
    if (signature === null) throw new Error('no photo signature');
    if (signature === 'heif') throw new Error(`HEIF, brand ${majorBrand(bytes)}`);
    stage = 'structure';
    if (signature === 'jpeg') {
      const { segments, scans } = jpegStructure(bytes);
      if (segments > MAX_JPEG_SEGMENTS || scans > MAX_JPEG_SCANS) {
        throw new Error(`${segments} marker segments, ${scans} scans`);
      }
    }
    if (signature === 'webp') {
      const chunks = webpChunks(bytes);
      if (chunks > MAX_WEBP_CHUNKS) throw new Error(`${chunks} chunks`);
    }
    stage = 'header';
    metadata = await open().metadata();
    stage = 'format';
    // A second wall: no file is known to be shaped like one of the three and read as another.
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
