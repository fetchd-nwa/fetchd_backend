Photo fixtures for `test/contracts/media-photo-check.test.ts` (O-HEIC). No camera, person or Apple asset is in them.

- `hevc.heic`, `av1.avif`: one 320×240 picture sharp drew from numbers (a gradient and a block), saved as a JPEG, then
  `sips -s format heic src.jpg --out hevc.heic` and `sips -s format avif src.jpg --out av1.avif` (macOS 27). The first is
  HEVC-coded, as an iPhone photo is, and our server's sharp cannot decode it; the second is AV1-coded, and it could, but
  the photo check refuses every HEIF on its header.
- `svg-ftyp.jpg` (127 bytes): `<!--ftypheic--><svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect
  width="64" height="48" fill="#c33"/></svg>` and a newline, on one line. An SVG whose bytes 4–11 read `ftypheic`, so a
  16-byte signature check takes it for a HEIC.
- `warn-sos-params.jpg` (512 bytes): a 64×48 gradient sharp drew and saved as a JPEG (quality 85), then the two bytes of its
  scan header that say `0, 63` set to `0, 0`. It decodes whole with a warning, as some editors' files do, and every viewer
  shows it.
- `flat-8192.avif` (1,066 bytes): 8192×8192 of one color, `sharp({ create: { width: 8192, height: 8192, channels: 3,
  background: { r: 30, g: 120, b: 200 } } }).avif({ effort: 0 })`. Opening it takes about 1.5 GB: a test only ever sends it
  to be refused on its header.
