import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { createKysely, createServicePool, type DopuskDatabase } from "@dopusk/db";
import { SECURITY_HEADERS } from "../src/http/security";
import { createTestApp, startHttpTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "test-session-secret-value",
  DOPUSK_OIDC_CLIENT_SECRET: "test-oidc-secret-value",
};

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, {
    profile: "api",
    yaml: "auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }] }",
  });
}

function createFakeDb(): DopuskDatabase {
  const pool = createServicePool({
    connectionString: "postgres://user:pass@127.0.0.1:1/dopusk",
    connectionTimeoutMillis: 200,
  });
  pool.on("error", () => {});
  return createKysely(pool);
}

const tempDirs: string[] = [];
const openDbs: DopuskDatabase[] = [];

function createFixtureDir() {
  const dir = mkdtempSync(join(tmpdir(), "dopusk-static-compress-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "assets"), { recursive: true });

  const jsLines: string[] = [];
  for (let i = 0; i < 600; i += 1) {
    jsLines.push(
      `export function panelComponent${i}(props){const label="access-item-"+${i};return props?label:null;}`,
    );
  }
  const jsBody = `${jsLines.join("\n")}\n`;
  const cssBody = Array.from(
    { length: 200 },
    (_, i) => `.panel-row-${i}{display:flex;gap:var(--size-8);color:var(--ink);}`,
  ).join("\n");
  const htmlBody =
    '<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>dopusk</title></head><body><div id="root">dopusk-panel</div><script type="module" src="/assets/app-abc123.js"></script></body></html>\n';
  const svgBody = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${'<path d="M2 2h28v28H2z"/>'.repeat(20)}</svg>\n`;
  const jsonBody = JSON.stringify({ name: "dopusk", short_name: "dopusk", start_url: "/" });
  const txtBody = "User-agent: *\nDisallow: /api/\n".repeat(10);

  const pngBytes = new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...new Array(64).fill(0x41),
  ]);
  const icoBytes = new Uint8Array([
    0x00,
    0x00,
    0x01,
    0x00,
    0x01,
    0x00,
    0x01,
    0x01,
    0x00,
    0x00,
    ...new Array(64).fill(0x22),
  ]);
  const woff2Bytes = new Uint8Array([0x77, 0x4f, 0x46, 0x32, ...new Array(128).fill(0x33)]);
  const webpBytes = new Uint8Array([
    0x52,
    0x49,
    0x46,
    0x46,
    0x24,
    0x00,
    0x00,
    0x00,
    0x57,
    0x45,
    0x42,
    0x50,
    ...new Array(64).fill(0x44),
  ]);

  writeFileSync(join(dir, "index.html"), htmlBody);
  writeFileSync(join(dir, "assets", "app-abc123.js"), jsBody);
  writeFileSync(join(dir, "assets", "cold-head-def456.js"), jsBody);
  writeFileSync(join(dir, "assets", "empty.js"), "");
  writeFileSync(join(dir, "assets", "app-abc123.css"), cssBody);
  writeFileSync(join(dir, "favicon.svg"), svgBody);
  writeFileSync(join(dir, "manifest.json"), jsonBody);
  writeFileSync(join(dir, "robots.txt"), txtBody);
  writeFileSync(join(dir, "app-icon-32.png"), pngBytes);
  writeFileSync(join(dir, "favicon.ico"), icoBytes);
  writeFileSync(join(dir, "assets", "font.woff2"), woff2Bytes);
  writeFileSync(join(dir, "assets", "photo.webp"), webpBytes);

  return {
    dir,
    jsBody,
    cssBody,
    htmlBody,
    svgBody,
    jsonBody,
    txtBody,
    pngBytes,
    icoBytes,
    woff2Bytes,
    webpBytes,
  };
}

function makeApp(staticDir: string) {
  const db = createFakeDb();
  openDbs.push(db);
  return createTestApp({
    boss: createIdleBoss(),
    config: makeTestConfig(),
    db,
    staticDir,
  });
}

afterEach(async () => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    if (db) await db.destroy().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("API static asset compression", () => {
  it("compresses JS assets with brotli when accepted, achieving < 35% size and preserving headers", async () => {
    const fixture = createFixtureDir();
    const app = makeApp(fixture.dir);
    const rawBytes = new TextEncoder().encode(fixture.jsBody);

    const baseline = await app.handle(new Request("http://localhost/assets/app-abc123.js"));
    expect(baseline.status).toBe(200);
    expect(baseline.headers.get("content-encoding")).toBeNull();
    expect(baseline.headers.get("vary")).toContain("Accept-Encoding");
    expect(new Uint8Array(await baseline.arrayBuffer())).toEqual(rawBytes);

    const brRes = await app.handle(
      new Request("http://localhost/assets/app-abc123.js", {
        headers: { "accept-encoding": "gzip, deflate, br, zstd" },
      }),
    );
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get("content-encoding")).toBe("br");
    expect(brRes.headers.get("vary")).toContain("Accept-Encoding");
    expect(brRes.headers.get("etag")).toBe(baseline.headers.get("etag"));
    expect(brRes.headers.get("cache-control")).toBe(baseline.headers.get("cache-control"));
    expect(brRes.headers.get("x-content-type-options")).toBe(
      SECURITY_HEADERS["x-content-type-options"],
    );
    expect(brRes.headers.get("content-security-policy")).toBe(
      SECURITY_HEADERS["content-security-policy"],
    );
    expect(brRes.headers.get("referrer-policy")).toBe(SECURITY_HEADERS["referrer-policy"]);

    const brBytes = new Uint8Array(await brRes.arrayBuffer());
    expect(brRes.headers.get("content-length")).toBe(String(brBytes.byteLength));
    expect(brBytes.byteLength).toBeLessThan(rawBytes.byteLength * 0.35);
    expect(new Uint8Array(brotliDecompressSync(brBytes))).toEqual(rawBytes);

    const upperRes = await app.handle(
      new Request("http://localhost/assets/app-abc123.js", {
        headers: { "accept-encoding": "GZIP, BR" },
      }),
    );
    expect(upperRes.headers.get("content-encoding")).toBe("br");
    expect(
      new Uint8Array(brotliDecompressSync(new Uint8Array(await upperRes.arrayBuffer()))),
    ).toEqual(rawBytes);

    const concurrent = await Promise.all(
      Array.from({ length: 4 }, () =>
        app.handle(
          new Request("http://localhost/assets/cold-head-def456.js", {
            headers: { "accept-encoding": "br" },
          }),
        ),
      ),
    );
    for (const res of concurrent) {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBe("br");
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(res.headers.get("content-length")).toBe(String(bytes.byteLength));
      expect(new Uint8Array(brotliDecompressSync(bytes))).toEqual(rawBytes);
    }
  });

  it("falls back to gzip according to Accept-Encoding quality values and leaves unsupported encodings uncompressed", async () => {
    const fixture = createFixtureDir();
    const app = makeApp(fixture.dir);
    const rawBytes = new TextEncoder().encode(fixture.jsBody);

    for (const acceptEncoding of ["gzip", "br;q=0, gzip", "br;q=0.5, gzip;q=1.0"]) {
      const gzRes = await app.handle(
        new Request("http://localhost/assets/app-abc123.js", {
          headers: { "accept-encoding": acceptEncoding },
        }),
      );
      expect(gzRes.status).toBe(200);
      expect(gzRes.headers.get("content-encoding")).toBe("gzip");
      expect(gzRes.headers.get("vary")).toContain("Accept-Encoding");
      const gzBytes = new Uint8Array(await gzRes.arrayBuffer());
      expect(gzRes.headers.get("content-length")).toBe(String(gzBytes.byteLength));
      expect(gzBytes.byteLength).toBeLessThan(rawBytes.byteLength * 0.35);
      expect(new Uint8Array(gunzipSync(gzBytes))).toEqual(rawBytes);
    }

    for (const acceptEncoding of [
      "",
      "identity",
      "deflate, zstd",
      "br;q=0, gzip;q=0",
      "*",
      "br;q=abc",
    ]) {
      const plainRes = await app.handle(
        new Request("http://localhost/assets/app-abc123.js", {
          headers: { "accept-encoding": acceptEncoding },
        }),
      );
      expect(plainRes.status).toBe(200);
      expect(plainRes.headers.get("content-encoding")).toBeNull();
      expect(plainRes.headers.get("vary")).toContain("Accept-Encoding");
      expect(new Uint8Array(await plainRes.arrayBuffer())).toEqual(rawBytes);
    }
  });

  it("compresses CSS, HTML, SVG, JSON and plain text assets, and preserves index.html CSP", async () => {
    const fixture = createFixtureDir();
    const app = makeApp(fixture.dir);

    for (const [path, expectedText] of [
      ["/assets/app-abc123.css", fixture.cssBody],
      ["/", fixture.htmlBody],
      ["/index.html", fixture.htmlBody],
      ["/favicon.svg", fixture.svgBody],
      ["/manifest.json", fixture.jsonBody],
      ["/robots.txt", fixture.txtBody],
    ] as const) {
      const res = await app.handle(
        new Request(`http://localhost${path}`, {
          headers: { "accept-encoding": "br" },
        }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBe("br");
      expect(res.headers.get("vary")).toContain("Accept-Encoding");
      const body = new Uint8Array(await res.arrayBuffer());
      expect(res.headers.get("content-length")).toBe(String(body.byteLength));
      expect(new TextDecoder().decode(brotliDecompressSync(body))).toBe(expectedText);
      if (path === "/" || path === "/index.html") {
        expect(res.headers.get("content-security-policy")).toBe(
          SECURITY_HEADERS["content-security-policy"],
        );
      }
    }

    const emptyRes = await app.handle(
      new Request("http://localhost/assets/empty.js", {
        headers: { "accept-encoding": "br" },
      }),
    );
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers.get("content-encoding")).toBeNull();
    expect(emptyRes.headers.get("vary")).toContain("Accept-Encoding");
    expect((await emptyRes.arrayBuffer()).byteLength).toBe(0);
  });

  it("compresses SPA index.html fallback for GET and HEAD while keeping CSP and security headers", async () => {
    const fixture = createFixtureDir();
    const app = makeApp(fixture.dir);

    const getRes = await app.handle(
      new Request("http://localhost/requests/42", {
        headers: { "accept-encoding": "br, gzip" },
      }),
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(getRes.headers.get("content-encoding")).toBe("br");
    expect(getRes.headers.get("vary")).toContain("Accept-Encoding");
    expect(getRes.headers.get("content-security-policy")).toBe(
      SECURITY_HEADERS["content-security-policy"],
    );
    expect(getRes.headers.get("x-content-type-options")).toBe(
      SECURITY_HEADERS["x-content-type-options"],
    );
    const getBody = new Uint8Array(await getRes.arrayBuffer());
    expect(getRes.headers.get("content-length")).toBe(String(getBody.byteLength));
    expect(new TextDecoder().decode(brotliDecompressSync(getBody))).toBe(fixture.htmlBody);

    const headRes = await app.handle(
      new Request("http://localhost/requests/42", {
        method: "HEAD",
        headers: { "accept-encoding": "br, gzip" },
      }),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(headRes.headers.get("content-encoding")).toBe("br");
    expect(headRes.headers.get("content-length")).toBe(String(getBody.byteLength));
    expect(headRes.headers.get("vary")).toContain("Accept-Encoding");
    expect(headRes.headers.get("content-security-policy")).toBe(
      SECURITY_HEADERS["content-security-policy"],
    );
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    // Updating index.html on disk refreshes the cached compressed representation.
    const updatedHtml = `${fixture.htmlBody}<!-- updated -->\n`;
    writeFileSync(join(fixture.dir, "index.html"), updatedHtml);
    const refreshed = await app.handle(
      new Request("http://localhost/requests/99", {
        headers: { "accept-encoding": "br" },
      }),
    );
    expect(
      new TextDecoder().decode(brotliDecompressSync(new Uint8Array(await refreshed.arrayBuffer()))),
    ).toBe(updatedHtml);
  });

  it("returns matching compressed headers with empty body for HEAD on static assets (cold and over HTTP)", async () => {
    const fixture = createFixtureDir();
    const db = createFakeDb();
    openDbs.push(db);

    const app = createTestApp({
      boss: createIdleBoss(),
      config: makeTestConfig(),
      db,
      staticDir: fixture.dir,
    });
    const server = await startHttpTestApp(() => ({ app }));

    try {
      const headRes = await fetch(`${server.baseUrl}/assets/cold-head-def456.js`, {
        method: "HEAD",
        headers: { "accept-encoding": "br" },
      });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("content-encoding")).toBe("br");
      expect(headRes.headers.get("vary")).toContain("Accept-Encoding");
      expect((await headRes.arrayBuffer()).byteLength).toBe(0);

      const getRes = await app.handle(
        new Request("http://localhost/assets/cold-head-def456.js", {
          headers: { "accept-encoding": "br" },
        }),
      );
      const getBytes = new Uint8Array(await getRes.arrayBuffer());
      expect(headRes.headers.get("content-length")).toBe(String(getBytes.byteLength));
      expect(headRes.headers.get("etag")).toBe(getRes.headers.get("etag"));
      expect(headRes.headers.get("cache-control")).toBe(getRes.headers.get("cache-control"));
    } finally {
      await server.stop();
    }
  });

  it("does not re-compress already compressed image and font formats", async () => {
    const fixture = createFixtureDir();
    const app = makeApp(fixture.dir);

    for (const [path, expectedBytes] of [
      ["/app-icon-32.png", fixture.pngBytes],
      ["/favicon.ico", fixture.icoBytes],
      ["/assets/font.woff2", fixture.woff2Bytes],
      ["/assets/photo.webp", fixture.webpBytes],
    ] as const) {
      const res = await app.handle(
        new Request(`http://localhost${path}`, {
          headers: { "accept-encoding": "br, gzip" },
        }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBeNull();
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(expectedBytes);
    }
  });

  it("preserves ETag 304 conditional responses, Range requests, and non-static routes", async () => {
    const fixture = createFixtureDir();
    const app = makeApp(fixture.dir);

    const first = await app.handle(
      new Request("http://localhost/assets/app-abc123.js", {
        headers: { "accept-encoding": "br" },
      }),
    );
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();

    const notModified = await app.handle(
      new Request("http://localhost/assets/app-abc123.js", {
        headers: {
          "accept-encoding": "br",
          "if-none-match": etag ?? "",
        },
      }),
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("content-encoding")).toBeNull();
    expect((await notModified.arrayBuffer()).byteLength).toBe(0);

    const rangeRes = await app.handle(
      new Request("http://localhost/assets/app-abc123.js", {
        headers: {
          "accept-encoding": "br",
          range: "bytes=0-15",
        },
      }),
    );
    expect(rangeRes.headers.get("content-encoding")).toBeNull();

    const healthRes = await app.handle(
      new Request("http://localhost/healthz", {
        headers: { "accept-encoding": "br" },
      }),
    );
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("content-encoding")).toBeNull();
  });
});
