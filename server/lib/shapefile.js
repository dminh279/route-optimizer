/* ============================================================================
   FILE: server/lib/shapefile.js            LAYER: Helpers

   IN PLAIN ENGLISH
   Reads the positions out of a ".shp" file, the classic map-data format LTA
   uses for its geospatial layers. We only need POINT layers (each traffic
   light is one point), so this reads points and skips anything else.

   File layout: a 100-byte header, then one record per shape. Each record has
   an 8-byte header followed by the shape: a type number, then X and Y as
   8-byte decimals. (Some numbers in the format are big-endian and some
   little-endian, which is why the reads below differ.)
   ============================================================================ */

const POINT_TYPES = new Set([1, 11, 21]); // Point, PointZ, PointM: all start with X, Y

/** Returns every point in the .shp file as { x, y } (in the file's own coordinates). */
export function readShapefilePoints(shp) {
  if (shp.readInt32BE(0) !== 9994) throw new Error('Not a shapefile');
  const points = [];
  let p = 100;
  while (p + 12 <= shp.length) {
    const contentBytes = shp.readInt32BE(p + 4) * 2;
    const type = shp.readInt32LE(p + 8);
    if (POINT_TYPES.has(type)) points.push({ x: shp.readDoubleLE(p + 12), y: shp.readDoubleLE(p + 20) });
    p += 8 + contentBytes;
  }
  return points;
}
