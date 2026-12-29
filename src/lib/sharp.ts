import sharp from 'sharp';

/**
 * The one place this process gets sharp from (O-HEIC). It may open the four kinds a photo upload
 * can be, and nothing else: an SVG, GIF or TIFF is refused before its own parser runs, whatever a
 * caller checked first. Reading only: every kind can still be written.
 *
 * The block is libvips's, so it holds for the whole process, API and worker. A misspelt operation
 * name is accepted in silence, so `test/sharpLoaders.test.ts` opens each kind.
 */
sharp.block({ operation: ['VipsForeignLoad'] });
sharp.unblock({
  operation: [
    'VipsForeignLoadJpeg',
    'VipsForeignLoadPng',
    'VipsForeignLoadWebp',
    'VipsForeignLoadHeif', // HEIC and AVIF
  ],
});

export default sharp;
