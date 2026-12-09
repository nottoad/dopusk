// @vitest-environment node
import type { Browser } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";
import screensConfig from "../playwright.screens.config";
import { newStandContext, SCREENSHOT_LOCALES } from "../screens/support";

describe("documentation screenshot capture configuration", () => {
  it("defaults to English browser locale in Playwright screens config", () => {
    expect(screensConfig.use?.locale).toBe("en-US");
    const screensProject = screensConfig.projects?.find((project) => project.name === "screens");
    expect(screensProject).toBeDefined();
    expect(screensProject?.use?.locale ?? screensConfig.use?.locale).toBe("en-US");
  });

  it("keeps screenshots to English and Russian and uses the matching browser locale", async () => {
    expect(SCREENSHOT_LOCALES).toEqual(["en", "ru"]);
    const newContext = vi.fn<Browser["newContext"]>();
    const browserLocales = [];
    for (const locale of SCREENSHOT_LOCALES) {
      await newStandContext({ newContext }, { locale, theme: "light" });
      browserLocales.push([locale, newContext.mock.lastCall?.[0]?.locale]);
    }
    expect(browserLocales).toEqual([
      ["en", "en-US"],
      ["ru", "ru-RU"],
    ]);
  });
});
