import { describe, expect, it } from "bun:test";
import { ja } from "../src/messages/ja.ts";
import { ru } from "../src/messages/ru.ts";
import { zh } from "../src/messages/zh.ts";
import { notFoundLangScript } from "../src/not-found.ts";

function runNotFoundScript(browserLang: string) {
  const listeners: Record<string, Array<() => void>> = {};
  let fallbackRemoved = false;
  const brandAttrs: Record<string, string> = { href: "/" };
  const homeAttrs: Record<string, string> = { href: "/" };
  const titleEl = { textContent: "Page not found" };
  const textEl = { textContent: "There is no page at this address." };
  const homeEl = {
    textContent: "Go to the home page",
    setAttribute(name: string, value: string) {
      homeAttrs[name] = value;
    },
  };
  const brandEl = {
    setAttribute(name: string, value: string) {
      brandAttrs[name] = value;
    },
  };
  const documentMock = {
    title: "Page not found — dopusk",
    documentElement: { lang: "en", dataset: {} as Record<string, string> },
    addEventListener(event: string, fn: () => void) {
      listeners[event] ??= [];
      listeners[event].push(fn);
    },
    querySelector(selector: string) {
      if (selector === ".site-404-fallback") {
        return {
          remove() {
            fallbackRemoved = true;
          },
        };
      }
      if (selector === ".site-brand") return brandEl;
      return null;
    },
    getElementById(id: string) {
      if (id === "site-404-title") return titleEl;
      if (id === "site-404-text") return textEl;
      if (id === "site-404-home") return homeEl;
      return null;
    },
  };

  const script = notFoundLangScript([ru, zh, ja]);
  const runner = new Function("document", "navigator", script);
  runner(documentMock, { language: browserLang, languages: [browserLang] });

  const initialDataset = { ...documentMock.documentElement.dataset };
  const initialLang = documentMock.documentElement.lang;
  for (const fn of listeners.DOMContentLoaded ?? []) fn();

  return {
    initialDataset,
    initialLang,
    document: documentMock,
    fallbackRemoved,
    brandHref: brandAttrs.href,
    homeHref: homeAttrs.href,
    heading: titleEl.textContent,
    text: textEl.textContent,
    homeText: homeEl.textContent,
  };
}

describe("404 language detection script", () => {
  it("switches to Simplified Chinese (zh-Hans) for zh, zh-CN, and zh-Hans locales", () => {
    for (const lang of ["zh", "zh-CN", "zh-SG", "zh-Hans", "zh-Hans-CN"]) {
      const res = runNotFoundScript(lang);
      expect(res.initialDataset.site404).toBe("zh");
      expect(res.initialLang).toBe("zh-Hans");
      expect(res.document.documentElement.lang).toBe("zh-Hans");
      expect(res.document.documentElement.dataset.site404).toBe("ready");
      expect(res.fallbackRemoved).toBe(true);
      expect(res.brandHref).toBe("/zh/");
      expect(res.homeHref).toBe("/zh/");
      expect(res.heading).toBe(zh.notFound.title);
      expect(res.text).toBe(zh.notFound.text);
      expect(res.homeText).toBe(zh.notFound.home);
    }
  });

  it("switches to Japanese (ja) for ja and ja-JP locales", () => {
    for (const lang of ["ja", "ja-JP", "ja-JP-u-ca-japanese-x-lvariant-JP"]) {
      const res = runNotFoundScript(lang);
      expect(res.initialDataset.site404).toBe("ja");
      expect(res.initialLang).toBe("ja");
      expect(res.document.documentElement.lang).toBe("ja");
      expect(res.document.documentElement.dataset.site404).toBe("ready");
      expect(res.fallbackRemoved).toBe(true);
      expect(res.brandHref).toBe("/ja/");
      expect(res.homeHref).toBe("/ja/");
      expect(res.heading).toBe(ja.notFound.title);
      expect(res.text).toBe(ja.notFound.text);
      expect(res.homeText).toBe(ja.notFound.home);
    }
  });

  it("switches to Russian for ru and ru-RU locales", () => {
    const res = runNotFoundScript("ru-RU");
    expect(res.initialDataset.site404).toBe("ru");
    expect(res.document.documentElement.lang).toBe("ru");
    expect(res.document.documentElement.dataset.site404).toBe("ready");
    expect(res.brandHref).toBe("/ru/");
    expect(res.homeHref).toBe("/ru/");
    expect(res.heading).toBe(ru.notFound.title);
  });

  it("keeps English for en-US and unsupported locales", () => {
    for (const lang of ["en-US", "zh-TW", "de-DE"]) {
      const res = runNotFoundScript(lang);
      expect(res.initialDataset.site404).toBe("en");
      expect(res.document.documentElement.lang).toBe("en");
      expect(res.fallbackRemoved).toBe(true);
      expect(res.homeHref).toBe("/");
      expect(res.heading).toBe("Page not found");
    }
  });
});
