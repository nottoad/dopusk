import type { Coverage } from "@dopusk/contract";
import { formatUtcDate } from "@dopusk/i18n";
import { StatusBadge } from "@dopusk/ui";
import { useI18n } from "../../lib/i18n";
import { ActionHint } from "../lists/ActionHint";
import { accessLevelLabel } from "../request-form/accessLevel";

export function CoverageBadge({
  covered,
  id,
  redundant = false,
}: {
  covered: Coverage;
  id?: string;
  redundant?: boolean;
}) {
  const { t, locale } = useI18n();
  let label = t(redundant ? "coverage.alsoVia" : "coverage.grantedVia", { name: covered.by.name });
  if (covered.until) {
    label = t("coverage.until", { label, date: formatUtcDate(covered.until, locale) });
  }
  if (covered.level && !redundant) {
    label = t("coverage.level", { label, level: accessLevelLabel(covered.level, t) });
  }
  return (
    <span className="coverage-badge">
      <span id={id}>
        <StatusBadge label={label} tone="muted" shape="check" />
      </span>
      <ActionHint text={t(`coverage.source.${covered.source}`)} />
    </span>
  );
}
