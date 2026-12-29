Photo fixtures for `test/contracts/media-photo-check.test.ts` (O-HEIC). No camera, person or Apple asset is in them.

- `hevc.heic`, `av1.avif`: one 320×240 picture sharp drew from numbers (a gradient and a block), saved as a JPEG, then
  `sips -s format heic src.jpg --out hevc.heic` and `sips -s format avif src.jpg --out av1.avif` (macOS 27). The first is
  HEVC-coded, as an iPhone photo is, and our server's sharp cannot decode it; the second is AV1-coded, and it can.
- `svg-ftyp.jpg` (127 bytes): `<!--ftypheic--><svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect
  width="64" height="48" fill="#c33"/></svg>` and a newline, on one line. An SVG whose bytes 4–11 read `ftypheic`, so a
  16-byte signature check takes it for a HEIC.
