import "@dopusk/ui/styles.css";
import { loadLocale } from "@dopusk/i18n/client";
import { createHashHistory, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { isolateDemoStorage } from "./features/demo/storage";
import { DataProvider } from "./lib/DataProvider";
import { I18nProvider, needsFullCatalog, resolveInitialLocale } from "./lib/i18n";
import { createAppRouter } from "./router";

if (import.meta.env.MODE === "demo") {
  // Before the theme, the screens and the mocks read storage.
  isolateDemoStorage();
}

const productName = import.meta.env.VITE_APP_NAME || "dopusk";
// GitHub Pages has no fallback to the demo's index.html, so demo routes live in the hash.
const router = createAppRouter(
  productName,
  import.meta.env.MODE === "demo" ? createHashHistory() : undefined,
);

try {
  const preference = window.localStorage.getItem("dopusk.themePreference");
  if (preference === "system") {
    window.localStorage.setItem(
      "dopusk.theme",
      window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    );
  } else if (preference === "light" || preference === "dark") {
    window.localStorage.setItem("dopusk.theme", preference);
  }
} catch {
  // Storage is optional.
}

export async function bootstrap(): Promise<void> {
  const rootEl = document.getElementById("root");
  if (import.meta.env.MODE === "demo") {
    const { startDemo } = await import("./features/demo/startDemo");
    const start = await startDemo();
    if (start === "reloading") return;
    if (start === "unavailable") {
      const { DemoUnavailable } = await import("./features/demo/DemoUnavailable");
      if (rootEl) {
        const locale = resolveInitialLocale();
        await loadLocale(locale);
        createRoot(rootEl).render(
          <StrictMode>
            <I18nProvider initialLocale={locale}>
              <DemoUnavailable />
            </I18nProvider>
          </StrictMode>,
        );
      }
      return;
    }
  } else if (import.meta.env.DEV && import.meta.env.VITE_USE_MOCKS !== "false") {
    const { startBrowserMocks } = await import("./mocks/browser");
    await startBrowserMocks();
  }

  if (rootEl) {
    // A failed load reaches boot.ts, which offers a reload.
    const locale = resolveInitialLocale();
    const full = needsFullCatalog(router.history.location.pathname);
    await loadLocale(locale, full ? "all" : "core");
    createRoot(rootEl).render(
      <StrictMode>
        <DataProvider>
          <I18nProvider initialLocale={locale}>
            <RouterProvider router={router} />
          </I18nProvider>
        </DataProvider>
      </StrictMode>,
    );
  }
}
