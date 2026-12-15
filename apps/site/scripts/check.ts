import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { ja } from "../src/messages/ja.ts";
import { ru } from "../src/messages/ru.ts";
import { zh } from "../src/messages/zh.ts";
import { notFoundLangScript } from "../src/not-found.ts";
import { DOCS_URL, REPO_URL, SITE_URL } from "../src/site.ts";
import { themeScript } from "../src/theme.ts";
import {
  collectDocsPages,
  type DocsValidationContext,
  isIgnoredMintlifyPage,
  isTrackedDocsFile,
  readDocsConfig,
  validateDocsRedirects,
  validateDocsUrl,
} from "./docs-links.ts";

interface Ref {
  page: string;
  url: string;
  resource: boolean;
}

function sha256Base64(text: string): string {
  return createHash("sha256").update(text).digest("base64");
}

const THEME_SCRIPT_HASH = sha256Base64(themeScript);
const NOT_FOUND_LANG_HASH = sha256Base64(notFoundLangScript([ru, zh, ja]));
const REQUIRED_PAGE_SCRIPTS: Record<string, readonly { label: string; hash: string }[]> = {
  "index.html": [{ label: "theme script", hash: THEME_SCRIPT_HASH }],
  "ru/index.html": [{ label: "theme script", hash: THEME_SCRIPT_HASH }],
  "zh/index.html": [{ label: "theme script", hash: THEME_SCRIPT_HASH }],
  "ja/index.html": [{ label: "theme script", hash: THEME_SCRIPT_HASH }],
  "404.html": [
    { label: "theme script", hash: THEME_SCRIPT_HASH },
    { label: "404 language script", hash: NOT_FOUND_LANG_HASH },
  ],
  "ru/404.html": [{ label: "theme script", hash: THEME_SCRIPT_HASH }],
  "zh/404.html": [{ label: "theme script", hash: THEME_SCRIPT_HASH }],
  "ja/404.html": [{ label: "theme script", hash: THEME_SCRIPT_HASH }],
};

const siteDir = resolve(import.meta.dir, "..");
const distDir = join(siteDir, "dist");
/** The demo panel: a separate app with its own scripts and policy, built by `site.yml`. */
const DEMO_DIR = "demo";
const repoRoot = resolve(siteDir, "../..");
const REPO_FILE_RE = new RegExp(`^${REPO_URL}/(blob|tree)/main/([^#?]+)(?:#(.+))?$`);
const RESOURCE_ATTRS: Record<string, string[]> = {
  img: ["src", "srcset"],
  source: ["src", "srcset"],
  iframe: ["src"],
  video: ["src", "poster"],
  audio: ["src"],
  object: ["data"],
  embed: ["src"],
};

function listFiles(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((entry) => {
      const full = join(dir, entry);
      return statSync(full).isDirectory() ? listFiles(full) : [full];
    });
}

function trackedFiles(): Set<string> {
  const proc = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: repoRoot });
  if (proc.exitCode !== 0) throw new Error(`git ls-files failed: ${proc.stderr.toString()}`);
  return new Set(proc.stdout.toString().split("\0").filter(Boolean));
}

/** GitHub heading anchors: lowercase, punctuation dropped, spaces to hyphens. */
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

/** Built file for a site path: `/ru/` → `ru/index.html`. */
function distFile(path: string): string {
  const clean = decodeURIComponent(path.replace(/^\//, ""));
  return clean === "" || clean.endsWith("/") ? `${clean}index.html` : clean;
}

function scriptPath(url: URL): string {
  try {
    return decodeURIComponent(url.pathname.slice(1));
  } catch {
    return "";
  }
}

async function scanPage(
  page: string,
  html: string,
  scriptFiles: ReadonlySet<string>,
): Promise<{ ids: Set<string>; refs: Ref[]; loadedScripts: Set<string>; errors: string[] }> {
  const ids = new Set<string>();
  const refs: Ref[] = [];
  const errors: string[] = [];
  const policies: string[] = [];
  const inlineScripts: string[] = [];
  const loadedScripts = new Set<string>();
  const pageUrl = new URL(`/${page}`, SITE_URL);
  let h1Count = 0;
  let inHead = false;
  let stylesheetSeen = false;
  let inScript = false;
  let scriptBody = "";

  const add = (url: string | null, resource: boolean) => {
    if (url) refs.push({ page, url: url.trim(), resource });
  };
  await new HTMLRewriter()
    .on("head", {
      element(el) {
        inHead = true;
        el.onEndTag(() => {
          inHead = false;
        });
      },
    })
    .on("*", {
      element(el) {
        const id = el.getAttribute("id");
        if (id) ids.add(id);
        const tag = el.tagName.toLowerCase();
        if (tag === "h1") h1Count += 1;
        if (tag === "script") {
          const type = el.getAttribute("type")?.trim().toLowerCase();
          const src = el.getAttribute("src");
          if (src !== null) {
            const url = src.trim() ? URL.parse(src, pageUrl) : null;
            if (url?.username || url?.password) {
              errors.push(`dist/${page}: script src contains username or password`);
            } else if (!url || url.origin !== pageUrl.origin || url.protocol !== pageUrl.protocol) {
              errors.push(`dist/${page}: ${src} loads a script from another site`);
            } else if (/%(?:2f|5c)/i.test(url.pathname)) {
              errors.push(`dist/${page}: script src contains encoded path separators`);
            } else if ((type !== undefined && type !== "module") || el.hasAttribute("nomodule")) {
              errors.push(`dist/${page}: local scripts must be classic scripts or modules`);
            } else {
              const target = scriptPath(url);
              if (!scriptFiles.has(target)) {
                errors.push(
                  `dist/${page}: ${src} must load a built .js file outside /${DEMO_DIR}/`,
                );
              } else {
                loadedScripts.add(target);
              }
              if (policies.length !== 1) {
                errors.push(`dist/${page}: local scripts must load after the CSP`);
              }
            }
            return;
          }
          const jsonLd = type === "application/ld+json";
          if (!jsonLd && (type !== undefined || el.hasAttribute("nomodule"))) {
            errors.push(`dist/${page}: expected an inline head script or JSON-LD`);
          } else {
            if (!jsonLd && (!inHead || policies.length !== 1 || stylesheetSeen)) {
              errors.push(
                `dist/${page}: inline scripts must be in <head> after CSP and before CSS`,
              );
            }
            inScript = true;
            scriptBody = "";
            el.onEndTag(() => {
              inScript = false;
              if (!jsonLd) {
                inlineScripts.push(scriptBody);
                return;
              }
              try {
                const parsed: unknown = JSON.parse(scriptBody);
                if (
                  typeof parsed !== "object" ||
                  parsed === null ||
                  !("@context" in parsed) ||
                  !("@type" in parsed)
                ) {
                  errors.push(`dist/${page}: JSON-LD must define @context and @type`);
                }
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                errors.push(`dist/${page}: invalid JSON-LD (${msg})`);
              }
            });
          }
        }
        if (tag === "img") {
          if (!el.getAttribute("alt")?.trim()) {
            errors.push(`dist/${page}: <img> missing non-empty alt`);
          }
          const w = Number(el.getAttribute("width"));
          const h = Number(el.getAttribute("height"));
          if (!Number.isInteger(w) || w <= 0 || !Number.isInteger(h) || h <= 0) {
            errors.push(`dist/${page}: <img> missing positive integer width/height`);
          }
        }
        if (tag === "a") add(el.getAttribute("href"), false);
        if (tag === "style") stylesheetSeen = true;
        if (tag === "link") {
          const rel = el.getAttribute("rel") ?? "";
          if (/\bstylesheet\b/i.test(rel)) stylesheetSeen = true;
          add(el.getAttribute("href"), !/\b(?:canonical|alternate)\b/.test(rel));
        }
        if (tag === "meta") {
          if (el.getAttribute("http-equiv")?.toLowerCase() === "content-security-policy") {
            if (!inHead) errors.push(`dist/${page}: the CSP must be in <head>`);
            policies.push(el.getAttribute("content") ?? "");
          }
          const key = el.getAttribute("property") ?? el.getAttribute("name") ?? "";
          if (/^(?:og:url|og:image|twitter:image)$/.test(key)) {
            add(el.getAttribute("content"), true);
          }
        }
        for (const attr of RESOURCE_ATTRS[tag] ?? []) {
          const value = el.getAttribute(attr);
          if (!value) continue;
          for (const candidate of attr === "srcset" ? value.split(",") : [value]) {
            add(candidate.trim().split(/\s+/)[0] ?? "", true);
          }
        }
      },
      text(chunk) {
        if (inScript) scriptBody += chunk.text;
      },
    })
    .transform(new Response(html))
    .text();
  if (h1Count !== 1) {
    errors.push(`dist/${page}: expected 1 <h1>, found ${h1Count}`);
  }
  const [policy] = policies;
  const scriptDirectives = policy
    ?.split(";")
    .map((directive) => directive.trim())
    .filter((directive) => /^script-src(?:-elem|-attr)?(?:\s|$)/i.test(directive));
  const [scriptDirective = ""] = scriptDirectives ?? [];
  const [name, ...sources] = scriptDirective.split(/\s+/);
  const hashSources = sources.filter((source) => source !== "'self'");
  const selfCount = sources.length - hashSources.length;
  const validScriptSrc =
    name === "script-src" &&
    selfCount <= 1 &&
    hashSources.every((source) => /^'sha256-[A-Za-z0-9+/]{43}='$/.test(source));
  if (policies.length !== 1 || scriptDirectives?.length !== 1 || !validScriptSrc) {
    errors.push(`dist/${page}: the CSP must allow only SHA-256 script hashes and optional 'self'`);
  } else if (loadedScripts.size > 0 && selfCount === 0) {
    errors.push(`dist/${page}: the CSP must include 'self' when the page loads local scripts`);
  } else if (loadedScripts.size === 0 && selfCount > 0) {
    errors.push(`dist/${page}: the CSP must omit 'self' when the page has no local scripts`);
  }
  if (inlineScripts.length === 0 || inlineScripts.some((script) => !script.trim())) {
    errors.push(`dist/${page}: expected non-empty inline head scripts`);
  } else if (validScriptSrc) {
    const scriptHashes = inlineScripts.map((script) => sha256Base64(script));
    const allowedSet = new Set(hashSources);
    const scriptSet = new Set(scriptHashes);
    if (
      allowedSet.size !== hashSources.length ||
      scriptSet.size !== scriptHashes.length ||
      scriptSet.size !== allowedSet.size ||
      [...scriptSet].some((hash) => !allowedSet.has(`'sha256-${hash}'`))
    ) {
      errors.push(`dist/${page}: CSP hashes do not match the inline head scripts`);
    }
    for (const req of REQUIRED_PAGE_SCRIPTS[page] ?? []) {
      if (!scriptSet.has(req.hash)) {
        errors.push(`dist/${page}: missing the inline ${req.label}`);
      }
    }
  }
  return { ids, refs, loadedScripts, errors };
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * A commit without the demo mode still builds `demo/index.html`, but as the regular panel loading
 * from `/assets/`. Everything the page loads, and the mock worker, has to be a built file under the
 * demo; the entry has to be a script, not a page the server would answer instead.
 */
export async function demoErrors(dist = distDir): Promise<string[]> {
  const page = `${DEMO_DIR}/index.html`;
  if (!isFile(join(dist, page))) {
    return [
      `apps/site/dist/${page} is missing: run \`bun run --cwd apps/web build --mode demo --outDir ../site/dist/${DEMO_DIR}\``,
    ];
  }
  const loads: { url: string; entry: boolean }[] = [];
  await new HTMLRewriter()
    .on("script[src]", {
      element(el) {
        loads.push({
          url: el.getAttribute("src") ?? "",
          entry: el.getAttribute("type") === "module",
        });
      },
    })
    .on("link[href]", {
      element(el) {
        if (/\b(?:stylesheet|modulepreload|icon)\b/.test(el.getAttribute("rel") ?? "")) {
          loads.push({ url: el.getAttribute("href") ?? "", entry: false });
        }
      },
    })
    .transform(new Response(readFileSync(join(dist, page), "utf8")))
    .text();

  const errors: string[] = [];
  if (!loads.some((load) => load.entry)) {
    errors.push(`dist/${page}: no module script, the demo cannot start`);
  }
  for (const { url, entry } of loads) {
    if (!url.startsWith(`/${DEMO_DIR}/`)) {
      errors.push(`dist/${page}: ${url} loads from outside /${DEMO_DIR}/`);
    } else if (entry && !url.endsWith(".js")) {
      errors.push(`dist/${page}: ${url} is the entry but not a .js file`);
    } else if (!isFile(join(dist, decodeURIComponent(url.slice(1))))) {
      errors.push(`dist/${page}: ${url} is not a built file under dist${url}`);
    }
  }
  if (!isFile(join(dist, DEMO_DIR, "mockServiceWorker.js"))) {
    errors.push(
      `dist/${DEMO_DIR}/mockServiceWorker.js is not a built file: the demo has no mock worker`,
    );
  }
  return errors;
}

async function siteCheck(
  dist = distDir,
): Promise<{ errors: string[]; pageCount: number; checked: number }> {
  const errors: string[] = [];
  for (const page of Object.keys(REQUIRED_PAGE_SCRIPTS)) {
    if (!isFile(join(dist, page))) {
      errors.push(`dist/${page} is missing: run \`bun run site:build\` first`);
    }
  }
  if (!existsSync(dist)) {
    return { errors, pageCount: 0, checked: 0 };
  }
  errors.push(...(await demoErrors(dist)));
  const files = listFiles(dist)
    .map((f) => relative(dist, f).replaceAll("\\", "/"))
    .filter((f) => !f.startsWith(`${DEMO_DIR}/`));
  const scriptFiles = new Set(files.filter((file) => file.endsWith(".js")));
  for (const file of files.filter((file) => file.endsWith(".mjs"))) {
    errors.push(`dist/${file}: .mjs files are not permitted outside /${DEMO_DIR}/`);
  }

  const pages = new Map<string, Awaited<ReturnType<typeof scanPage>>>();
  const unloadedScripts = new Set(scriptFiles);
  for (const page of files.filter((f) => f.endsWith(".html"))) {
    const scanned = await scanPage(page, readFileSync(join(dist, page), "utf8"), scriptFiles);
    pages.set(page, scanned);
    errors.push(...scanned.errors);
    for (const file of scanned.loadedScripts) unloadedScripts.delete(file);
  }
  for (const file of unloadedScripts) {
    errors.push(`dist/${file}: JavaScript file is not loaded by any site page`);
  }

  const sitemapPath = join(dist, "sitemap.xml");
  const sitemapRefs = isFile(sitemapPath)
    ? [...readFileSync(sitemapPath, "utf8").matchAll(/(?:<loc>|href=")([^<"]+)/g)].map(
        ([, url = ""]) => ({
          page: "sitemap.xml",
          url,
          resource: false,
        }),
      )
    : [];
  if (!isFile(sitemapPath)) errors.push("dist/sitemap.xml is missing");

  const robotsPath = join(dist, "robots.txt");
  const robotsRefs = isFile(robotsPath)
    ? [...readFileSync(robotsPath, "utf8").matchAll(/^Sitemap:\s*(\S+)/gm)].map(([, url = ""]) => ({
        page: "robots.txt",
        url,
        resource: false,
      }))
    : [];
  if (!isFile(robotsPath)) errors.push("dist/robots.txt is missing");

  const tracked = trackedFiles();
  const fundingUrlsPath = join(dist, ".well-known", "funding-manifest-urls");
  if (!isFile(fundingUrlsPath)) {
    errors.push("dist/.well-known/funding-manifest-urls is missing: add it to apps/site/public");
  } else {
    const lines = readFileSync(fundingUrlsPath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length === 0) {
      errors.push("dist/.well-known/funding-manifest-urls has no funding manifest URLs");
    }
    for (const line of lines) {
      const url = URL.parse(line);
      if (url?.protocol !== "https:" || url.hostname === "") {
        errors.push(`dist/.well-known/funding-manifest-urls: ${line} is not a valid https:// URL`);
        continue;
      }
      const rawPrefix = "/nottoad/dopusk/main/";
      if (
        url.origin === "https://raw.githubusercontent.com" &&
        url.pathname.startsWith(rawPrefix)
      ) {
        const path = url.pathname.slice(rawPrefix.length);
        if (!tracked.has(path)) {
          errors.push(
            `dist/.well-known/funding-manifest-urls: ${line} points to ${path}, which is not a tracked file`,
          );
        }
      }
    }
  }
  const docsConfig = readDocsConfig(repoRoot);
  const docsPageList = collectDocsPages(docsConfig);
  const docsPages = new Set(docsPageList);
  const docsCtx: DocsValidationContext = {
    docsOrigin: DOCS_URL,
    configuredPages: docsPages,
    tracked,
    root: repoRoot,
  };
  for (const page of docsPageList) {
    if (isIgnoredMintlifyPage(page)) {
      errors.push(`docs/docs.json: page "${page}" uses an ignored Mintlify basename`);
    } else if (!isTrackedDocsFile(`docs/${page}.md`, tracked, repoRoot)) {
      errors.push(`docs/docs.json: docs/${page}.md is missing or not tracked`);
    }
  }
  errors.push(...validateDocsRedirects(docsConfig.redirects, docsCtx));
  const trackedDirs = new Set(
    [...tracked].flatMap((f) => f.split("/").map((_, i, parts) => parts.slice(0, i).join("/"))),
  );
  let checked = 0;

  for (const ref of [
    ...[...pages.values()].flatMap((p) => p.refs),
    ...sitemapRefs,
    ...robotsRefs,
  ]) {
    checked += 1;
    const where = `dist/${ref.page}`;
    if (ref.url.startsWith("#")) {
      if (!pages.get(ref.page)?.ids.has(ref.url.slice(1))) {
        errors.push(`${where}: anchor ${ref.url} has no element with that id`);
      }
      continue;
    }

    const own = ref.url.startsWith(`${SITE_URL}/`) ? ref.url.slice(SITE_URL.length) : ref.url;
    if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(own)) {
      if (ref.resource) {
        errors.push(`${where}: ${ref.url} loads a resource from another site`);
        continue;
      }
      const parsedDocsUrl = URL.parse(own);
      if (parsedDocsUrl && parsedDocsUrl.origin === DOCS_URL) {
        const docsError = validateDocsUrl(own, docsCtx);
        if (docsError) {
          errors.push(`${where}: ${ref.url} ${docsError}`);
        }
        continue;
      }
      const repo = own.match(REPO_FILE_RE);
      if (!repo) continue;
      const [, kind, path = "", fragment] = repo;
      if (kind === "blob" ? !tracked.has(path) : !trackedDirs.has(path)) {
        errors.push(
          `${where}: ${ref.url} points to ${path}, which is not a tracked ${kind === "blob" ? "file" : "directory"}`,
        );
      } else if (fragment && path.endsWith(".md")) {
        const anchors = markdownAnchors(readFileSync(join(repoRoot, path), "utf8"));
        if (!anchors.has(fragment)) errors.push(`${where}: ${ref.url} has no heading #${fragment}`);
      }
      continue;
    }

    const [pathPart = "", fragment] = own.split("#");
    const base = ref.page === "sitemap.xml" || ref.page === "robots.txt" ? "" : dirname(ref.page);
    const target = pathPart.startsWith("/")
      ? distFile(pathPart)
      : distFile(join(base, pathPart).replaceAll("\\", "/"));
    if (!existsSync(join(dist, target))) {
      errors.push(`${where}: ${ref.url} points to dist/${target}, which was not built`);
    } else if (fragment && !pages.get(target)?.ids.has(fragment)) {
      errors.push(`${where}: ${ref.url} has no element with id ${fragment}`);
    }
  }

  return { errors, pageCount: pages.size, checked };
}

export async function siteErrors(dist = distDir): Promise<string[]> {
  return (await siteCheck(dist)).errors;
}

async function main(): Promise<string[]> {
  const { errors, pageCount, checked } = await siteCheck();
  if (errors.length === 0) {
    console.log(
      `site:check: ${pageCount} page CSP hashes and ${checked} links and resources checked`,
    );
  }
  return errors;
}

if (import.meta.main) {
  const errors = await main();
  for (const error of errors) console.error(error);
  if (errors.length > 0) process.exit(1);
}
