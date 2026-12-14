import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkLayers } from "./check-layers";

const tempDirs: string[] = [];

function makeTempTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "dopusk-layers-test-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

function pkgJson(
  name: string,
  opts: {
    deps?: Record<string, string>;
    devDeps?: Record<string, string>;
    exports?: Record<string, string>;
  } = {},
): string {
  return JSON.stringify(
    {
      name,
      version: "0.0.0",
      private: true,
      license: "Apache-2.0",
      type: "module",
      exports: opts.exports ?? { ".": "./src/index.ts" },
      ...(opts.deps ? { dependencies: opts.deps } : {}),
      ...(opts.devDeps ? { devDependencies: opts.devDeps } : {}),
    },
    null,
    2,
  );
}

function baseCleanFiles(): Record<string, string> {
  return {
    "packages/config/package.json": pkgJson("@dopusk/config"),
    "packages/config/src/index.ts":
      "export function readEnv() { return process.env.PORT ?? Bun.env.PORT; }\n",
    "packages/contract/package.json": pkgJson("@dopusk/contract", {
      deps: { elysia: "catalog:" },
    }),
    "packages/contract/src/index.ts": 'import { Elysia } from "elysia";\nexport { Elysia };\n',
    "packages/db/package.json": pkgJson("@dopusk/db", {
      deps: { "@dopusk/config": "workspace:*" },
      devDeps: { "@dopusk/testing": "workspace:*" },
    }),
    "packages/db/src/index.ts": 'export * from "@dopusk/config";\n',
    "packages/db/test/db.test.ts":
      'import { startPostgres } from "@dopusk/testing";\nvoid startPostgres;\n',
    "packages/core/package.json": pkgJson("@dopusk/core", {
      deps: { "@dopusk/db": "workspace:*" },
    }),
    "packages/core/src/index.ts":
      'import type { ReadStream } from "node:fs";\nimport "@dopusk/connector-keycloak/schema";\nexport type { ReadStream };\n',
    "packages/connector-keycloak/package.json": pkgJson("@dopusk/connector-keycloak", {
      exports: { ".": "./src/index.ts", "./schema": "./src/schema.ts" },
    }),
    "packages/connector-keycloak/src/index.ts": "export {};\n",
    "packages/connector-keycloak/src/schema.ts": "export const schema = {};\n",
    "packages/testing/package.json": pkgJson("@dopusk/testing"),
    "packages/testing/src/index.ts": "export function startPostgres() { return null; }\n",
    "apps/api/package.json": pkgJson("@dopusk/api", {
      deps: {
        "@dopusk/config": "workspace:*",
        "@dopusk/contract": "workspace:*",
        "@dopusk/core": "workspace:*",
        elysia: "catalog:",
      },
    }),
    "apps/api/src/index.ts":
      'import { Elysia } from "elysia";\nimport "@dopusk/connector-keycloak/schema";\nexport { Elysia };\n',
    "apps/api/src/main.ts":
      'import { readEnv } from "@dopusk/config";\nvoid process.env;\nvoid readEnv;\n',
    "apps/cli/package.json": pkgJson("@dopusk/cli", {
      deps: { "@dopusk/config": "workspace:*" },
    }),
    "apps/cli/src/index.ts": "export {};\n",
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("check-layers", () => {
  it("passes on a clean workspace tree", () => {
    const dir = makeTempTree(baseCleanFiles());
    expect(checkLayers(dir)).toEqual([]);
  });

  it("fails on a bad upward layer import and app-to-app import", () => {
    const files = baseCleanFiles();
    files["packages/db/src/index.ts"] = 'import "@dopusk/core";\n';
    files["apps/cli/src/index.ts"] = 'import "@dopusk/api";\n';
    const dir = makeTempTree(files);

    const errors = checkLayers(dir);
    expect(errors.some((e) => e.includes("disallowed layer import @dopusk/db"))).toBe(true);
    expect(errors.some((e) => e.includes("apps may not import apps"))).toBe(true);
  });

  it("fails on dependency cycles and reports the cycle path", () => {
    const files = baseCleanFiles();
    files["packages/db/src/index.ts"] = 'import "@dopusk/core";\n';
    files["packages/core/src/index.ts"] = 'import "@dopusk/db";\n';
    const dir = makeTempTree(files);

    const errors = checkLayers(dir);
    expect(
      errors.some((e) =>
        e.includes("dependency cycle detected: @dopusk/core -> @dopusk/db -> @dopusk/core"),
      ),
    ).toBe(true);
  });

  it("fails on deep imports past package exports and non-schema connector imports", () => {
    const files = baseCleanFiles();
    files["packages/core/src/index.ts"] =
      'import "@dopusk/db/src/index";\nimport "@dopusk/connector-keycloak";\n';
    files["apps/api/src/index.ts"] = 'import "@dopusk/connector-keycloak";\n';
    const dir = makeTempTree(files);

    const errors = checkLayers(dir);
    expect(errors.some((e) => e.includes('deep import "@dopusk/db/src/index"'))).toBe(true);
    expect(
      errors.some((e) =>
        e.includes("@dopusk/core may import only @dopusk/connector-keycloak/schema"),
      ),
    ).toBe(true);
    expect(
      errors.some((e) =>
        e.includes("@dopusk/api may import only @dopusk/connector-keycloak/schema"),
      ),
    ).toBe(true);
  });

  it("fails on a deep import in Astro frontmatter", () => {
    const files = baseCleanFiles();
    files["apps/cli/src/Page.astro"] = [
      "---",
      'import "@dopusk/config/src/index";',
      "---",
      "<h1>Page</h1>",
    ].join("\r\n");

    expect(checkLayers(makeTempTree(files))).toEqual([
      'apps/cli/src/Page.astro: deep import "@dopusk/config/src/index" past package exports is forbidden',
    ]);
  });

  it("only scans the Astro frontmatter for imports", () => {
    const files = baseCleanFiles();
    files["apps/cli/src/Page.astro"] = [
      "---",
      'import "@dopusk/config";',
      "---",
      '<pre>import "@dopusk/config/src/index";</pre>',
    ].join("\n");
    files["apps/cli/src/Example.astro"] = [
      "<pre>",
      "---",
      'import "@dopusk/config/src/index";',
      "---",
      "</pre>",
    ].join("\n");

    expect(checkLayers(makeTempTree(files))).toEqual([]);
  });

  it("finds a deep import on the same line as the Astro fences", () => {
    const files = baseCleanFiles();
    files["apps/cli/src/Page.astro"] = '--- import "@dopusk/config/src/index"; ---<h1>Page</h1>';

    expect(checkLayers(makeTempTree(files))).toEqual([
      'apps/cli/src/Page.astro: deep import "@dopusk/config/src/index" past package exports is forbidden',
    ]);
  });

  for (const [context, code] of [
    ["a block comment", ["/*", "---", "*/"]],
    ["a nested template literal", ["const sample = `outer ${`", "---", "`}", "---", "`;"]],
  ] as const) {
    it(`finds Astro imports after a frontmatter delimiter inside ${context}`, () => {
      const files = baseCleanFiles();
      files["apps/cli/src/Page.astro"] = [
        "---",
        ...code,
        'import "@dopusk/config/src/index";',
        "---",
        "<h1>Page</h1>",
      ].join("\n");

      expect(checkLayers(makeTempTree(files))).toEqual([
        'apps/cli/src/Page.astro: deep import "@dopusk/config/src/index" past package exports is forbidden',
      ]);
    });
  }

  it("reports an unterminated Astro frontmatter block", () => {
    const files = baseCleanFiles();
    files["apps/cli/src/Page.astro"] = ["---", 'import "@dopusk/config";'].join("\n");

    expect(checkLayers(makeTempTree(files))).toEqual([
      "apps/cli/src/Page.astro: unterminated Astro frontmatter",
    ]);
  });

  const deepImport = 'import "@dopusk/config/src/index";';
  const deepImportError =
    ': deep import "@dopusk/config/src/index" past package exports is forbidden';
  const envReadError =
    ": process.env and Bun.env are allowed only in packages/config and apps/*/src/main.ts";

  it.each([
    ["a regex containing the fence", `const pattern = /---/;\n${deepImport}`, deepImportError],
    ["a regex with flags", `const pattern = /^---$/gm;\n${deepImport}`, deepImportError],
    [
      "a slash in a regex character class",
      `const pattern = /[/]---/;\n${deepImport}`,
      deepImportError,
    ],
    ["an environment read", "const pattern = /---/;\nconst flag = process.env.FLAG;", envReadError],
    [
      "a Biome diagnostic",
      "const pattern = /---/;\n// biome-ignore lint/suspicious/noExplicitAny",
      ':3: biome-ignore must include ": <reason>"',
    ],
    ["regex quotes", `const pattern = /'/;\n${deepImport}\nconst other = /'/;`, deepImportError],
    [
      "escaped slashes on the import line",
      String.raw`const pattern = /http:\/\//; ${deepImport}`,
      deepImportError,
    ],
  ])("checks Astro frontmatter with %s", (_label, code, diagnostic) => {
    const files = baseCleanFiles();
    files["apps/cli/src/Page.astro"] = `---\n${code}\n---\n<h1>Page</h1>`;
    expect(checkLayers(makeTempTree(files))).toEqual([`apps/cli/src/Page.astro${diagnostic}`]);
  });

  it.each([
    ['function inline(text: string) { return text.replace(/`([^`]+)`/g, "<code>$1</code>"); }'],
    [
      String.raw`function stripInlineStyle(svg: string) { return svg.replace(/\s+style="[^"]*"/g, ""); }`,
    ],
    ["const pattern = /[/*]/;"],
    [`const value = \`\${ /{/ }\`;`],
    [`const value = \`\${total / divisor} \${/---/.test(text)}\`;`],
  ])("accepts Astro frontmatter with %s", (code) => {
    const files = baseCleanFiles();
    files["apps/cli/src/Page.astro"] = `---\n${code}\n---\n<h1>Page</h1>`;
    expect(checkLayers(makeTempTree(files))).toEqual([]);
  });

  it("finds frontmatter after leading text before any Astro markup", () => {
    const files = baseCleanFiles();
    files["apps/cli/src/Page.astro"] = 'Leading text\n---\nimport "@dopusk/config/src/index";\n---';
    expect(checkLayers(makeTempTree(files))).toEqual([
      'apps/cli/src/Page.astro: deep import "@dopusk/config/src/index" past package exports is forbidden',
    ]);
  });

  it.each([
    ["a non-null assertion before an import", `const a = x! / 2; ${deepImport}`, deepImportError],
    ["a non-null assertion", "const a = props.count! / Number(process.env.PORT);", envReadError],
    [
      "a non-null assertion and two divisions",
      "const a = props.count! / Number(process.env.PORT) / 2;",
      envReadError,
    ],
    ["a postfix increment", `let x = 1; const y = x++ / 2; ${deepImport}`, deepImportError],
    ["a postfix decrement", "let x = 1; const y = x-- / Number(process.env.PORT);", envReadError],
    [
      "a line break before an import",
      `const y = total\n  / divisor; ${deepImport}`,
      deepImportError,
    ],
    ["a line break", "const y = total\n  / Number(process.env.PORT);", envReadError],
    [
      "a line break and two divisions",
      "const y = total\n  / Number(process.env.PORT) / 2;",
      envReadError,
    ],
    ["a decimal point", "const y = 1. / Number(process.env.PORT);", envReadError],
    [
      "a Unicode identifier",
      "const café = 10;\nconst y = café / Number(process.env.PORT);",
      envReadError,
    ],
  ])("checks division after %s in Astro and TypeScript", (_label, code, diagnostic) => {
    const files = baseCleanFiles();
    files["apps/cli/src/Page.astro"] = `---\n${code}\n---\n<h1>Page</h1>`;
    files["apps/cli/src/Page.ts"] = code;
    expect(checkLayers(makeTempTree(files))).toEqual([
      `apps/cli/src/Page.astro${diagnostic}`,
      `apps/cli/src/Page.ts${diagnostic}`,
    ]);
  });

  it("fails on cross-package relative imports", () => {
    const files = baseCleanFiles();
    files["packages/core/src/index.ts"] = 'import "../../db/src/index";\n';
    const dir = makeTempTree(files);

    const errors = checkLayers(dir);
    expect(errors.some((e) => e.includes("crosses package boundary"))).toBe(true);
  });

  it("fails on process.env or Bun.env outside packages/config and apps/*/src/main.ts", () => {
    const files = baseCleanFiles();
    files["packages/core/src/index.ts"] = "export const val = process.env.SECRET;\n";
    files["apps/api/src/index.ts"] = "export const bunVal = Bun.env.SECRET;\n";
    const dir = makeTempTree(files);

    const errors = checkLayers(dir);
    expect(
      errors.some((e) => e.includes("packages/core/src/index.ts: process.env and Bun.env")),
    ).toBe(true);
    expect(errors.some((e) => e.includes("apps/api/src/index.ts: process.env and Bun.env"))).toBe(
      true,
    );
  });

  it("fails on Bun.*, runtime node:*, fetch, or elysia in core and elysia outside contract/api", () => {
    const files = baseCleanFiles();
    files["packages/core/src/index.ts"] = [
      'import { readFileSync } from "node:fs";',
      'import { Elysia } from "elysia";',
      "const ver = Bun.version;",
      'const res = fetch("https://example.com");',
      "export { readFileSync, Elysia, ver, res };",
    ].join("\n");
    files["apps/cli/src/index.ts"] = 'import { Elysia } from "elysia";\nexport { Elysia };\n';
    const dir = makeTempTree(files);

    const errors = checkLayers(dir);
    expect(errors.some((e) => e.includes("Bun.* is forbidden in @dopusk/core"))).toBe(true);
    expect(
      errors.some((e) => e.includes('runtime import "node:fs" is forbidden in @dopusk/core')),
    ).toBe(true);
    expect(errors.some((e) => e.includes("fetch is forbidden in @dopusk/core"))).toBe(true);
    expect(errors.some((e) => e.includes("apps/cli/src/index.ts") && e.includes("elysia"))).toBe(
      true,
    );
  });

  it("fails when @dopusk/testing is imported from src or when tests live inside src", () => {
    const files = baseCleanFiles();
    files["packages/db/src/index.ts"] =
      'import { startPostgres } from "@dopusk/testing";\nvoid startPostgres;\n';
    files["packages/db/src/bad.test.ts"] = "export {};\n";
    const dir = makeTempTree(files);

    const errors = checkLayers(dir);
    expect(
      errors.some((e) =>
        e.includes("@dopusk/testing may only be imported from test files outside src/"),
      ),
    ).toBe(true);
    expect(errors.some((e) => e.includes("test files must live outside src/"))).toBe(true);
  });

  it("fails on Date.now(), zero-argument new Date(), bare new Date, or Date() in core, api, and worker", () => {
    const files = baseCleanFiles();
    files["packages/core/src/index.ts"] = "export const t = Date.now();\n";
    files["apps/api/src/index.ts"] = "export const d = new Date();\n";
    files["apps/worker/package.json"] = pkgJson("@dopusk/worker", {
      deps: { "@dopusk/core": "workspace:*" },
    });
    files["apps/worker/src/index.ts"] = "export const w = new Date();\n";
    files["packages/core/src/bare.ts"] = "export const b = (new Date).getTime();\n";
    files["apps/api/src/call.ts"] = "export const s = Date();\n";
    const dir = makeTempTree(files);

    const errors = checkLayers(dir);
    expect(
      errors.some((e) => e.includes("packages/core/src/index.ts: direct system time read")),
    ).toBe(true);
    expect(errors.some((e) => e.includes("apps/api/src/index.ts: direct system time read"))).toBe(
      true,
    );
    expect(
      errors.some((e) => e.includes("apps/worker/src/index.ts: direct system time read")),
    ).toBe(true);
    expect(
      errors.some((e) => e.includes("packages/core/src/bare.ts: direct system time read")),
    ).toBe(true);
    expect(errors.some((e) => e.includes("apps/api/src/call.ts: direct system time read"))).toBe(
      true,
    );
  });

  it("allows new Date(arg), Date type references, and method calls like obj.Date() in core, api, and worker", () => {
    const files = baseCleanFiles();
    files["packages/core/src/index.ts"] = [
      "export type Stamp = Date;",
      "export const parsed = new Date(1700000000000);",
      "export const custom = ({ Date: () => 1 }).Date();",
      "export const utc = Date.UTC(2026, 0, 1);",
    ].join("\n");
    const dir = makeTempTree(files);

    expect(checkLayers(dir)).toEqual([]);
  });

  it("fails on outbound network clients or fetch in apps/api/src while allowing fetch in apps/api/test", () => {
    const files = baseCleanFiles();
    files["apps/api/package.json"] = pkgJson("@dopusk/api", {
      deps: {
        "@dopusk/config": "workspace:*",
        "@dopusk/contract": "workspace:*",
        "@dopusk/core": "workspace:*",
        axios: "catalog:",
        elysia: "catalog:",
      },
    });
    files["apps/api/src/index.ts"] = [
      'import { request } from "node:http";',
      'import { fetch as undiciFetch } from "undici";',
      'export const r = fetch("https://example.com");',
      "export { request, undiciFetch };",
    ].join("\n");
    files["apps/api/test/api.test.ts"] =
      'export async function probe() { return fetch("http://127.0.0.1:3000/healthz"); }\n';
    const dir = makeTempTree(files);

    const errors = checkLayers(dir);
    expect(
      errors.some((e) => e.includes('network client "axios" is forbidden in @dopusk/api')),
    ).toBe(true);
    expect(errors.some((e) => e.includes('network module "node:http" is forbidden'))).toBe(true);
    expect(errors.some((e) => e.includes('network module "undici" is forbidden'))).toBe(true);
    expect(
      errors.some((e) => e.includes("outbound network call is forbidden in @dopusk/api")),
    ).toBe(true);
    expect(errors.some((e) => e.includes("apps/api/test/api.test.ts"))).toBe(false);
  });

  it("allows fetch only in apps/api/src/auth.ts", () => {
    const files = baseCleanFiles();
    files["apps/api/src/auth.ts"] = 'export const r = fetch("https://example.com");\n';

    expect(checkLayers(makeTempTree(files))).toEqual([]);
  });

  it("rejects fetch outside apps/api/src/auth.ts and other network clients inside it", () => {
    const files = baseCleanFiles();
    files["apps/api/src/other.ts"] = 'export const r = fetch("https://example.com");\n';
    files["apps/api/src/auth.ts"] = [
      'import { request } from "node:https";',
      'export const ws = new WebSocket("wss://example.com");',
      "export const socket = Bun.connect({});",
      'export const r = fetch("https://example.com");',
    ].join("\n");

    expect(checkLayers(makeTempTree(files))).toEqual([
      "apps/api/src/auth.ts: outbound network call is forbidden in @dopusk/api",
      'apps/api/src/auth.ts: network module "node:https" is forbidden in @dopusk/api',
      "apps/api/src/other.ts: outbound network call is forbidden in @dopusk/api",
    ]);
  });

  it("allows ./testing in test files and apps/web/src/mocks/** while rejecting other non-test imports and wrong targets", () => {
    const files = baseCleanFiles();
    files["packages/contract/package.json"] = pkgJson("@dopusk/contract", {
      exports: { ".": "./src/index.ts", "./testing": "./testing/index.ts" },
      deps: { elysia: "catalog:" },
    });
    files["packages/contract/testing/index.ts"] = "export const mocks = [];\n";
    files["packages/core/src/index.ts"] = 'import "@dopusk/contract/testing";\n';
    files["packages/core/helpers.ts"] = 'import "@dopusk/contract/testing";\n';
    files["packages/db/test/db.test.ts"] = 'import "@dopusk/contract/testing";\n';
    files["apps/web/package.json"] = pkgJson("@dopusk/web", {
      deps: { "@dopusk/contract": "workspace:*" },
    });
    files["apps/web/src/mocks/browser.ts"] = 'import "@dopusk/contract/testing";\n';
    files["apps/web/src/page.ts"] = 'import "@dopusk/contract/testing";\n';
    const dir = makeTempTree(files);

    const errors = checkLayers(dir);
    expect(
      errors.some(
        (e) =>
          e.includes("packages/core/src/index.ts") &&
          e.includes("@dopusk/contract/testing may only be imported from test files"),
      ),
    ).toBe(true);
    expect(
      errors.some(
        (e) =>
          e.includes("packages/core/helpers.ts") &&
          e.includes("@dopusk/contract/testing may only be imported from test files"),
      ),
    ).toBe(true);
    expect(
      errors.some(
        (e) =>
          e.includes("apps/web/src/page.ts") &&
          e.includes("@dopusk/contract/testing may only be imported from test files"),
      ),
    ).toBe(true);
    expect(errors.some((e) => e.includes("packages/db/test/db.test.ts"))).toBe(false);
    expect(errors.some((e) => e.includes("apps/web/src/mocks/browser.ts"))).toBe(false);

    const badTargetFiles = baseCleanFiles();
    badTargetFiles["packages/contract/package.json"] = pkgJson("@dopusk/contract", {
      exports: { ".": "./src/index.ts", "./testing": "./testing/fake.ts" },
      deps: { elysia: "catalog:" },
    });
    const badDir = makeTempTree(badTargetFiles);
    expect(
      checkLayers(badDir).some((e) =>
        e.includes('export "./testing" must point to "./testing/index.ts"'),
      ),
    ).toBe(true);
  });

  function contractAppFiles(): Record<string, string> {
    const files = baseCleanFiles();
    files["packages/contract/package.json"] = pkgJson("@dopusk/contract", {
      exports: { ".": "./src/index.ts", "./app": "./src/app.ts" },
      deps: { elysia: "catalog:" },
    });
    files["packages/contract/src/app.ts"] =
      'import { Elysia } from "elysia";\nexport const createApp = () => new Elysia();\n';
    files["apps/api/src/index.ts"] =
      'import { createApp } from "@dopusk/contract/app";\nexport { createApp };\n';
    return files;
  }

  it("allows @dopusk/contract/app where elysia is allowed", () => {
    expect(checkLayers(makeTempTree(contractAppFiles()))).toEqual([]);
  });

  it("rejects @dopusk/contract/app where elysia is forbidden, type-only imports included", () => {
    const files = contractAppFiles();
    files["apps/web/package.json"] = pkgJson("@dopusk/web", {
      deps: { "@dopusk/contract": "workspace:*" },
    });
    files["apps/web/src/page.ts"] =
      'import { createApp } from "@dopusk/contract/app";\nvoid createApp;\n';
    files["apps/web/src/types.ts"] =
      'import type { App } from "@dopusk/contract/app";\nexport type { App };\n';
    files["packages/core/src/index.ts"] = 'export * from "@dopusk/contract/app";\n';

    const reason = ': "@dopusk/contract/app" is allowed only in @dopusk/contract and @dopusk/api';
    expect(checkLayers(makeTempTree(files))).toEqual([
      `apps/web/src/page.ts${reason}`,
      `apps/web/src/types.ts${reason}`,
      `packages/core/src/index.ts${reason}`,
    ]);
  });

  it("accepts the ./app export only on @dopusk/contract and only pointing to src/app.ts", () => {
    const files = contractAppFiles();
    files["packages/contract/package.json"] = pkgJson("@dopusk/contract", {
      exports: { ".": "./src/index.ts", "./app": "./src/index.ts" },
      deps: { elysia: "catalog:" },
    });
    files["packages/testing/package.json"] = pkgJson("@dopusk/testing", {
      exports: { ".": "./src/index.ts", "./app": "./src/app.ts" },
    });

    expect(checkLayers(makeTempTree(files))).toEqual([
      'packages/contract/package.json: export "./app" must point to "./src/app.ts"',
      'packages/testing/package.json: disallowed export key "./app"',
    ]);
  });

  it("accepts the ./client export only on @dopusk/i18n and only pointing to src/client.ts", () => {
    const files = baseCleanFiles();
    files["packages/i18n/package.json"] = pkgJson("@dopusk/i18n", {
      exports: { ".": "./src/index.ts", "./client": "./src/client.ts" },
    });
    files["packages/i18n/src/client.ts"] = "export const loadLocale = () => undefined;\n";
    files["apps/cli/package.json"] = pkgJson("@dopusk/cli", {
      deps: { "@dopusk/config": "workspace:*", "@dopusk/i18n": "workspace:*" },
    });
    files["apps/cli/src/index.ts"] = 'import "@dopusk/i18n/client";\n';
    expect(checkLayers(makeTempTree(files))).toEqual([]);

    files["packages/i18n/package.json"] = pkgJson("@dopusk/i18n", {
      exports: { ".": "./src/index.ts", "./client": "./src/index.ts" },
    });
    files["packages/testing/package.json"] = pkgJson("@dopusk/testing", {
      exports: { ".": "./src/index.ts", "./client": "./src/client.ts" },
    });
    expect(checkLayers(makeTempTree(files))).toEqual([
      'packages/i18n/package.json: export "./client" must point to "./src/client.ts"',
      'packages/testing/package.json: disallowed export key "./client"',
    ]);
  });

  it("allows @dopusk/connector-*/testing imports from apps/api tests while keeping src forbidden", () => {
    const cleanFiles = baseCleanFiles();
    cleanFiles["packages/connector-keycloak/package.json"] = pkgJson("@dopusk/connector-keycloak", {
      exports: {
        ".": "./src/index.ts",
        "./schema": "./src/schema.ts",
        "./testing": "./testing/index.ts",
      },
    });
    cleanFiles["packages/connector-keycloak/testing/index.ts"] = "export const fixture = {};\n";
    cleanFiles["apps/api/package.json"] = pkgJson("@dopusk/api", {
      deps: {
        "@dopusk/config": "workspace:*",
        "@dopusk/contract": "workspace:*",
        "@dopusk/core": "workspace:*",
        elysia: "catalog:",
      },
      devDeps: {
        "@dopusk/connector-keycloak": "workspace:*",
      },
    });
    cleanFiles["apps/api/test/auth.test.ts"] =
      'import { fixture } from "@dopusk/connector-keycloak/testing";\nvoid fixture;\n';
    expect(checkLayers(makeTempTree(cleanFiles))).toEqual([]);

    const badFiles = {
      ...cleanFiles,
      "apps/api/src/index.ts":
        'import { Elysia } from "elysia";\nimport { fixture } from "@dopusk/connector-keycloak/testing";\nexport { Elysia, fixture };\n',
    };
    const errors = checkLayers(makeTempTree(badFiles));
    expect(
      errors.some(
        (e) =>
          e.includes("apps/api/src/index.ts") &&
          e.includes("@dopusk/connector-keycloak/testing may only be imported from test files"),
      ),
    ).toBe(true);
  });
});
