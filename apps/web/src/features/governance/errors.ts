import type { Locale } from "@dopusk/i18n";
import { translate } from "@dopusk/i18n/client";
import { getErrorDisplay, parseApiError } from "../../lib/errors";

export function governanceErrorDisplay(error: unknown, locale: Locale, decision = false) {
  const display = getErrorDisplay(error, locale);
  const { reason } = parseApiError(error);
  const key =
    reason === "already_requested"
      ? "governance.error.alreadyRequested"
      : decision && reason === "already_decided"
        ? "governance.error.alreadyDecided"
        : decision && reason === "stale_revision"
          ? "governance.error.stale"
          : null;
  if (!key) return display;
  const description = translate(locale, key);
  return { ...display, title: description, description };
}
