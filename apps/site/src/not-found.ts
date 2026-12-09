import type { Messages } from "./messages/types.ts";

export function notFoundLangScript(locales: readonly Messages[]): string {
  const entries: Record<
    string,
    {
      lang: string;
      title: string;
      heading: string;
      text: string;
      home: string;
      path: string;
      langPath: string;
      languageLabel: string;
      themeLabel: string;
      themes: { system: string; light: string; dark: string };
    }
  > = {};
  for (const m of locales) {
    const key = m.locale === "zh-Hans" ? "zh" : m.locale;
    entries[key] = {
      lang: m.locale,
      title: `${m.notFound.title} — dopusk`,
      heading: m.notFound.title,
      text: m.notFound.text,
      home: m.notFound.home,
      path: m.path,
      langPath: `${m.path}404.html`,
      languageLabel: m.languageLabel,
      themeLabel: m.theme.label,
      themes: {
        system: m.theme.system,
        light: m.theme.light,
        dark: m.theme.dark,
      },
    };
  }
  const copy = JSON.stringify(entries).replaceAll("<", "\\u003c");
  return `(() => {
  const root = document.documentElement;
  const param = typeof location === "object" && location ? new URLSearchParams(location.search).get("lang") : null;
  const explicit = param ? param.toLowerCase() : "";
  const nav = (navigator.language || (navigator.languages && navigator.languages[0]) || "").toLowerCase();
  const lang = explicit || nav;
  const key =
    lang === "en" || lang.startsWith("en-")
      ? "en"
      : lang === "ru" || lang.startsWith("ru-")
        ? "ru"
        : lang === "zh" || lang.startsWith("zh-cn") || lang.startsWith("zh-sg") || lang.startsWith("zh-hans")
          ? "zh"
          : lang === "ja" || lang.startsWith("ja-")
            ? "ja"
            : "en";
  root.dataset.site404 = key;
  const map = ${copy};
  const copy = map[key];
  if (copy) root.lang = copy.lang;
  document.addEventListener("DOMContentLoaded", () => {
    if (!copy) return;
    document.title = copy.title;
    document.querySelector(".site-brand")?.setAttribute("href", copy.path);
    const title = document.getElementById("site-404-title");
    if (title) title.textContent = copy.heading;
    const text = document.getElementById("site-404-text");
    if (text) text.textContent = copy.text;
    const home = document.getElementById("site-404-home");
    if (home) {
      home.textContent = copy.home;
      home.setAttribute("href", copy.path);
    }
    const langSelect = document.getElementById("site-lang");
    if (langSelect) {
      langSelect.setAttribute("aria-label", copy.languageLabel);
      for (const opt of langSelect.options || []) {
        if (opt.getAttribute("value") === copy.langPath) opt.setAttribute("selected", "");
        else opt.removeAttribute("selected");
      }
      langSelect.value = copy.langPath;
    }
    const themeSelect = document.getElementById("site-theme");
    if (themeSelect) {
      themeSelect.setAttribute("aria-label", copy.themeLabel);
      for (const opt of themeSelect.options || []) {
        const label = copy.themes[opt.value];
        if (label) opt.textContent = label;
      }
    }
    root.dataset.site404 = "ready";
  });
})();`;
}
