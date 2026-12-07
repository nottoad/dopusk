import type { Messages } from "./messages/types.ts";

export function notFoundLangScript(ru: Messages): string {
  const copy = JSON.stringify({
    lang: ru.locale,
    title: `${ru.notFound.title} — dopusk`,
    heading: ru.notFound.title,
    text: ru.notFound.text,
    home: ru.notFound.home,
    path: ru.path,
  }).replaceAll("<", "\\u003c");
  return `(() => {
  const root = document.documentElement;
  const lang = (navigator.language || (navigator.languages && navigator.languages[0]) || "").toLowerCase();
  const isRu = lang === "ru" || lang.startsWith("ru-");
  root.dataset.site404 = isRu ? "ru" : "en";
  const ru = ${copy};
  if (isRu) root.lang = ru.lang;
  document.addEventListener("DOMContentLoaded", () => {
    document.querySelector(".site-404-fallback")?.remove();
    if (!isRu) return;
    document.title = ru.title;
    document.querySelector(".site-brand")?.setAttribute("href", ru.path);
    const title = document.getElementById("site-404-title");
    if (title) title.textContent = ru.heading;
    const text = document.getElementById("site-404-text");
    if (text) text.textContent = ru.text;
    const home = document.getElementById("site-404-home");
    if (home) {
      home.textContent = ru.home;
      home.setAttribute("href", ru.path);
    }
    root.dataset.site404 = "ready";
  });
})();`;
}
