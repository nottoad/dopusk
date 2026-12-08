import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { en } from "../apps/site/src/messages/en";
import { ru } from "../apps/site/src/messages/ru";
import type { Messages } from "../apps/site/src/messages/types";
import { docsUrl, DOCS_URL as SITE_DOCS_URL } from "../apps/site/src/site";
import {
  CONNECTOR_GUIDE_PATHS,
  systemDocsUrl,
  DOCS_URL as WEB_DOCS_URL,
} from "../apps/web/src/lib/docs";

const repoRoot = resolve(import.meta.dir, "..");
const docsRoot = join(repoRoot, "docs");
const docsConfigPath = join(docsRoot, "docs.json");

interface DocsGroup {
  group?: string;
  pages?: unknown[];
}

interface DocsLanguage {
  language: string;
  default?: boolean;
  groups?: DocsGroup[];
}

interface DocsConfig {
  $schema?: string;
  theme?: string;
  name?: string;
  colors?: Record<string, string>;
  logo?: { light?: string; dark?: string; href?: string } | string;
  favicon?: string;
  navigation?: {
    languages?: DocsLanguage[];
  };
}

function collectPagesFromItems(items: unknown[] | undefined, out: string[]): void {
  for (const item of items ?? []) {
    if (typeof item === "string") {
      out.push(item);
    } else if (item && typeof item === "object" && "pages" in item) {
      collectPagesFromItems((item as { pages?: unknown[] }).pages, out);
    }
  }
}

function trackedDocsFiles(): Set<string> {
  const proc = Bun.spawnSync(["git", "ls-files", "-z", "docs/"], { cwd: repoRoot });
  if (proc.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${proc.stderr.toString()}`);
  }
  return new Set(proc.stdout.toString("utf8").split("\0").filter(Boolean));
}

function markdownAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  for (const [, heading = ""] of markdown.matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)) {
    anchors.add(
      heading
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .replace(/\s/g, "-"),
    );
  }
  return anchors;
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    if (entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listSourceFiles(full));
    } else if (/\.(?:ts|tsx|astro)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

function collectSiteDocsUrls(messages: Messages): string[] {
  const urls: string[] = [];
  for (const connector of messages.connectors.items) {
    urls.push(docsUrl(connector.link.docs));
  }
  if ("docs" in messages.runs.link) {
    urls.push(docsUrl(messages.runs.link.docs));
  }
  for (const method of messages.install.methods) {
    if ("docs" in method.link) {
      urls.push(docsUrl(method.link.docs));
    }
  }
  if ("docs" in messages.setup.link) {
    urls.push(docsUrl(messages.setup.link.docs));
  }
  for (const group of messages.docs.groups) {
    for (const link of group.links) {
      if ("docs" in link) {
        urls.push(docsUrl(link.docs));
      }
    }
  }
  return urls;
}

function validateDocsUrl(
  rawUrl: string,
  configuredPages: ReadonlySet<string>,
  tracked: ReadonlySet<string>,
): void {
  const parsed = new URL(rawUrl);
  expect(`${parsed.protocol}//${parsed.host}`).toBe(SITE_DOCS_URL);
  const cleanPath = decodeURIComponent(parsed.pathname.replace(/^\/+/, "").replace(/\/$/, ""));
  const page = cleanPath || "README";
  expect(configuredPages.has(page), `${rawUrl}: page "${page}" missing from docs/docs.json`).toBe(
    true,
  );
  const mdRel = `docs/${page}.md`;
  expect(tracked.has(mdRel), `${rawUrl}: ${mdRel} is not a tracked file`).toBe(true);

  if (parsed.hash) {
    const fragment = decodeURIComponent(parsed.hash.slice(1));
    const anchors = markdownAnchors(readFileSync(join(repoRoot, mdRel), "utf8"));
    expect(anchors.has(fragment), `${rawUrl}: missing heading #${fragment} in ${mdRel}`).toBe(true);
  }
}

describe("docs/docs.json Mintlify configuration and documentation links", () => {
  const config = JSON.parse(readFileSync(docsConfigPath, "utf8")) as DocsConfig;
  const tracked = trackedDocsFiles();
  const languages = config.navigation?.languages ?? [];

  const allPages: string[] = [];
  const pagesByLang = new Map<string, string[]>();
  for (const lang of languages) {
    const langPages: string[] = [];
    for (const group of lang.groups ?? []) {
      collectPagesFromItems(group.pages, langPages);
    }
    pagesByLang.set(lang.language, langPages);
    allPages.push(...langPages);
  }
  const configuredPages = new Set(allPages);

  it("defines valid Mintlify top-level metadata and existing brand assets", () => {
    expect(config.$schema).toBe("https://mintlify.com/docs.json");
    expect(config.name).toBe("dopusk");
    expect(typeof config.theme).toBe("string");
    expect(config.colors?.primary).toMatch(/^#[0-9a-fA-F]{6}$/);
    expect(languages.map((l) => l.language)).toEqual(["en", "ru"]);
    expect(languages.find((l) => l.language === "en")?.default).toBe(true);

    if (config.logo && typeof config.logo === "object") {
      if (config.logo.light) {
        expect(existsSync(join(docsRoot, config.logo.light.replace(/^\//, "")))).toBe(true);
      }
      if (config.logo.dark) {
        expect(existsSync(join(docsRoot, config.logo.dark.replace(/^\//, "")))).toBe(true);
      }
    }
    if (config.favicon) {
      expect(existsSync(join(docsRoot, config.favicon.replace(/^\//, "")))).toBe(true);
    }
  });

  it("references only tracked .md files under docs/ without duplicates across languages", () => {
    expect(allPages.length).toBeGreaterThan(0);
    const seen = new Set<string>();
    for (const page of allPages) {
      expect(page.endsWith(".md"), `${page} must not include .md extension`).toBe(false);
      expect(seen.has(page), `Duplicate page path "${page}" in docs/docs.json`).toBe(false);
      seen.add(page);
      const mdPath = `docs/${page}.md`;
      expect(tracked.has(mdPath), `${mdPath} must be a tracked file under docs/`).toBe(true);
    }
  });

  it("validates every docs.dopusk.dev URL generated by apps/site", () => {
    const urls = [...collectSiteDocsUrls(en), ...collectSiteDocsUrls(ru)];
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      validateDocsUrl(url, configuredPages, tracked);
    }
  });

  it("validates every docs.dopusk.dev URL generated by apps/web", () => {
    expect(WEB_DOCS_URL).toBe(SITE_DOCS_URL);
    const connectorTypes = Object.keys(CONNECTOR_GUIDE_PATHS);
    expect(connectorTypes).toEqual([
      "keycloak",
      "gitlab",
      "google-workspace",
      "github",
      "postgres",
      "kubernetes",
      "ssh-ca",
      "tailscale",
      "headscale",
      "vpn",
    ]);
    for (const locale of ["en", "ru"] as const) {
      validateDocsUrl(systemDocsUrl(locale), configuredPages, tracked);
      for (const connectorType of connectorTypes) {
        validateDocsUrl(systemDocsUrl(locale, connectorType), configuredPages, tracked);
      }
    }
  });

  it("validates any literal https://docs.dopusk.dev URLs in apps/site and apps/web sources", () => {
    const literalUrlRe = /https:\/\/docs\.dopusk\.dev[^\s"'`<>)]*/g;
    const files = [
      ...listSourceFiles(join(repoRoot, "apps/site/src")),
      ...listSourceFiles(join(repoRoot, "apps/web/src")),
    ];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      for (const match of content.matchAll(literalUrlRe)) {
        const raw = match[0];
        // Skip base constant definitions like `export const DOCS_URL = "https://docs.dopusk.dev";`
        if (raw === SITE_DOCS_URL) continue;
        validateDocsUrl(raw, configuredPages, tracked);
      }
    }
  });
});
