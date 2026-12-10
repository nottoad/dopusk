import { SUPPORTED_LOCALES } from "@dopusk/i18n";
import { expect, it } from "vitest";
import { formatRequestNumberPrefix } from "../../src/features/requests/requestFormatters";

it("numbers requests with № in Russian and with # in every other language", () => {
  for (const locale of SUPPORTED_LOCALES) {
    expect(formatRequestNumberPrefix(locale)).toBe(locale === "ru" ? "№\u00a0" : "#");
  }
});
