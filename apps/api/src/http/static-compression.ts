import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { brotliCompress, gzip, constants as zlibConstants } from "node:zlib";

export type StaticEncoding = "br" | "gzip";

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

// Quality 5 keeps first-request CPU cost low while compressing JS/CSS bundles well below 35%.
const BROTLI_OPTIONS = {
  params: {
    [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
  },
} as const;

const DEFAULT_MAX_CACHE_ENTRIES = 128;
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 8 * 1024 * 1024;

// Closed allowlist of text/web-asset media types; already-compressed images, fonts and binary
// formats are omitted so they are passed through untouched.
const COMPRESSIBLE_CONTENT_TYPES = new Set([
  "text/html",
  "text/css",
  "text/javascript",
  "application/javascript",
  "application/json",
  "application/manifest+json",
  "image/svg+xml",
  "text/plain",
  "text/xml",
  "application/xml",
]);

const QVALUE_RE = /^(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/;

export function isCompressibleContentType(contentType: string | null | undefined): boolean {
  if (!contentType) {
    return false;
  }
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return COMPRESSIBLE_CONTENT_TYPES.has(mediaType);
}

export function negotiateStaticEncoding(acceptEncoding: string | null): StaticEncoding | null {
  if (!acceptEncoding) {
    return null;
  }

  let brQ = 0;
  let gzipQ = 0;
  let brRejected = false;
  let gzipRejected = false;

  for (const rawItem of acceptEncoding.split(",")) {
    const parts = rawItem.split(";");
    const coding = parts[0]?.trim().toLowerCase() ?? "";
    if (coding !== "br" && coding !== "gzip") {
      continue;
    }

    let q = 1;
    let valid = true;
    let sawQ = false;
    for (let i = 1; i < parts.length; i += 1) {
      const param = parts[i]?.trim() ?? "";
      if (!param) {
        continue;
      }
      const eqIndex = param.indexOf("=");
      if (eqIndex === -1) {
        valid = false;
        break;
      }
      const name = param.slice(0, eqIndex).trim().toLowerCase();
      const value = param.slice(eqIndex + 1).trim();
      if (name === "q") {
        if (sawQ || !QVALUE_RE.test(value)) {
          valid = false;
          break;
        }
        sawQ = true;
        q = Number(value);
      }
    }

    if (!valid) {
      continue;
    }

    if (coding === "br") {
      if (q === 0) {
        brRejected = true;
      } else if (q > brQ) {
        brQ = q;
      }
    } else if (q === 0) {
      gzipRejected = true;
    } else if (q > gzipQ) {
      gzipQ = q;
    }
  }

  const effectiveBr = brRejected ? 0 : brQ;
  const effectiveGzip = gzipRejected ? 0 : gzipQ;

  if (effectiveBr === 0 && effectiveGzip === 0) {
    return null;
  }
  return effectiveBr >= effectiveGzip ? "br" : "gzip";
}

function appendVaryValue(existing: string | number | undefined, token: string): string {
  if (existing === undefined) {
    return token;
  }
  const current = String(existing);
  const target = token.toLowerCase();
  const values = current
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (values.some((part) => part === "*" || part.toLowerCase() === target)) {
    return current;
  }
  return values.length > 0 ? `${current}, ${token}` : token;
}

function appendVaryHeader(headers: Headers, token: string): void {
  const existing = headers.get("vary");
  headers.set("vary", appendVaryValue(existing ?? undefined, token));
}

export interface StaticCompressorOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
}

export interface ElysiaHeaderSet {
  status?: number | string;
  headers: Record<string, string | number>;
}

export interface StaticCompressor {
  compressStaticBlob: (
    request: Request,
    blob: Blob,
    set: ElysiaHeaderSet,
  ) => Promise<Response> | undefined;
  createFallbackResponse: (request: Request, blob: Blob, baseHeaders: Headers) => Promise<Response>;
}

function blobFilePath(blob: Blob): string | undefined {
  const candidate = (blob as Blob & { name?: unknown }).name;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

export function createStaticCompressor(options: StaticCompressorOptions = {}): StaticCompressor {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_CACHE_BYTES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;

  const cache = new Map<string, Uint8Array<ArrayBuffer>>();
  const inFlight = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();
  let totalBytes = 0;

  const touch = (key: string): Uint8Array<ArrayBuffer> | undefined => {
    const hit = cache.get(key);
    if (!hit) {
      return undefined;
    }
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  };

  const store = (key: string, data: Uint8Array<ArrayBuffer>): void => {
    if (data.byteLength > maxEntryBytes || data.byteLength > maxTotalBytes) {
      return;
    }
    const existing = cache.get(key);
    if (existing) {
      totalBytes -= existing.byteLength;
      cache.delete(key);
    }
    while (cache.size >= maxEntries || totalBytes + data.byteLength > maxTotalBytes) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldest) {
        totalBytes -= oldest.byteLength;
      }
    }
    cache.set(key, data);
    totalBytes += data.byteLength;
  };

  const resolveCacheKey = async (
    blob: Blob,
    etag: string | null,
    encoding: StaticEncoding,
  ): Promise<string | null> => {
    const filePath = blobFilePath(blob);
    if (etag) {
      return `etag:${filePath ?? ""}\0${etag}\0${encoding}`;
    }
    if (!filePath) {
      return null;
    }
    try {
      const fileStat = await stat(filePath);
      return `file:${filePath}\0${fileStat.size}\0${fileStat.mtimeMs}\0${encoding}`;
    } catch {
      return null;
    }
  };

  const compressBlob = async (
    blob: Blob,
    etag: string | null,
    encoding: StaticEncoding,
  ): Promise<Uint8Array<ArrayBuffer>> => {
    const cacheKey = await resolveCacheKey(blob, etag, encoding);
    if (cacheKey) {
      const cached = touch(cacheKey);
      if (cached) {
        return cached;
      }
      const pending = inFlight.get(cacheKey);
      if (pending) {
        return pending;
      }
    }

    const run = (async (): Promise<Uint8Array<ArrayBuffer>> => {
      const raw = new Uint8Array(await blob.arrayBuffer());
      const compressed =
        encoding === "br" ? await brotliCompressAsync(raw, BROTLI_OPTIONS) : await gzipAsync(raw);
      const copy = new Uint8Array(compressed.byteLength);
      copy.set(compressed);
      if (cacheKey) {
        store(cacheKey, copy);
      }
      return copy;
    })();

    if (cacheKey) {
      inFlight.set(cacheKey, run);
      try {
        return await run;
      } finally {
        inFlight.delete(cacheKey);
      }
    }

    return run;
  };

  const compressStaticBlob: StaticCompressor["compressStaticBlob"] = (request, blob, set) => {
    if (set.status !== undefined && set.status !== 200 && set.status !== "OK") {
      return undefined;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return undefined;
    }
    if (set.headers["content-encoding"] !== undefined) {
      return undefined;
    }

    const contentType =
      typeof set.headers["content-type"] === "string" ? set.headers["content-type"] : blob.type;
    if (!isCompressibleContentType(contentType)) {
      return undefined;
    }

    set.headers.vary = appendVaryValue(set.headers.vary, "Accept-Encoding");

    if (request.headers.has("range") || blob.size === 0) {
      return undefined;
    }

    const encoding = negotiateStaticEncoding(request.headers.get("accept-encoding"));
    if (!encoding) {
      return undefined;
    }

    const headers = new Headers();
    for (const [key, value] of Object.entries(set.headers)) {
      if (value !== undefined) {
        headers.set(key, String(value));
      }
    }
    if (!headers.has("content-type") && contentType) {
      headers.set("content-type", contentType);
    }
    appendVaryHeader(headers, "Accept-Encoding");

    return (async (): Promise<Response> => {
      try {
        const compressed = await compressBlob(blob, headers.get("etag"), encoding);
        headers.set("content-encoding", encoding);
        headers.set("content-length", String(compressed.byteLength));
        headers.delete("content-range");
        headers.delete("accept-ranges");
        return new Response(compressed, { status: 200, headers });
      } catch {
        headers.set("content-length", String(blob.size));
        return new Response(blob, { status: 200, headers });
      }
    })();
  };

  const createFallbackResponse: StaticCompressor["createFallbackResponse"] = async (
    request,
    blob,
    baseHeaders,
  ) => {
    const headers = new Headers(baseHeaders);
    const contentType = headers.get("content-type") ?? blob.type;

    if (isCompressibleContentType(contentType) && !headers.has("content-encoding")) {
      appendVaryHeader(headers, "Accept-Encoding");
      const encoding =
        blob.size > 0 && !request.headers.has("range")
          ? negotiateStaticEncoding(request.headers.get("accept-encoding"))
          : null;
      if (encoding) {
        try {
          const compressed = await compressBlob(blob, headers.get("etag"), encoding);
          headers.set("content-encoding", encoding);
          headers.set("content-length", String(compressed.byteLength));
          return new Response(compressed, { status: 200, headers });
        } catch {
          // Fall back to serving the uncompressed file.
        }
      }
    }

    headers.set("content-length", String(blob.size));
    return new Response(blob, { status: 200, headers });
  };

  return {
    compressStaticBlob,
    createFallbackResponse,
  };
}
