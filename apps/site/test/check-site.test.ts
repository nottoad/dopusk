import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { siteErrors } from "../scripts/check.ts";
import { ja } from "../src/messages/ja.ts";
import { ru } from "../src/messages/ru.ts";
import { zh } from "../src/messages/zh.ts";
import { notFoundLangScript } from "../src/not-found.ts";
import { themeScript } from "../src/theme.ts";

let dist: string;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("base64");
}

function write(path: string, content = ""): void {
  mkdirSync(dirname(join(dist, path)), { recursive: true });
  writeFileSync(join(dist, path), content);
}

function pageHtml(title: string, scripts: readonly string[], extraHead = "", body = ""): string {
  const hashes = scripts.map((s) => `'sha256-${sha256(s)}'`).join(" ");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${hashes}; style-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'">${scripts.map((s) => `<script>${s}</script>`).join("")}<title>${title}</title>${extraHead}<link rel="stylesheet" href="/assets/site.css"></head><body><h1>${title}</h1>${body}</body></html>`;
}

function buildSite(): void {
  const langScript = notFoundLangScript([ru, zh, ja]);
  write("assets/site.css");
  write(
    "index.html",
    pageHtml(
      "dopusk",
      [themeScript],
      "",
      '<a href="/ru/">RU</a><a href="/zh/">ZH</a><a href="/ja/">JA</a>',
    ),
  );
  write(
    "ru/index.html",
    pageHtml(
      "dopusk RU",
      [themeScript],
      "",
      '<a href="/">EN</a><a href="/zh/">ZH</a><a href="/ja/">JA</a>',
    ),
  );
  write(
    "zh/index.html",
    pageHtml(
      "dopusk ZH",
      [themeScript],
      "",
      '<a href="/">EN</a><a href="/ru/">RU</a><a href="/ja/">JA</a>',
    ),
  );
  write(
    "ja/index.html",
    pageHtml(
      "dopusk JA",
      [themeScript],
      "",
      '<a href="/">EN</a><a href="/ru/">RU</a><a href="/zh/">ZH</a>',
    ),
  );
  write(
    "404.html",
    pageHtml(
      "404",
      [themeScript, langScript],
      "",
      '<a href="/ru/404.html">RU</a><a href="/zh/404.html">ZH</a><a href="/ja/404.html">JA</a>',
    ),
  );
  write("ru/404.html", pageHtml("404 RU", [themeScript], "", '<a href="/ru/">Home</a>'));
  write("zh/404.html", pageHtml("404 ZH", [themeScript], "", '<a href="/zh/">Home</a>'));
  write("ja/404.html", pageHtml("404 JA", [themeScript], "", '<a href="/ja/">Home</a>'));
  write(
    "sitemap.xml",
    '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://dopusk.dev/</loc></url><url><loc>https://dopusk.dev/ru/</loc></url><url><loc>https://dopusk.dev/zh/</loc></url><url><loc>https://dopusk.dev/ja/</loc></url></urlset>',
  );
  write("robots.txt", "Sitemap: https://dopusk.dev/sitemap.xml\n");
  write(
    ".well-known/funding-manifest-urls",
    "https://raw.githubusercontent.com/nottoad/dopusk/main/funding.json\n",
  );
  write(
    "demo/index.html",
    '<!doctype html><html><head><script type="module" src="/demo/assets/index.js"></script></head><body></body></html>',
  );
  write("demo/assets/index.js", "export {};");
  write("demo/mockServiceWorker.js", "self.addEventListener('fetch', () => {});");
}

beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), "dopusk-site-check-"));
});

afterEach(() => {
  rmSync(dist, { recursive: true, force: true });
});

describe("site:check required pages and CSP scripts", () => {
  it("accepts a build with all eight pages and matching CSP script hashes", async () => {
    buildSite();
    expect(await siteErrors(dist)).toEqual([]);
  });

  for (const required of [
    "index.html",
    "ru/index.html",
    "zh/index.html",
    "ja/index.html",
    "404.html",
    "ru/404.html",
    "zh/404.html",
    "ja/404.html",
  ]) {
    it(`rejects a build missing ${required}`, async () => {
      buildSite();
      rmSync(join(dist, required));
      const errors = await siteErrors(dist);
      expect(errors).toContain(`dist/${required} is missing: run \`bun run site:build\` first`);
    });
  }

  it("rejects root 404.html without the browser language detection script", async () => {
    buildSite();
    write(
      "404.html",
      pageHtml(
        "404",
        [themeScript],
        "",
        '<a href="/ru/404.html">RU</a><a href="/zh/404.html">ZH</a><a href="/ja/404.html">JA</a>',
      ),
    );
    expect(await siteErrors(dist)).toEqual([
      "dist/404.html: missing the inline 404 language script",
    ]);
  });

  for (const page of [
    "index.html",
    "ru/index.html",
    "zh/index.html",
    "ja/index.html",
    "ru/404.html",
    "zh/404.html",
    "ja/404.html",
  ]) {
    it(`rejects ${page} when the inline theme script is replaced`, async () => {
      buildSite();
      const other = "(() => { document.documentElement.dataset.other = '1'; })();";
      const body = page === "index.html" ? '<a href="/ru/">RU</a>' : '<a href="/">EN</a>';
      write(page, pageHtml("page", [other], "", body));
      expect(await siteErrors(dist)).toEqual([`dist/${page}: missing the inline theme script`]);
    });
  }

  it("rejects a corrupted CSP script hash on 404.html, ru/404.html, zh/404.html, and ja/404.html", async () => {
    buildSite();
    const langScript = notFoundLangScript([ru, zh, ja]);
    const badHash = (h: string) => `${h[0] === "A" ? "B" : "A"}${h.slice(1)}`;
    const root404 = pageHtml(
      "404",
      [themeScript, langScript],
      "",
      '<a href="/ru/404.html">RU</a><a href="/zh/404.html">ZH</a><a href="/ja/404.html">JA</a>',
    ).replace(sha256(langScript), badHash(sha256(langScript)));
    write("404.html", root404);
    const ru404 = pageHtml("404 RU", [themeScript], "", '<a href="/ru/">Home</a>').replace(
      sha256(themeScript),
      badHash(sha256(themeScript)),
    );
    write("ru/404.html", ru404);
    const zh404 = pageHtml("404 ZH", [themeScript], "", '<a href="/zh/">Home</a>').replace(
      sha256(themeScript),
      badHash(sha256(themeScript)),
    );
    write("zh/404.html", zh404);
    const ja404 = pageHtml("404 JA", [themeScript], "", '<a href="/ja/">Home</a>').replace(
      sha256(themeScript),
      badHash(sha256(themeScript)),
    );
    write("ja/404.html", ja404);
    expect(await siteErrors(dist)).toEqual([
      "dist/404.html: CSP hashes do not match the inline head scripts",
      "dist/ja/404.html: CSP hashes do not match the inline head scripts",
      "dist/ru/404.html: CSP hashes do not match the inline head scripts",
      "dist/zh/404.html: CSP hashes do not match the inline head scripts",
    ]);
  });

  it("accepts multiple inline scripts and a local module with a matching page CSP", async () => {
    buildSite();
    write("assets/page café.js", "export {};");
    write(
      "ru/index.html",
      pageHtml("dopusk RU", [themeScript, "console.log(1);", "console.log(2);"])
        .replace("script-src ", "script-src 'self' ")
        .replace(
          "</body>",
          '<script type="module" src="../assets/page%20caf%C3%A9.js?v=1"></script></body>',
        ),
    );
    expect(await siteErrors(dist)).toEqual([]);
  });

  it("rejects an inline script without a CSP hash", async () => {
    buildSite();
    write(
      "index.html",
      pageHtml("dopusk", [themeScript]).replace(
        "</script>",
        "</script><script>console.log(1);</script>",
      ),
    );
    expect(await siteErrors(dist)).toEqual([
      "dist/index.html: CSP hashes do not match the inline head scripts",
    ]);
  });

  it("rejects a CSP hash without an inline script", async () => {
    buildSite();
    write(
      "index.html",
      pageHtml("dopusk", [themeScript, "console.log(1);"]).replace(
        "<script>console.log(1);</script>",
        "",
      ),
    );
    expect(await siteErrors(dist)).toEqual([
      "dist/index.html: CSP hashes do not match the inline head scripts",
    ]);
  });

  it("rejects a script src on another origin, even with 'self' in the CSP", async () => {
    buildSite();
    write(
      "index.html",
      pageHtml("dopusk", [themeScript])
        .replace("script-src ", "script-src 'self' ")
        .replace("</body>", '<script src="https://example.invalid/page.js"></script></body>'),
    );
    expect(await siteErrors(dist)).toContain(
      "dist/index.html: https://example.invalid/page.js loads a script from another site",
    );
  });

  it("requires 'self' on the page loading a local script", async () => {
    buildSite();
    write("page.js", "console.log(1);");
    write("index.html", pageHtml("dopusk", [themeScript], '<script src="/page.js"></script>'));
    expect(await siteErrors(dist)).toEqual([
      "dist/index.html: the CSP must include 'self' when the page loads local scripts",
    ]);
  });

  const scriptUrl = "https://dopusk.dev/assets/page.js";
  const withUsername = new URL(scriptUrl);
  withUsername.username = "reader";
  const withPassword = new URL(scriptUrl);
  withPassword.password = "fixture";

  for (const [label, src, reason] of [
    ["a username", withUsername.href, "username or password"],
    ["a password", withPassword.href, "username or password"],
    ["an encoded slash", "/assets%2fpage.js", "encoded path separators"],
    ["an encoded backslash", "/assets%5Cpage.js", "encoded path separators"],
  ]) {
    it(`rejects a local script URL with ${label}`, async () => {
      buildSite();
      write("assets/page.js", "export {};");
      write(
        "index.html",
        pageHtml("dopusk", [themeScript], `<script src="${src}"></script>`).replace(
          "script-src ",
          "script-src 'self' ",
        ),
      );
      expect(await siteErrors(dist)).toContain(`dist/index.html: script src contains ${reason}`);
    });
  }

  it("rejects unused 'self' even when another page loads a local script", async () => {
    buildSite();
    write("page.js", "console.log(1);");
    write(
      "index.html",
      pageHtml("dopusk", [themeScript], '<script src="/page.js"></script>').replace(
        "script-src ",
        "script-src 'self' ",
      ),
    );
    write(
      "ru/index.html",
      pageHtml("dopusk RU", [themeScript]).replace("script-src ", "script-src 'self' "),
    );
    expect(await siteErrors(dist)).toEqual([
      "dist/ru/index.html: the CSP must omit 'self' when the page has no local scripts",
    ]);
  });

  it("rejects stray external JavaScript files outside /demo/", async () => {
    buildSite();
    write("stray.js", "console.log(1);");
    write("index.html", pageHtml("dopusk", [themeScript], "", '<a href="/stray.js">JS</a>'));
    expect(await siteErrors(dist)).toEqual([
      "dist/stray.js: JavaScript file is not loaded by any site page",
    ]);
  });

  it("accepts valid docs.dopusk.dev root, directory index, and Mintlify dot-hyphen anchors", async () => {
    buildSite();
    write(
      "index.html",
      pageHtml(
        "dopusk",
        [themeScript],
        "",
        '<a href="https://docs.dopusk.dev/">Home</a><a href="https://docs.dopusk.dev/runbooks">Runbooks</a><a href="https://docs.dopusk.dev/RELEASING#documentation-site-docs-dopusk-dev">Release</a>',
      ),
    );
    expect(await siteErrors(dist)).toEqual([]);
  });

  it("rejects a missing docs.dopusk.dev page or ignored README route", async () => {
    buildSite();
    write(
      "index.html",
      pageHtml(
        "dopusk",
        [themeScript],
        "",
        '<a href="https://docs.dopusk.dev/NONEXISTENT">Missing</a><a href="https://docs.dopusk.dev/runbooks/README">Ignored</a>',
      ),
    );
    const errors = await siteErrors(dist);
    expect(errors).toContain(
      "dist/index.html: https://docs.dopusk.dev/NONEXISTENT points to /NONEXISTENT, which is not in docs/docs.json",
    );
    expect(errors).toContain(
      "dist/index.html: https://docs.dopusk.dev/runbooks/README points to /runbooks/README, which is not in docs/docs.json",
    );
  });

  it("rejects a broken Mintlify anchor on docs.dopusk.dev (including stripped dots)", async () => {
    buildSite();
    write(
      "index.html",
      pageHtml(
        "dopusk",
        [themeScript],
        "",
        '<a href="https://docs.dopusk.dev/RELEASING#documentation-site-docsdopuskdev">Old GitHub slug</a>',
      ),
    );
    expect(await siteErrors(dist)).toEqual([
      "dist/index.html: https://docs.dopusk.dev/RELEASING#documentation-site-docsdopuskdev has no heading #documentation-site-docsdopuskdev",
    ]);
  });

  it("rejects docs.dopusk.dev URLs with unexpected query strings or empty trailing #", async () => {
    buildSite();
    write(
      "index.html",
      pageHtml(
        "dopusk",
        [themeScript],
        "",
        '<a href="https://docs.dopusk.dev/NONEXISTENT?x=1">Query</a><a href="https://docs.dopusk.dev/INSTALL#">Empty hash</a>',
      ),
    );
    expect(await siteErrors(dist)).toEqual([
      "dist/index.html: https://docs.dopusk.dev/NONEXISTENT?x=1 must not contain a query string",
      "dist/index.html: https://docs.dopusk.dev/INSTALL# has an empty fragment #",
    ]);
  });

  it("rejects a build missing .well-known/funding-manifest-urls", async () => {
    buildSite();
    rmSync(join(dist, ".well-known/funding-manifest-urls"));
    expect(await siteErrors(dist)).toContain(
      "dist/.well-known/funding-manifest-urls is missing: add it to apps/site/public",
    );
  });

  it("rejects an empty .well-known/funding-manifest-urls", async () => {
    buildSite();
    write(".well-known/funding-manifest-urls", "\n   \n");
    expect(await siteErrors(dist)).toContain(
      "dist/.well-known/funding-manifest-urls has no funding manifest URLs",
    );
  });

  it("rejects a non-HTTPS URL in .well-known/funding-manifest-urls", async () => {
    buildSite();
    write(".well-known/funding-manifest-urls", "http://example.invalid/funding.json\n");
    expect(await siteErrors(dist)).toContain(
      "dist/.well-known/funding-manifest-urls: http://example.invalid/funding.json is not a valid https:// URL",
    );
  });

  it("rejects a raw.githubusercontent.com URL pointing to an untracked file", async () => {
    buildSite();
    const url = "https://raw.githubusercontent.com/nottoad/dopusk/main/funding-missing.json";
    write(".well-known/funding-manifest-urls", `${url}\n`);
    expect(await siteErrors(dist)).toContain(
      `dist/.well-known/funding-manifest-urls: ${url} points to funding-missing.json, which is not a tracked file`,
    );
  });
});
