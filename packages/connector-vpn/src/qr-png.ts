import { crc32, deflateSync } from "node:zlib";
import { encodeQR } from "qr";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

export function renderProfileQrPng(profile: string): Buffer {
  const pixels = encodeQR(profile, "raw", { border: 4, scale: 4 });
  const size = pixels.length;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // Eight-bit grayscale, unfiltered scanlines.

  const stride = size + 1;
  const scanlines = Buffer.alloc(size * stride);
  for (const [y, row] of pixels.entries()) {
    for (const [x, dark] of row.entries()) {
      scanlines[y * stride + 1 + x] = dark ? 0 : 255;
    }
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanlines)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
