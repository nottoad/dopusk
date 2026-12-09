import { REJECTION_REASONS } from "@dopusk/contract";
import { getCatalog, SUPPORTED_LOCALES, translate, WRITING_REASON_CODES } from "@dopusk/i18n";
import { describe, expect, it } from "vitest";
import { getErrorDisplay, parseApiError } from "../src/lib/errors";

// Same groups, in the same order, as the panel uses to resolve `details.reason` (lib/errors.ts).
const PANEL_REASON_GROUPS = ["auth", "cancel", "connector"] as const;

describe("rejection reasons", () => {
  it("have a text in every supported language for each code the API can send in details.reason", () => {
    const missing: string[] = [];
    for (const reason of REJECTION_REASONS) {
      for (const locale of SUPPORTED_LOCALES) {
        const catalog: Readonly<Record<string, string>> = getCatalog(locale);
        const found = PANEL_REASON_GROUPS.some((group) => {
          const codes: readonly string[] = WRITING_REASON_CODES[group];
          const text = catalog[`reason.${group}.${reason}`];
          return codes.includes(reason) && typeof text === "string" && text.trim().length > 0;
        });
        if (!found) missing.push(`${locale}:${reason}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("shows one generic text for a request refused without revealing the recipient's access", () => {
    const hidden = parseApiError(
      {
        code: "conflict",
        message: "The request cannot be sent for this person",
        details: { reason: "request_unavailable" },
      },
      409,
    );
    for (const locale of SUPPORTED_LOCALES) {
      const display = getErrorDisplay(hidden, locale);
      expect(display.description).toBe(translate(locale, "reason.auth.request_unavailable"));
      expect(display.fieldErrors).toEqual({});
      expect(display.description).not.toBe(translate(locale, "reason.auth.open_grant_exists"));
      expect(display.description).not.toBe(translate(locale, "reason.auth.already_requested"));
    }
  });

  it("explains a cross-origin refusal with its own text, not the visibility one", () => {
    const refused = parseApiError(
      {
        code: "forbidden",
        message: "Cross-origin requests are not allowed",
        details: { reason: "cross_origin_request" },
      },
      403,
    );
    for (const locale of SUPPORTED_LOCALES) {
      const display = getErrorDisplay(refused, locale);
      expect(display.code).toBe("forbidden");
      expect(display.description).toBe(translate(locale, "reason.auth.cross_origin_request"));
      expect(display.description).not.toBe(translate(locale, "reason.auth.visibility"));
    }
  });
});
