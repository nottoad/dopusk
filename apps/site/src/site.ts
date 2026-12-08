import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ExternalLink, Messages } from "./messages/types.ts";

export const SITE_URL = "https://dopusk.dev";
export const DOCS_URL = "https://docs.dopusk.dev";
export const REPO_URL = "https://github.com/nottoad/dopusk";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngSizeCache = new Map<string, { width: number; height: number }>();

export function pngSize(file: URL): { width: number; height: number } {
  const cached = pngSizeCache.get(file.href);
  if (cached) return cached;
  const header = readFileSync(file).subarray(0, 24);
  if (
    header.length < 24 ||
    !header.subarray(0, 8).equals(PNG_SIGNATURE) ||
    header.toString("ascii", 12, 16) !== "IHDR"
  ) {
    throw new Error(`Invalid PNG header: ${file.pathname}`);
  }
  const size = { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
  pngSizeCache.set(file.href, size);
  return size;
}

export function buildCsp(scripts: readonly string[]): string {
  const hashes = scripts
    .map((script) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`)
    .join(" ");
  return `default-src 'none'; script-src ${hashes}; style-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'`;
}

export function repoUrl(path: string): string {
  const [target = "", fragment] = path.split("#");
  const kind = target.endsWith("/") ? "tree" : "blob";
  return `${REPO_URL}/${kind}/main/${target.replace(/\/$/, "")}${fragment ? `#${fragment}` : ""}`;
}

export function docsUrl(path: string): string {
  const clean = path.replace(/^\/+/, "");
  return clean ? `${DOCS_URL}/${clean}` : DOCS_URL;
}

export function externalLinkUrl(link: ExternalLink): string {
  if ("href" in link) return link.href;
  if ("docs" in link) return docsUrl(link.docs);
  return repoUrl(link.path);
}

export function structuredData(m: Messages): string {
  const data = {
    "@context": "https://schema.org",
    "@type": ["SoftwareApplication", "SoftwareSourceCode"],
    name: "dopusk",
    description: m.meta.description,
    url: `${SITE_URL}${m.path}`,
    inLanguage: m.locale,
    applicationCategory: "SecurityApplication",
    operatingSystem: "Linux, Docker, Kubernetes",
    isAccessibleForFree: true,
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
    license: "https://opensource.org/licenses/Apache-2.0",
    codeRepository: REPO_URL,
    programmingLanguage: "TypeScript",
    image: `${SITE_URL}/${m.ogImage}`,
    author: {
      "@type": "Person",
      name: "Nikolai Markov",
    },
  };
  return JSON.stringify(data).replaceAll("<", "\\u003c");
}
