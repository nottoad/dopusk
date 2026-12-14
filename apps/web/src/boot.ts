export type BootLocale = "en" | "ru" | "zh" | "ja";

export interface BootLocaleCopy {
  loading: string;
  errorTitle: string;
  errorBody: string;
  reload: string;
}

export type BootMessages = Record<BootLocale, BootLocaleCopy>;

export interface BootWindow {
  localStorage: Pick<Storage, "getItem">;
  navigator?: Pick<Navigator, "languages" | "language">;
  matchMedia?: (query: string) => Pick<MediaQueryList, "matches">;
  location: Pick<Location, "reload">;
}

export interface BootPanelOptions {
  doc?: Document;
  win?: BootWindow;
  isDemo?: boolean;
  messages?: BootMessages | null;
  loadMain?: () => Promise<{ bootstrap: () => Promise<void> }>;
  reload?: () => void;
}

const LOCALE_STORAGE_KEY = "dopusk.locale";
const THEME_STORAGE_KEY = "dopusk.theme";
const THEME_PREFERENCE_STORAGE_KEY = "dopusk.themePreference";
const BOOT_I18N_ELEMENT_ID = "boot-i18n";

const SUPPORTED_BOOT_LOCALES: readonly BootLocale[] = ["en", "ru", "zh", "ja"];

const DOCUMENT_LANGUAGE: Record<BootLocale, string> = {
  en: "en",
  ru: "ru",
  zh: "zh-Hans",
  ja: "ja",
};

export function parseBootLocale(value: string | null | undefined): BootLocale | undefined {
  if (!value) {
    return undefined;
  }
  const [language] = value.trim().toLowerCase().split(/[-_]/);
  return SUPPORTED_BOOT_LOCALES.find((locale) => locale === language);
}

export function resolveBootLocale(
  win: Pick<BootWindow, "localStorage" | "navigator">,
  isDemo: boolean,
): BootLocale {
  if (!isDemo) {
    try {
      const stored = parseBootLocale(win.localStorage.getItem(LOCALE_STORAGE_KEY));
      if (stored) {
        return stored;
      }
    } catch {
      // Storage is optional.
    }
  }

  const nav = win.navigator;
  const candidates = nav?.languages?.length ? nav.languages : nav?.language ? [nav.language] : [];
  for (const candidate of candidates) {
    const parsed = parseBootLocale(candidate);
    if (parsed) {
      return parsed;
    }
  }
  return "en";
}

export function resolveBootTheme(
  win: Pick<BootWindow, "localStorage" | "matchMedia">,
  isDemo: boolean,
): "light" | "dark" {
  if (isDemo) {
    return "light";
  }

  try {
    const preference = win.localStorage.getItem(THEME_PREFERENCE_STORAGE_KEY);
    if (preference === "dark") {
      return "dark";
    }
    if (preference === "light") {
      return "light";
    }
    if (preference === "system") {
      return win.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
    }
    const stored = win.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "dark") {
      return "dark";
    }
    if (stored === "light") {
      return "light";
    }
  } catch {
    // Storage is optional.
  }

  return "light";
}

function isBootLocaleCopy(value: unknown): value is BootLocaleCopy {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.loading === "string" &&
    typeof record.errorTitle === "string" &&
    typeof record.errorBody === "string" &&
    typeof record.reload === "string"
  );
}

export function readBootMessages(doc: Document): BootMessages | null {
  const element = doc.getElementById(BOOT_I18N_ELEMENT_ID);
  const raw = element?.textContent;
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (
      !isBootLocaleCopy(record.en) ||
      !isBootLocaleCopy(record.ru) ||
      !isBootLocaleCopy(record.zh) ||
      !isBootLocaleCopy(record.ja)
    ) {
      return null;
    }
    return {
      en: record.en,
      ru: record.ru,
      zh: record.zh,
      ja: record.ja,
    };
  } catch {
    return null;
  }
}

function updateLoadingPlaceholder(doc: Document, root: HTMLElement, loadingText: string): void {
  const existing = root.querySelector<HTMLElement>("[data-boot-message]");
  if (existing) {
    existing.textContent = loadingText;
    return;
  }

  const shell = doc.createElement("div");
  shell.className = "boot-shell";
  shell.setAttribute("data-boot-state", "loading");

  const card = doc.createElement("div");
  card.className = "boot-card";
  card.setAttribute("role", "status");
  card.setAttribute("aria-live", "polite");
  card.setAttribute("aria-busy", "true");

  const brand = doc.createElement("div");
  brand.className = "boot-brand";
  brand.textContent = doc.title || "dopusk";

  const bar = doc.createElement("div");
  bar.className = "boot-bar";
  bar.setAttribute("aria-hidden", "true");
  const fill = doc.createElement("div");
  fill.className = "boot-bar-fill";
  bar.append(fill);

  const msg = doc.createElement("p");
  msg.className = "boot-text";
  msg.setAttribute("data-boot-message", "");
  msg.textContent = loadingText;

  card.append(brand, bar, msg);
  shell.append(card);
  root.replaceChildren(shell);
}

function renderBootError(
  doc: Document,
  root: HTMLElement,
  copy: BootLocaleCopy | null,
  onReload: () => void,
): void {
  const shell = doc.createElement("div");
  shell.className = "boot-shell";
  shell.setAttribute("data-boot-state", "error");

  const card = doc.createElement("div");
  card.className = "boot-card";
  card.setAttribute("role", "alert");

  const brand = doc.createElement("div");
  brand.className = "boot-brand";
  brand.textContent = doc.title || "dopusk";

  const title = doc.createElement("h1");
  title.className = "boot-title";
  title.textContent = copy?.errorTitle ?? "";

  const body = doc.createElement("p");
  body.className = "boot-text";
  body.textContent = copy?.errorBody ?? "";

  const button = doc.createElement("button");
  button.type = "button";
  button.className = "boot-btn";
  button.textContent = copy?.reload ?? "";
  button.addEventListener("click", () => {
    onReload();
  });

  card.append(brand, title, body, button);
  shell.append(card);
  root.replaceChildren(shell);
}

export async function bootPanel(options: BootPanelOptions = {}): Promise<boolean> {
  const doc = options.doc ?? document;
  const win = options.win ?? window;
  const isDemo = options.isDemo ?? import.meta.env.MODE === "demo";

  const theme = resolveBootTheme(win, isDemo);
  doc.documentElement.classList.add("dk");
  doc.documentElement.classList.toggle("dark", theme === "dark");

  const locale = resolveBootLocale(win, isDemo);
  doc.documentElement.lang = DOCUMENT_LANGUAGE[locale];

  const messages = options.messages !== undefined ? options.messages : readBootMessages(doc);
  const copy = messages?.[locale] ?? messages?.en ?? null;

  const root = doc.getElementById("root");
  if (!root) {
    return false;
  }

  if (copy) {
    updateLoadingPlaceholder(doc, root, copy.loading);
  }

  const loadMain = options.loadMain ?? (() => import("./main"));
  const reload = options.reload ?? (() => win.location.reload());

  try {
    const mainModule = await loadMain();
    await mainModule.bootstrap();
    return true;
  } catch {
    renderBootError(doc, root, copy, reload);
    return false;
  }
}

if (typeof document !== "undefined" && import.meta.env.MODE !== "test") {
  void bootPanel();
}
