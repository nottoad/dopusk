import { expect, test } from "bun:test";
import { crc32, inflateSync } from "node:zlib";
import decodeQR from "qr/decode.js";
import { renderProfileQrPng } from "./src/qr-png";

function readPng(png: Buffer): { width: number; height: number; data: Uint8Array } {
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(png.toString("ascii", 12, 16)).toBe("IHDR");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  expect([...png.subarray(24, 29)]).toEqual([8, 0, 0, 0, 0]);
  expect(png.toString("ascii", png.length - 8, png.length - 4)).toBe("IEND");

  const compressed: Buffer[] = [];
  for (let offset = 8; offset < png.length; ) {
    const length = png.readUInt32BE(offset);
    const end = offset + 8 + length;
    expect(crc32(png.subarray(offset + 4, end))).toBe(png.readUInt32BE(end));
    if (png.toString("ascii", offset + 4, offset + 8) === "IDAT") {
      compressed.push(png.subarray(offset + 8, end));
    }
    offset = end + 4;
  }

  const scanlines = inflateSync(Buffer.concat(compressed));
  const stride = width + 1;
  expect(scanlines.length).toBe(stride * height);
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const offset = y * stride;
    expect(scanlines[offset]).toBe(0);
    for (const [x, gray] of scanlines.subarray(offset + 1, offset + stride).entries()) {
      const pixel = (y * width + x) * 3;
      data.fill(gray, pixel, pixel + 3);
    }
  }
  return { width, height, data };
}

test.each([
  { protocol: "WireGuard", options: [] },
  {
    protocol: "AmneziaWG",
    options: [
      "Jc = 4",
      "Jmin = 40",
      "Jmax = 70",
      "S1 = 10",
      "S2 = 20",
      "H1 = 1",
      "H2 = 2",
      "H3 = 3",
      "H4 = 4",
    ],
  },
])("the $protocol profile round-trips through the PNG QR code", ({ options }) => {
  const profile = [
    "[Interface]",
    `PrivateKey = ${Buffer.alloc(32, 1).toString("base64")}`,
    "Address = 192.0.2.2/32",
    ...options,
    "",
    "[Peer]",
    `PublicKey = ${Buffer.alloc(32, 2).toString("base64")}`,
    `PresharedKey = ${Buffer.alloc(32, 3).toString("base64")}`,
    "AllowedIPs = 198.51.100.0/24",
    "Endpoint = vpn.example.test:51820",
    "",
  ].join("\n");

  const decoded = decodeQR(readPng(renderProfileQrPng(profile)), { format: "RGB" });
  expect(decoded.length).toBe(profile.length);
  expect(decoded).toBe(profile);
});
