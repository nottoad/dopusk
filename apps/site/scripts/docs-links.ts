import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";

const IGNORED_MINTLIFY_BASENAMES = new Set(["readme", "license", "contributing", "contribute"]);

export interface DocsRedirect {
  source?: unknown;
  destination?: unknown;
}

export interface DocsConfig {
  $schema?: string;
  theme?: string;
  name?: string;
  colors?: Record<string, string>;
  logo?: { light?: string; dark?: string; href?: string } | string;
  favicon?: string;
  redirects?: DocsRedirect[];
  navigation?: {
    languages?: Array<{
      language: string;
      default?: boolean;
      groups?: Array<{ group?: string; pages?: unknown[] }>;
    }>;
  };
}

export interface DocsValidationContext {
  docsOrigin: string;
  configuredPages: ReadonlySet<string>;
  tracked: ReadonlySet<string>;
  root: string;
}

export function isIgnoredMintlifyPage(page: string): boolean {
  const base = basename(page)
    .replace(/\.mdx?$/i, "")
    .toLowerCase();
  return IGNORED_MINTLIFY_BASENAMES.has(base);
}

export function readDocsConfig(root: string): DocsConfig {
  return JSON.parse(readFileSync(join(root, "docs", "docs.json"), "utf8")) as DocsConfig;
}

export function collectDocsPages(config: DocsConfig): string[] {
  const pages: string[] = [];
  const collect = (items: unknown[] | undefined) => {
    for (const item of items ?? []) {
      if (typeof item === "string") {
        pages.push(item);
      } else if (item && typeof item === "object" && "pages" in item) {
        collect((item as { pages?: unknown[] }).pages);
      }
    }
  };
  for (const lang of config.navigation?.languages ?? []) {
    for (const group of lang.groups ?? []) {
      collect(group.pages);
    }
  }
  return pages;
}

export function isTrackedDocsFile(
  relPath: string,
  tracked: ReadonlySet<string>,
  root: string,
): boolean {
  if (!tracked.has(relPath)) return false;
  const fullPath = join(root, relPath);
  try {
    if (!statSync(fullPath).isFile()) return false;
    const realDocsRoot = realpathSync(join(root, "docs"));
    const realTarget = realpathSync(fullPath);
    const rel = relative(realDocsRoot, realTarget);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  } catch {
    return false;
  }
}

export function resolveDocsPage(
  rawPathname: string,
  configuredPages: ReadonlySet<string>,
): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  const cleanPath = decoded.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleanPath) {
    return configuredPages.has("index") ? "index" : null;
  }
  if (configuredPages.has(cleanPath)) {
    return cleanPath;
  }
  const dirIndex = `${cleanPath}/index`;
  return configuredPages.has(dirIndex) ? dirIndex : null;
}

function mintlifySlug(headingText: string): string {
  const custom = headingText.match(/\s*\{#([^{}\s]+)\}\s*$/);
  if (custom?.[1]) {
    return custom[1].replace(/[?,;:!'"()[\]{}]/g, "");
  }
  return headingText
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replaceAll("&", " and ")
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}_]+/gu, "-")
    .replace(/([a-z\d]+)-([ts])(-|$)/g, "$1$2$3")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Mintlify heading anchors: `{#custom-id}`, `.` and spaces to `-`, collapsed, and `-2` suffixes. */
export function mintlifyAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  let openFence: { char: string; len: number } | null = null;

  for (const line of markdown.split(/\r?\n/)) {
    if (openFence) {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (
        closeMatch?.[1] &&
        closeMatch[1][0] === openFence.char &&
        closeMatch[1].length >= openFence.len
      ) {
        openFence = null;
      }
      continue;
    }
    const openMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (openMatch?.[1]) {
      openFence = { char: openMatch[1][0] ?? "`", len: openMatch[1].length };
      continue;
    }

    const headingMatch = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (!headingMatch?.[1]) continue;
    const base = mintlifySlug(headingMatch[1]);
    if (!base) continue;

    const key = base.toLowerCase();
    const baseWithoutSuffix = key.replace(/(?:-\d+?)+?$/, "");
    const prefixCount = counts.get(baseWithoutSuffix) ?? 0;
    const nextCount = (counts.get(key) ?? 0) + 1;
    counts.set(key, nextCount);
    anchors.add(nextCount >= 2 || prefixCount > 2 ? `${base}-${nextCount}` : base);
  }
  return anchors;
}

export function validateDocsUrl(rawUrl: string, ctx: DocsValidationContext): string | null {
  const parsed = URL.parse(rawUrl);
  if (!parsed || parsed.origin !== ctx.docsOrigin || parsed.username || parsed.password) {
    return "is not a valid docs.dopusk.dev URL";
  }
  if (parsed.search || rawUrl.includes("?")) {
    return "must not contain a query string";
  }
  const hashIdx = rawUrl.indexOf("#");
  if (hashIdx !== -1 && rawUrl.slice(hashIdx + 1) === "") {
    return "has an empty fragment #";
  }

  const page = resolveDocsPage(parsed.pathname, ctx.configuredPages);
  if (!page) {
    return `points to ${parsed.pathname || "/"}, which is not in docs/docs.json`;
  }
  if (isIgnoredMintlifyPage(page)) {
    return `points to ignored Mintlify page ${page}`;
  }

  const filePath = `docs/${page}.md`;
  if (!isTrackedDocsFile(filePath, ctx.tracked, ctx.root)) {
    return `points to ${filePath}, which is not a tracked file`;
  }

  if (parsed.hash) {
    let fragment: string;
    try {
      fragment = decodeURIComponent(parsed.hash.slice(1));
    } catch {
      return "has an invalid fragment encoding";
    }
    const anchors = mintlifyAnchors(readFileSync(join(ctx.root, filePath), "utf8"));
    if (!anchors.has(fragment)) {
      return `has no heading #${fragment}`;
    }
  }
  return null;
}

export function validateDocsRedirects(
  redirects: DocsRedirect[] | undefined,
  ctx: DocsValidationContext,
): string[] {
  const errors: string[] = [];
  for (const [index, redirect] of (redirects ?? []).entries()) {
    const label = `docs/docs.json redirects[${index}]`;
    if (typeof redirect.source !== "string" || !redirect.source.startsWith("/")) {
      errors.push(`${label}: source must be a non-empty path starting with "/"`);
      continue;
    }
    if (typeof redirect.destination !== "string" || redirect.destination.length === 0) {
      errors.push(`${label}: destination must be a non-empty string`);
      continue;
    }
    if (redirect.destination.startsWith("/")) {
      const destError = validateDocsUrl(`${ctx.docsOrigin}${redirect.destination}`, ctx);
      if (destError) {
        errors.push(`${label}: destination ${redirect.destination} ${destError}`);
        continue;
      }
      const sourcePage = resolveDocsPage(redirect.source, ctx.configuredPages);
      const destParsed = URL.parse(`${ctx.docsOrigin}${redirect.destination}`);
      const destPage = destParsed
        ? resolveDocsPage(destParsed.pathname, ctx.configuredPages)
        : null;
      if (sourcePage && destPage && sourcePage === destPage && !destParsed?.hash) {
        errors.push(`${label}: source ${redirect.source} redirects to its own page ${destPage}`);
      }
    } else {
      const external = URL.parse(redirect.destination);
      if (external?.protocol !== "https:") {
        errors.push(
          `${label}: destination ${redirect.destination} must be an internal path or https URL`,
        );
      }
    }
  }
  return errors;
}
