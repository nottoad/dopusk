import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { en, ja, ru, zh } from "@dopusk/i18n";
import { describe, expect, it, vi } from "vitest";
import {
  type BootLocale,
  type BootMessages,
  bootPanel,
  readBootMessages,
  resolveBootLocale,
  resolveBootTheme,
} from "../src/boot";

const INDEX_HTML_PATH = resolve(import.meta.dirname, "../index.html");

const TEST_MESSAGES: BootMessages = {
  en: {
    loading: en["app.boot.loading"],
    errorTitle: en["app.boot.errorTitle"],
    errorBody: en["app.boot.errorBody"],
    reload: en["app.boot.reload"],
  },
  ru: {
    loading: ru["app.boot.loading"],
    errorTitle: ru["app.boot.errorTitle"],
    errorBody: ru["app.boot.errorBody"],
    reload: ru["app.boot.reload"],
  },
  zh: {
    loading: zh["app.boot.loading"],
    errorTitle: zh["app.boot.errorTitle"],
    errorBody: zh["app.boot.errorBody"],
    reload: zh["app.boot.reload"],
  },
  ja: {
    loading: ja["app.boot.loading"],
    errorTitle: ja["app.boot.errorTitle"],
    errorBody: ja["app.boot.errorBody"],
    reload: ja["app.boot.reload"],
  },
};

function createBootDocument(withMessages = true): Document {
  const html = readFileSync(INDEX_HTML_PATH, "utf8");
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (withMessages) {
    const script = doc.createElement("script");
    script.type = "application/json";
    script.id = "boot-i18n";
    script.textContent = JSON.stringify(TEST_MESSAGES);
    doc.head.append(script);
  }
  return doc;
}

function createFakeWindow(
  options: {
    storage?: Record<string, string>;
    throwStorage?: boolean;
    languages?: readonly string[];
    darkOs?: boolean;
  } = {},
) {
  const map = new Map(Object.entries(options.storage ?? {}));
  const localStorage = {
    getItem: (key: string) => {
      if (options.throwStorage) throw new Error("SecurityError");
      return map.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (options.throwStorage) throw new Error("SecurityError");
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
    key: () => null,
    length: 0,
  } as Storage;

  const languages = options.languages ?? ["en-US"];
  const navigator = {
    languages,
    language: languages[0] ?? "en-US",
  } as unknown as Navigator;

  const matchMedia = ((query: string) => ({
    matches: query === "(prefers-color-scheme: dark)" && Boolean(options.darkOs),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as Window["matchMedia"];

  const location = {
    reload: vi.fn(),
  } as unknown as Location;

  return { localStorage, navigator, matchMedia, location };
}

describe("panel boot shell", () => {
  it("renders a framework-free loading placeholder inside #root without inline executable scripts or hardcoded copy", () => {
    const html = readFileSync(INDEX_HTML_PATH, "utf8");
    const doc = new DOMParser().parseFromString(html, "text/html");
    const root = doc.getElementById("root");
    expect(root).not.toBeNull();
    expect(root?.querySelector('[data-boot-state="loading"]')).not.toBeNull();
    expect(root?.querySelector('[role="status"]')?.getAttribute("aria-busy")).toBe("true");
    expect(root?.querySelector("[data-boot-message]")?.textContent).toBe("");

    const entryScript = doc.querySelector('script[type="module"][src="/src/boot.ts"]');
    expect(entryScript).not.toBeNull();

    const executableInlineScripts = Array.from(doc.querySelectorAll("script")).filter(
      (script) => !script.hasAttribute("src") && script.getAttribute("type") !== "application/json",
    );
    expect(executableInlineScripts).toEqual([]);

    const styleText = doc.querySelector("style")?.textContent ?? "";
    expect(styleText).toContain("prefers-color-scheme: dark");
    expect(styleText).toContain(":root.dk.dark");
  });

  it("shows localized loading placeholder while the main module is pending and removes nothing until mount", async () => {
    const doc = createBootDocument(true);
    const win = createFakeWindow({ storage: { "dopusk.locale": "ru" } });

    let resolveMain!: (value: { bootstrap: () => Promise<void> }) => void;
    const pendingMain = new Promise<{ bootstrap: () => Promise<void> }>((resolvePromise) => {
      resolveMain = resolvePromise;
    });

    const bootPromise = bootPanel({
      doc,
      win,
      isDemo: false,
      loadMain: () => pendingMain,
      reload: () => {},
    });

    // Placeholder is immediately visible and localized before the main module resolves.
    const root = doc.getElementById("root");
    expect(doc.documentElement.lang).toBe("ru");
    expect(root?.querySelector('[data-boot-state="loading"]')).not.toBeNull();
    expect(root?.querySelector("[data-boot-message]")?.textContent).toBe(ru["app.boot.loading"]);

    resolveMain({
      bootstrap: async () => {
        if (root) root.textContent = "mounted-panel";
      },
    });

    expect(await bootPromise).toBe(true);
    expect(root?.textContent).toBe("mounted-panel");
  });

  it.each([
    ["en", "en", en],
    ["ru", "ru", ru],
    ["zh", "zh-Hans", zh],
    ["ja", "ja", ja],
  ] as const)(
    "renders localized error message and keyboard-accessible reload button on module load failure (%s)",
    async (locale: BootLocale, expectedLang, catalog) => {
      const doc = createBootDocument(true);
      const win = createFakeWindow({ languages: [locale] });
      const reload = vi.fn();

      const ok = await bootPanel({
        doc,
        win,
        isDemo: false,
        loadMain: () =>
          Promise.reject(new TypeError("Failed to fetch dynamically imported module")),
        reload,
      });

      expect(ok).toBe(false);
      expect(doc.documentElement.lang).toBe(expectedLang);

      const root = doc.getElementById("root");
      const errorShell = root?.querySelector('[data-boot-state="error"]');
      expect(errorShell).not.toBeNull();
      expect(errorShell?.querySelector('[role="alert"]')).not.toBeNull();
      expect(errorShell?.querySelector("h1")?.textContent).toBe(catalog["app.boot.errorTitle"]);
      expect(errorShell?.querySelector("p")?.textContent).toBe(catalog["app.boot.errorBody"]);

      const button = errorShell?.querySelector<HTMLButtonElement>("button");
      expect(button).not.toBeNull();
      expect(button?.type).toBe("button");
      expect(button?.disabled).toBe(false);
      expect(button?.textContent).toBe(catalog["app.boot.reload"]);

      button?.click();
      expect(reload).toHaveBeenCalledTimes(1);
    },
  );

  it("applies light and dark theme classes immediately and tolerates restricted storage or invalid boot JSON", async () => {
    const darkPrefDoc = createBootDocument(true);
    await bootPanel({
      doc: darkPrefDoc,
      win: createFakeWindow({ storage: { "dopusk.themePreference": "dark" } }),
      isDemo: false,
      loadMain: async () => ({ bootstrap: async () => {} }),
    });
    expect(darkPrefDoc.documentElement.classList.contains("dk")).toBe(true);
    expect(darkPrefDoc.documentElement.classList.contains("dark")).toBe(true);

    expect(
      resolveBootTheme(
        createFakeWindow({ storage: { "dopusk.themePreference": "system" }, darkOs: true }),
        false,
      ),
    ).toBe("dark");
    expect(
      resolveBootTheme(
        createFakeWindow({ storage: { "dopusk.themePreference": "light" }, darkOs: true }),
        false,
      ),
    ).toBe("light");
    expect(resolveBootTheme(createFakeWindow({ storage: { "dopusk.theme": "dark" } }), false)).toBe(
      "dark",
    );
    expect(resolveBootTheme(createFakeWindow({ storage: { "dopusk.theme": "dark" } }), true)).toBe(
      "light",
    );
    expect(resolveBootTheme(createFakeWindow({ throwStorage: true }), false)).toBe("light");
    expect(
      resolveBootLocale(createFakeWindow({ throwStorage: true, languages: ["zh-CN"] }), false),
    ).toBe("zh");

    const brokenDoc = createBootDocument(false);
    const badScript = brokenDoc.createElement("script");
    badScript.type = "application/json";
    badScript.id = "boot-i18n";
    badScript.textContent = "{not-json";
    brokenDoc.head.append(badScript);
    expect(readBootMessages(brokenDoc)).toBeNull();
  });
});
