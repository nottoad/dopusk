import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import {
  collectDocsPages,
  type DocsConfig,
  type DocsValidationContext,
  isIgnoredMintlifyPage,
  isTrackedDocsFile,
  mintlifyAnchors,
  resolveDocsPage,
  validateDocsRedirects,
  validateDocsUrl as validateMintlifyDocsUrl,
} from "../apps/site/scripts/docs-links";
import { en } from "../apps/site/src/messages/en";
import { ja } from "../apps/site/src/messages/ja";
import { ru } from "../apps/site/src/messages/ru";
import type { Messages } from "../apps/site/src/messages/types";
import { zh } from "../apps/site/src/messages/zh";
import { docsUrl, DOCS_URL as SITE_DOCS_URL } from "../apps/site/src/site";
import {
  CONNECTOR_GUIDE_PATHS,
  systemDocsUrl,
  DOCS_URL as WEB_DOCS_URL,
} from "../apps/web/src/lib/docs";

const repoRoot = resolve(import.meta.dir, "..");
const docsRoot = join(repoRoot, "docs");
const docsConfigPath = join(docsRoot, "docs.json");

function trackedDocsFiles(): Set<string> {
  const proc = Bun.spawnSync(["git", "ls-files", "-z", "docs/"], { cwd: repoRoot });
  if (proc.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${proc.stderr.toString()}`);
  }
  return new Set(proc.stdout.toString("utf8").split("\0").filter(Boolean));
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

function findMdxSafetyIssues(filePath: string, markdown: string): string[] {
  const issues: string[] = [];
  let openFence: { char: string; len: number } | null = null;
  const lines = markdown.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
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

    if (/^\s*\|.*\|/.test(line)) {
      for (const match of line.matchAll(/`[^`]+`/g)) {
        if (/(?<!\\)\|/.test(match[0])) {
          issues.push(`${filePath}:${i + 1}: unescaped "|" inside inline code in table row`);
        }
      }
    }
    const stripped = line.replace(/`[^`]*`/g, "");
    if (/<(?![A-Za-z/!])/.test(stripped)) {
      issues.push(`${filePath}:${i + 1}: bare "<" outside code span or tag`);
    }
    if (/<!--/.test(stripped)) {
      issues.push(`${filePath}:${i + 1}: HTML comment "<!--" is invalid in MDX`);
    }
  }
  return issues;
}

function stripCodeSpans(line: string): string {
  return line.replace(/`[^`]*`/g, "");
}

function findReleaseNoteLinks(markdown: string): Array<{ line: number; target: string }> {
  const links: Array<{ line: number; target: string }> = [];
  let openFence: { char: string; len: number } | null = null;
  const lines = markdown.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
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

    const stripped = stripCodeSpans(line);
    for (const match of stripped.matchAll(/(!?)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      if (match[1] === "!") continue;
      if (match[2]) links.push({ line: i + 1, target: match[2] });
    }
  }
  return links;
}

function validateDocsUrl(rawUrl: string, ctx: DocsValidationContext): void {
  const err = validateMintlifyDocsUrl(rawUrl, ctx);
  expect(err, `${rawUrl}: ${err ?? ""}`).toBeNull();
}

describe("docs/docs.json Mintlify configuration and documentation links", () => {
  const config = JSON.parse(readFileSync(docsConfigPath, "utf8")) as DocsConfig;
  const tracked = trackedDocsFiles();
  const languages = config.navigation?.languages ?? [];

  const allPages = collectDocsPages(config);
  const configuredPages = new Set(allPages);
  const docsCtx: DocsValidationContext = {
    docsOrigin: SITE_DOCS_URL,
    configuredPages,
    tracked,
    root: repoRoot,
  };

  it("defines valid Mintlify top-level metadata and existing brand assets", () => {
    expect(config.$schema).toBe("https://mintlify.com/docs.json");
    expect(config.name).toBe("dopusk");
    expect(typeof config.theme).toBe("string");
    expect(config.colors?.primary).toMatch(/^#[0-9a-fA-F]{6}$/);
    expect(languages.map((l) => l.language)).toEqual(["en", "ru", "zh", "ja"]);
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

  it("references only tracked non-ignored .md files under docs/ without duplicates", () => {
    expect(allPages.length).toBeGreaterThan(0);
    const seen = new Set<string>();
    for (const page of allPages) {
      expect(page.endsWith(".md"), `${page} must not include .md extension`).toBe(false);
      expect(
        isIgnoredMintlifyPage(page),
        `${page} uses a Mintlify-ignored basename (README/LICENSE/CONTRIBUTING/CONTRIBUTE)`,
      ).toBe(false);
      expect(seen.has(page), `Duplicate page path "${page}" in docs/docs.json`).toBe(false);
      seen.add(page);
      const mdPath = `docs/${page}.md`;
      expect(
        isTrackedDocsFile(mdPath, tracked, repoRoot),
        `${mdPath} must be a tracked readable file or symlink under docs/`,
      ).toBe(true);
    }
  });

  it("validates docs.json redirects when configured", () => {
    expect(validateDocsRedirects(config.redirects, docsCtx)).toEqual([]);
  });

  it("passes MDX safety checks for table pipes and bare < operators on all docs.json pages", () => {
    const issues: string[] = [];
    for (const page of allPages) {
      const mdPath = `docs/${page}.md`;
      issues.push(...findMdxSafetyIssues(mdPath, readFileSync(join(repoRoot, mdPath), "utf8")));
    }
    expect(issues).toEqual([]);
  });

  it("validates every relative link and anchor in docs/releases/*.md", () => {
    const releasesDir = join(docsRoot, "releases");
    const files = readdirSync(releasesDir)
      .filter((name) => name.endsWith(".md"))
      .sort();
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const relPath = `docs/releases/${file}`;
      const content = readFileSync(join(releasesDir, file), "utf8");
      const ownAnchors = mintlifyAnchors(content);
      const links = findReleaseNoteLinks(content);

      for (const { line, target } of links) {
        expect(
          /^https?:\/\/github\.com\/nottoad\/dopusk\/(?:blob|tree)\//i.test(target),
          `${relPath}:${line}: forbidden GitHub blob/tree link ${target}`,
        ).toBe(false);

        if (/^https?:\/\//.test(target)) continue;

        if (target.startsWith("#")) {
          const fragment = decodeURIComponent(target.slice(1));
          expect(
            fragment.length > 0 && ownAnchors.has(fragment),
            `${relPath}:${line}: missing same-page heading ${target}`,
          ).toBe(true);
          continue;
        }

        expect(
          target.startsWith("./") || target.startsWith("../"),
          `${relPath}:${line}: relative link must start with ./ or ../: ${target}`,
        ).toBe(true);

        const hashIdx = target.indexOf("#");
        const rawPath = hashIdx === -1 ? target : target.slice(0, hashIdx);
        const hash = hashIdx === -1 ? "" : target.slice(hashIdx);
        expect(
          rawPath.endsWith(".md"),
          `${relPath}:${line}: link must target a .md docs page: ${target}`,
        ).toBe(true);

        const normalized = posix.normalize(`releases/${rawPath}`);
        expect(
          normalized !== "." && normalized !== ".." && !normalized.startsWith("../"),
          `${relPath}:${line}: link escapes docs/: ${target}`,
        ).toBe(true);

        const page = normalized.slice(0, -3);
        const urlPath =
          page === "index" ? "/" : page.endsWith("/index") ? `/${page.slice(0, -6)}/` : `/${page}`;
        validateDocsUrl(`${SITE_DOCS_URL}${urlPath}${hash}`, docsCtx);
      }
    }
  });

  it("validates every docs.dopusk.dev URL generated by apps/site", () => {
    const urls = [
      ...collectSiteDocsUrls(en),
      ...collectSiteDocsUrls(ru),
      ...collectSiteDocsUrls(zh),
      ...collectSiteDocsUrls(ja),
    ];
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      validateDocsUrl(url, docsCtx);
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
      validateDocsUrl(systemDocsUrl(locale), docsCtx);
      for (const connectorType of connectorTypes) {
        validateDocsUrl(systemDocsUrl(locale, connectorType), docsCtx);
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
        validateDocsUrl(raw, docsCtx);
      }
    }
  });

  it("generates Mintlify anchors and rejects ignored basenames and broken redirects", () => {
    const anchors = mintlifyAnchors(`
## Documentation site (docs.dopusk.dev)
## Сайт документации (docs.dopusk.dev)
## Custom Anchor {#my-custom-id}
## Repeat
## Repeat
\`\`\`sh
# not-a-heading
\`\`\`
`);
    expect(anchors.has("documentation-site-docs-dopusk-dev")).toBe(true);
    expect(anchors.has("documentation-site-docsdopuskdev")).toBe(false);
    expect(anchors.has("сайт-документации-docs-dopusk-dev")).toBe(true);
    expect(anchors.has("my-custom-id")).toBe(true);
    expect(anchors.has("repeat")).toBe(true);
    expect(anchors.has("repeat-2")).toBe(true);
    expect(anchors.has("not-a-heading")).toBe(false);

    expect(isIgnoredMintlifyPage("README")).toBe(true);
    expect(isIgnoredMintlifyPage("ru/readme")).toBe(true);
    expect(isIgnoredMintlifyPage("LICENSE")).toBe(true);
    expect(isIgnoredMintlifyPage("CONTRIBUTING")).toBe(true);
    expect(isIgnoredMintlifyPage("CONTRIBUTE")).toBe(true);
    expect(isIgnoredMintlifyPage("ru/index")).toBe(false);

    expect(resolveDocsPage("/", configuredPages)).toBe("index");
    expect(resolveDocsPage("/ru", configuredPages)).toBe("ru/index");
    expect(resolveDocsPage("/runbooks/", configuredPages)).toBe("runbooks/index");
    expect(resolveDocsPage("/README", configuredPages)).toBeNull();
    expect(resolveDocsPage("/%ZZ", configuredPages)).toBeNull();

    expect(
      validateDocsRedirects(
        [
          { source: "/", destination: "/README" },
          { source: "/old", destination: "/RELEASING#documentation-site-docsdopuskdev" },
        ],
        docsCtx,
      ).length,
    ).toBe(2);
  });
});
