import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { msw } from "msw/vite";
import { defineConfig, type HtmlTagDescriptor, type Plugin } from "vite";

const webDir = dirname(fileURLToPath(import.meta.url));
const verifyMocksScript = resolve(webDir, "src/mocks/verify.ts");

const DEMO_MODE = "demo";
// The panel policy from apps/api/src/http/security.ts without frame-ancestors, which a meta tag ignores.
const DEMO_CSP =
  "default-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'";

function verifyContractMocksPlugin(): Plugin {
  return {
    name: "dopusk-verify-contract-mocks",
    buildStart() {
      try {
        execFileSync("bun", ["run", verifyMocksScript], {
          cwd: webDir,
          stdio: "pipe",
        });
      } catch (err) {
        const stderr =
          err && typeof err === "object" && "stderr" in err && err.stderr
            ? String(err.stderr)
            : String(err);
        throw new Error(`Contract mock verification failed:\n${stderr}`);
      }
    },
  };
}

interface BootLocaleCopy {
  loading: string;
  errorTitle: string;
  errorBody: string;
  reload: string;
}

type BootMessages = Record<"en" | "ru" | "zh" | "ja", BootLocaleCopy>;

function loadBootMessages(): BootMessages {
  // Vite evaluates its config under Node ESM, while @dopusk/i18n uses extensionless TS imports.
  const script = `
    import { en, ja, ru, zh } from "@dopusk/i18n";
    const pick = (c) => ({
      loading: c["app.boot.loading"],
      errorTitle: c["app.boot.errorTitle"],
      errorBody: c["app.boot.errorBody"],
      reload: c["app.boot.reload"],
    });
    process.stdout.write(JSON.stringify({ en: pick(en), ru: pick(ru), zh: pick(zh), ja: pick(ja) }));
  `;
  const raw = execFileSync("bun", ["-e", script], { cwd: webDir, encoding: "utf8" });
  const parsed = JSON.parse(raw) as BootMessages;
  for (const locale of ["en", "ru", "zh", "ja"] as const) {
    const entry = parsed[locale];
    if (!entry?.loading || !entry.errorTitle || !entry.errorBody || !entry.reload) {
      throw new Error(`Missing app.boot.* i18n keys for locale "${locale}"`);
    }
  }
  return parsed;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function serializeBootMessages(messages: BootMessages): string {
  return JSON.stringify(messages).replaceAll("<", "\\u003c");
}

export function bootHtmlPlugin(): Plugin & {
  transformIndexHtml: (html: string) => { html: string; tags: HtmlTagDescriptor[] };
} {
  let cachedMessages: BootMessages | undefined;
  return {
    name: "dopusk-boot-html",
    transformIndexHtml(html: string) {
      const marker = '<p class="boot-text" data-boot-message></p>';
      if (!html.includes(marker)) {
        throw new Error("apps/web/index.html is missing the [data-boot-message] placeholder");
      }
      cachedMessages ??= loadBootMessages();
      return {
        html: html.replace(
          marker,
          `<p class="boot-text" data-boot-message>${escapeHtml(cachedMessages.en.loading)}</p>`,
        ),
        tags: [
          {
            tag: "script",
            attrs: { type: "application/json", id: "boot-i18n" },
            children: serializeBootMessages(cachedMessages),
            injectTo: "head" as const,
          },
        ],
      };
    },
  };
}

// GitHub Pages serves no headers, so the demo carries its policy and indexing rule in the page.
function demoHtmlPlugin(): Plugin {
  return {
    name: "dopusk-demo-html",
    apply: (_config, env) => env.mode === DEMO_MODE,
    transformIndexHtml(html) {
      return {
        html: html.replace("<title>dopusk</title>", "<title>dopusk demo</title>"),
        tags: [
          {
            tag: "meta",
            attrs: { "http-equiv": "Content-Security-Policy", content: DEMO_CSP },
            injectTo: "head-prepend",
          },
          { tag: "meta", attrs: { name: "robots", content: "noindex" }, injectTo: "head" },
        ],
      };
    },
  };
}

export default defineConfig(({ mode }) => ({
  ...(mode === DEMO_MODE ? { base: "/demo/" } : {}),
  plugins: [
    verifyContractMocksPlugin(),
    {
      ...msw({ mode: "worker-only" }),
      apply: (_config, env) => env.command === "serve" || env.mode === DEMO_MODE,
    },
    bootHtmlPlugin(),
    demoHtmlPlugin(),
    tanstackRouter({
      target: "react",
      autoCodeSplitting: true,
      quoteStyle: "double",
      semicolons: true,
      routeTreeFileHeader: [
        "/* eslint-disable */",
        "// @ts-nocheck",
        "// biome-ignore-all lint/suspicious/noExplicitAny: generated by TanStack Router",
        "// biome-ignore-all assist/source/organizeImports: generated by TanStack Router",
        "// biome-ignore-all lint/style/useNodejsImportProtocol: generated by TanStack Router",
      ],
    }),
    react(),
    tailwindcss(),
  ],
}));
