/* ============================================================================
   FILE: server/lib/zip.js                  LAYER: Helpers

   IN PLAIN ENGLISH
   Opens a .zip file that is already in memory and lets you take files out
   of it. LTA ships its map layers (like all traffic lights) as .zip files.
   Supports the two common ways zip stores files: "stored" (as-is) and
   "deflated" (compressed). We only ever READ the data. Nothing inside a
   zip is run or saved to disk.
   ============================================================================ */

import zlib from 'node:zlib';

const END_OF_DIRECTORY = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

/** Lists the files in a zip: [{ name, size, read() → Buffer }]. */
export function readZip(buffer) {
  // The zip's table of contents ("central directory") is found via a marker near the end.
  const end = buffer.lastIndexOf(END_OF_DIRECTORY);
  if (end < 0) throw new Error('Not a zip file');
  const count = buffer.readUInt16LE(end + 10);
  let p = buffer.readUInt32LE(end + 16);

  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buffer.readUInt32LE(p) !== 0x02014b50) throw new Error('Damaged zip table of contents');
    const method = buffer.readUInt16LE(p + 10);
    const compressedSize = buffer.readUInt32LE(p + 20);
    const size = buffer.readUInt32LE(p + 24);
    const nameLength = buffer.readUInt16LE(p + 28), extraLength = buffer.readUInt16LE(p + 30), commentLength = buffer.readUInt16LE(p + 32);
    const localHeader = buffer.readUInt32LE(p + 42);
    const name = buffer.toString('utf8', p + 46, p + 46 + nameLength);
    p += 46 + nameLength + extraLength + commentLength;

    entries.push({
      name, size,
      read() {
        // Each file's data sits after its own small header.
        const start = localHeader + 30 + buffer.readUInt16LE(localHeader + 26) + buffer.readUInt16LE(localHeader + 28);
        const data = buffer.subarray(start, start + compressedSize);
        if (method === 0) return data;
        if (method === 8) return zlib.inflateRawSync(data);
        throw new Error(`Unsupported zip compression method ${method} for ${name}`);
      },
    });
  }
  return entries;
}
