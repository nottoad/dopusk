import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const WEB_ROOT = resolve(import.meta.dirname, "..");

describe("web panel favicon assets", () => {
  it("links the transparent adaptive SVG and dark-tile raster fallbacks in index.html", () => {
    const html = readFileSync(resolve(WEB_ROOT, "index.html"), "utf8");
    expect(html).toContain('<link rel="icon" href="/favicon.ico" sizes="any" />');
    expect(html).toContain(
      '<link rel="icon" href="/app-icon-32.png" type="image/png" sizes="32x32" />',
    );
    expect(html).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml" />');
    expect(html).toContain(
      '<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />',
    );
    expect(html).not.toContain("app-icon.svg");
    expect(html).not.toContain("app-icon-dark.svg");
  });

  it("uses a transparent adaptive SVG sign and valid PNG/ICO fallback files", () => {
    const svg = readFileSync(resolve(WEB_ROOT, "public/favicon.svg"), "utf8");
    expect(svg).toContain('viewBox="0 0 32 32"');
    expect(svg).toContain("@media (prefers-color-scheme:dark)");
    expect(svg).toContain("#111113");
    expect(svg).toContain("#F0EDE8");
    expect(svg).not.toContain('width="64"');
    expect(svg).not.toContain("#E2DDD3");

    const png32 = readFileSync(resolve(WEB_ROOT, "public/app-icon-32.png"));
    expect(Array.from(png32.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(png32.readUInt32BE(16)).toBe(32);
    expect(png32.readUInt32BE(20)).toBe(32);

    const apple = readFileSync(resolve(WEB_ROOT, "public/apple-touch-icon.png"));
    expect(Array.from(apple.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(apple.readUInt32BE(16)).toBe(180);
    expect(apple.readUInt32BE(20)).toBe(180);

    const ico = readFileSync(resolve(WEB_ROOT, "public/favicon.ico"));
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(3);
  });
});
