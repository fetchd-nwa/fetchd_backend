import sharp from 'sharp';

/**
 * A small real photo for a test that registers an image and does not care which (O-HEIC): since
 * the server opens every photo before it answers 201, made-up bytes are a 422. A 48×36 JPEG, the
 * same bytes each call. What the store then holds is the server's clean copy of it, never these
 * bytes: a test that checks the stored size reads it off the stub.
 */
export async function tinyJpeg(): Promise<Buffer> {
  return sharp({
    create: { width: 48, height: 36, channels: 3, background: { r: 200, g: 120, b: 40 } },
  })
    .jpeg()
    .toBuffer();
}
