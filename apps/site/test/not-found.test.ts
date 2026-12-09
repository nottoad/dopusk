import { describe, expect, it } from "bun:test";
import { ja } from "../src/messages/ja.ts";
import { ru } from "../src/messages/ru.ts";
import { zh } from "../src/messages/zh.ts";
import { notFoundLangScript } from "../src/not-found.ts";

function makeOption(value: string, textContent: string, initiallySelected = false) {
  const attrs: Record<string, string> = { value };
  if (initiallySelected) attrs.selected = "";
  return {
    value,
    textContent,
    getAttribute(name: string) {
      return name in attrs ? attrs[name] : null;
    },
    setAttribute(name: string, val: string) {
      attrs[name] = val;
    },
    removeAttribute(name: string) {
      delete attrs[name];
    },
  };
}

function runNotFoundScript(browserLang: string, search = "") {
  const listeners: Record<string, Array<() => void>> = {};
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
  const langAttrs: Record<string, string> = { "aria-label": "Language" };
  const langOptions = [
    makeOption("/404.html?lang=en", "English", true),
    makeOption("/ru/404.html", "Русский"),
    makeOption("/zh/404.html", "简体中文"),
    makeOption("/ja/404.html", "日本語"),
  ];
  const langEl = {
    value: "/404.html?lang=en",
    options: langOptions,
    getAttribute(name: string) {
      return name in langAttrs ? langAttrs[name] : null;
    },
    setAttribute(name: string, value: string) {
      langAttrs[name] = value;
    },
  };
  const themeAttrs: Record<string, string> = { "aria-label": "Theme" };
  const themeOptions = [
    makeOption("system", "System theme", true),
    makeOption("light", "Light theme"),
    makeOption("dark", "Dark theme"),
  ];
  const themeEl = {
    value: "system",
    options: themeOptions,
    getAttribute(name: string) {
      return name in themeAttrs ? themeAttrs[name] : null;
    },
    setAttribute(name: string, value: string) {
      themeAttrs[name] = value;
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
      if (selector === ".site-brand") return brandEl;
      return null;
    },
    getElementById(id: string) {
      if (id === "site-404-title") return titleEl;
      if (id === "site-404-text") return textEl;
      if (id === "site-404-home") return homeEl;
      if (id === "site-lang") return langEl;
      if (id === "site-theme") return themeEl;
      return null;
    },
  };

  const script = notFoundLangScript([ru, zh, ja]);
  const runner = new Function("document", "navigator", "location", script);
  runner(documentMock, { language: browserLang, languages: [browserLang] }, { search });

  const initialDataset = { ...documentMock.documentElement.dataset };
  const initialLang = documentMock.documentElement.lang;
  for (const fn of listeners.DOMContentLoaded ?? []) fn();

  return {
    initialDataset,
    initialLang,
    document: documentMock,
    brandHref: brandAttrs.href,
    homeHref: homeAttrs.href,
    heading: titleEl.textContent,
    text: textEl.textContent,
    homeText: homeEl.textContent,
    langLabel: langAttrs["aria-label"],
    langValue: langEl.value,
    langSelectedValues: langOptions
      .filter((opt) => opt.getAttribute("selected") !== null)
      .map((opt) => opt.value),
    themeLabel: themeAttrs["aria-label"],
    themeOptionTexts: themeOptions.map((opt) => opt.textContent),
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
      expect(res.brandHref).toBe("/zh/");
      expect(res.homeHref).toBe("/zh/");
      expect(res.heading).toBe(zh.notFound.title);
      expect(res.text).toBe(zh.notFound.text);
      expect(res.homeText).toBe(zh.notFound.home);
      expect(res.langLabel).toBe(zh.languageLabel);
      expect(res.langValue).toBe("/zh/404.html");
      expect(res.langSelectedValues).toEqual(["/zh/404.html"]);
      expect(res.themeLabel).toBe(zh.theme.label);
      expect(res.themeOptionTexts).toEqual([zh.theme.system, zh.theme.light, zh.theme.dark]);
    }
  });

  it("switches to Japanese (ja) for ja and ja-JP locales", () => {
    for (const lang of ["ja", "ja-JP", "ja-JP-u-ca-japanese-x-lvariant-JP"]) {
      const res = runNotFoundScript(lang);
      expect(res.initialDataset.site404).toBe("ja");
      expect(res.initialLang).toBe("ja");
      expect(res.document.documentElement.lang).toBe("ja");
      expect(res.document.documentElement.dataset.site404).toBe("ready");
      expect(res.brandHref).toBe("/ja/");
      expect(res.homeHref).toBe("/ja/");
      expect(res.heading).toBe(ja.notFound.title);
      expect(res.text).toBe(ja.notFound.text);
      expect(res.homeText).toBe(ja.notFound.home);
      expect(res.langLabel).toBe(ja.languageLabel);
      expect(res.langValue).toBe("/ja/404.html");
      expect(res.langSelectedValues).toEqual(["/ja/404.html"]);
      expect(res.themeLabel).toBe(ja.theme.label);
      expect(res.themeOptionTexts).toEqual([ja.theme.system, ja.theme.light, ja.theme.dark]);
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
    expect(res.langLabel).toBe(ru.languageLabel);
    expect(res.langValue).toBe("/ru/404.html");
    expect(res.langSelectedValues).toEqual(["/ru/404.html"]);
    expect(res.themeLabel).toBe(ru.theme.label);
    expect(res.themeOptionTexts).toEqual([ru.theme.system, ru.theme.light, ru.theme.dark]);
  });

  it("keeps English for en-US and unsupported locales", () => {
    for (const lang of ["en-US", "zh-TW", "de-DE"]) {
      const res = runNotFoundScript(lang);
      expect(res.initialDataset.site404).toBe("en");
      expect(res.document.documentElement.lang).toBe("en");
      expect(res.homeHref).toBe("/");
      expect(res.heading).toBe("Page not found");
      expect(res.langLabel).toBe("Language");
      expect(res.langValue).toBe("/404.html?lang=en");
      expect(res.langSelectedValues).toEqual(["/404.html?lang=en"]);
      expect(res.themeLabel).toBe("Theme");
    }
  });

  it("keeps English when ?lang=en is explicitly requested even in ru, zh, or ja browsers", () => {
    for (const lang of ["ru-RU", "zh-CN", "ja-JP"]) {
      const res = runNotFoundScript(lang, "?lang=en");
      expect(res.initialDataset.site404).toBe("en");
      expect(res.initialLang).toBe("en");
      expect(res.document.documentElement.lang).toBe("en");
      expect(res.brandHref).toBe("/");
      expect(res.homeHref).toBe("/");
      expect(res.heading).toBe("Page not found");
      expect(res.langLabel).toBe("Language");
      expect(res.langValue).toBe("/404.html?lang=en");
      expect(res.langSelectedValues).toEqual(["/404.html?lang=en"]);
      expect(res.themeLabel).toBe("Theme");
    }
  });
});
