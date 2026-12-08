import type { Messages } from "./messages/types.ts";

export function notFoundLangScript(locales: readonly Messages[]): string {
  const entries: Record<
    string,
    { lang: string; title: string; heading: string; text: string; home: string; path: string }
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
    };
  }
  const copy = JSON.stringify(entries).replaceAll("<", "\\u003c");
  return `(() => {
  const root = document.documentElement;
  const lang = (navigator.language || (navigator.languages && navigator.languages[0]) || "").toLowerCase();
  const key =
    lang === "ru" || lang.startsWith("ru-")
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
    document.querySelector(".site-404-fallback")?.remove();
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
    root.dataset.site404 = "ready";
  });
})();`;
}
