import { afterEach, describe, expect, it } from "bun:test";
import { ja } from "../src/catalog/ja";
import {
  type CatalogTier,
  createCatalogStore,
  getReasonText,
  isLocaleLoaded,
  type LocaleMessages,
  loadLocale,
  translate,
} from "../src/client";
import type { Locale } from "../src/types";

describe("@dopusk/i18n/client", () => {
  it("serves the first screens from the core catalog and the other pages after the rest", async () => {
    expect(translate("ja", "nav.home")).toBe("nav.home");

    await loadLocale("ja");
    expect(isLocaleLoaded("ja", "core")).toBe(true);
    expect(isLocaleLoaded("ja", "all")).toBe(false);
    expect(translate("ja", "nav.home")).toBe(ja["nav.home"]);
    expect(getReasonText("ja", "connector", "smtp_insecure")).toBe(
      ja["reason.connector.smtp_insecure"],
    );
    expect(getReasonText("ja", "connector", "no_such_code")).toBe(ja["reason.connector.unknown"]);
    expect(translate("ja", "audit.title")).toBe("audit.title");

    await loadLocale("ja", "all");
    expect(isLocaleLoaded("ja", "all")).toBe(true);
    expect(translate("ja", "audit.title")).toBe(ja["audit.title"]);
  });

  it("shares an import in flight and imports again after a failed one", async () => {
    const calls: string[] = [];
    let offline = true;
    const store = createCatalogStore(
      async (locale: Locale, tier: CatalogTier): Promise<LocaleMessages> => {
        calls.push(`${locale}.${tier}`);
        if (offline) throw new Error("offline");
        return tier === "core" ? { "nav.home": "Home" } : { "audit.title": "Audit" };
      },
    );

    const failed = await Promise.allSettled([store.load("ru"), store.load("ru")]);
    expect(failed.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(calls).toEqual(["ru.core"]);
    expect(store.isLoaded("ru", "core")).toBe(false);

    offline = false;
    await Promise.all([store.load("ru", "all"), store.load("ru", "all")]);
    expect(calls).toEqual(["ru.core", "ru.core", "ru.rest"]);
    expect(store.isLoaded("ru", "all")).toBe(true);
    expect(store.catalog("ru")).toEqual({ "nav.home": "Home", "audit.title": "Audit" });

    await store.load("ru", "all");
    expect(calls).toHaveLength(3);
  });

  it("takes registered messages without an import", async () => {
    const store = createCatalogStore(async () => {
      throw new Error("not expected");
    });

    store.register("en", "core", { "nav.home": "Home" });

    await store.load("en");
    expect(store.catalog("en")).toEqual({ "nav.home": "Home" });
  });

  describe("prototype pollution", () => {
    const KEY = "nav.home";
    const polluted: LocaleMessages = { [KEY]: "polluted" };
    const importPolluted = async (): Promise<LocaleMessages> => polluted;

    afterEach(() => {
      Reflect.deleteProperty(Object.prototype, KEY);
      Reflect.deleteProperty(Object, KEY);
    });

    it("never writes into Object.prototype through a locale name, and refuses it", async () => {
      const store = createCatalogStore(importPolluted);
      const names = ["__proto__", "constructor", "prototype"];

      const results = await Promise.allSettled(
        names.flatMap((name) => {
          const locale = name as Locale;
          return [
            Promise.resolve().then(() => store.register(locale, "core", polluted)),
            store.load(locale, "all"),
          ];
        }),
      );

      expect(Object.hasOwn(Object.prototype, KEY)).toBe(false);
      expect(Object.hasOwn(Object, KEY)).toBe(false);
      expect(({} as Record<string, unknown>)[KEY]).toBeUndefined();
      expect(results.map((result) => result.status)).toEqual(results.map(() => "rejected"));
      for (const name of names) {
        expect(store.isLoaded(name as Locale, "core")).toBe(false);
      }
    });

    it("drops prototype keys from the messages instead of copying them", () => {
      const store = createCatalogStore(importPolluted);
      const messages: LocaleMessages = JSON.parse(
        `{"__proto__":{"${KEY}":"polluted"},"constructor":"x","prototype":"y","audit.title":"Audit"}`,
      );

      store.register("en", "core", messages);

      expect(Object.getPrototypeOf(store.catalog("en"))).toBeNull();
      expect(Object.keys(store.catalog("en"))).toEqual(["audit.title"]);
      expect(({} as Record<string, unknown>)[KEY]).toBeUndefined();
      expect(store.catalog("en")[KEY]).toBeUndefined();
    });
  });
});
