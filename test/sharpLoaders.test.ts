import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import sharp from 'sharp';
// The derivatives worker alone: what it imports is what a worker process may open. The upload
// roads are PC15b in `test/contracts/media-photo-check.test.ts`.
import '../src/workers/mediaDerivatives.js';

/**
 * O-HEIC (designs/o-heic.md §4.1, X2): what this process lets sharp open (`src/lib/sharp.ts`).
 * `sharp.block` takes any name in silence, so each kind is opened here; a sharp upgrade that
 * renames a loader goes red.
 */

const drawn = () =>
  sharp({ create: { width: 48, height: 36, channels: 3, background: { r: 200, g: 120, b: 40 } } });
const fixture = (name: string): Buffer =>
  readFileSync(new URL(`./fixtures/media/${name}`, import.meta.url));
/** What sharp reads a file as, or why it will not open it. */
const readAs = (bytes: Buffer): Promise<string> =>
  sharp(bytes)
    .metadata()
    .then(
      (m) => m.format,
      (err: Error) => err.message,
    );

test('L1 a JPEG, a PNG, a WebP and an AVIF open to the last pixel', async () => {
  const opened: Record<string, Buffer> = {
    jpeg: await drawn().jpeg().toBuffer(),
    png: await drawn().png().toBuffer(),
    webp: await drawn().webp().toBuffer(),
    heif: fixture('av1.avif'),
  };
  for (const [format, bytes] of Object.entries(opened)) {
    assert.equal(await readAs(bytes), format);
    assert.ok((await sharp(bytes).raw().toBuffer()).byteLength > 0, format);
  }
});

test('L2 an SVG, one shaped like a HEIC, a GIF and a TIFF are refused at the header', async () => {
  const refused: Record<string, Buffer> = {
    svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"/>'),
    'svg-ftyp': fixture('svg-ftyp.jpg'),
    gif: await drawn().gif().toBuffer(),
    tiff: await drawn().tiff().toBuffer(),
  };
  for (const [name, bytes] of Object.entries(refused)) {
    assert.equal(await readAs(bytes), 'Input buffer contains unsupported image format', name);
  }
});
