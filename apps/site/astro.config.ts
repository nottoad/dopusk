import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";
import type { Plugin } from "vite";
import { SITE_URL } from "./src/site.ts";

// Reuse the token palette for the site's automatic theme.
function systemDark(): Plugin {
  return {
    name: "dopusk-site-system-dark",
    transform(code, id) {
      if (!id.split("?")[0]?.endsWith("/apps/site/src/site.css")) return null;
      const block = code.match(/\.dk\.dark\s*\{([^}]*)\}/);
      if (!block) throw new Error("tokens.css: the .dk.dark block was not found");
      return `${code}\n@layer base { @media (prefers-color-scheme: dark) { .dk:not([data-site-theme]) { ${block[1]} } } }\n`;
    },
  };
}

export default defineConfig({
  output: "static",
  site: SITE_URL,
  build: {
    format: "preserve",
    assets: "assets",
    inlineStylesheets: "never",
  },
  devToolbar: { enabled: false },
  vite: {
    plugins: [tailwindcss(), systemDark()],
    resolve: {
      alias: [
        {
          find: "site-brand",
          replacement: fileURLToPath(new URL("../../docs/design/logo", import.meta.url)),
        },
        {
          // Resolve the CSS import from this app in Astro's prerender environment.
          find: /^tailwindcss$/,
          replacement: fileURLToPath(import.meta.resolve("tailwindcss/index.css")),
        },
      ],
    },
    build: {
      // Keep the Vite landing page's browser target for the generated CSS.
      target: "baseline-widely-available",
      // Inlined assets would become data: URLs, which the page's CSP does not allow.
      assetsInlineLimit: 0,
      rolldownOptions: {
        output: {
          assetFileNames: ({ names }) =>
            names[0]?.endsWith(".css")
              ? "assets/site-[hash][extname]"
              : "assets/[name]-[hash][extname]",
        },
      },
    },
  },
});
