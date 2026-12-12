import type { BundleComponentState, BundleGrant, BundleGrantState } from "@dopusk/contract";
import type { StatusShape, StatusTone } from "@dopusk/ui";
import type { useI18n } from "../../lib/i18n";

export function getBundleStateBadge(
  state: BundleGrantState,
  t: ReturnType<typeof useI18n>["t"],
): { label: string; tone: StatusTone; shape: StatusShape } {
  switch (state) {
    case "active":
      return { label: t("bundles.state.active"), tone: "default", shape: "check" };
    case "provisioning":
      return { label: t("bundles.state.provisioning"), tone: "now", shape: "progress" };
    case "partial_failed":
      return { label: t("bundles.state.partial_failed"), tone: "warn", shape: "cross" };
    case "failed":
      return { label: t("bundles.state.failed"), tone: "err", shape: "cross" };
    case "revoked":
      return { label: t("bundles.state.revoked"), tone: "muted", shape: "cross" };
  }
}

export function getBundleComponentBadge(
  state: BundleComponentState,
  t: ReturnType<typeof useI18n>["t"],
): { label: string; tone: StatusTone; shape: StatusShape } {
  switch (state) {
    case "applied":
      return { label: t("bundles.component.applied"), tone: "default", shape: "check" };
    case "pending":
      return { label: t("bundles.component.pending"), tone: "now", shape: "progress" };
    case "failed":
      return { label: t("bundles.component.failed"), tone: "err", shape: "cross" };
    case "removed":
      return { label: t("bundles.component.removed"), tone: "muted", shape: "cross" };
  }
}

export function matchesBundleGrantQuery(grant: BundleGrant, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  if (
    grant.bundle.name.toLowerCase().includes(normalizedQuery) ||
    grant.bundle.code.toLowerCase().includes(normalizedQuery)
  ) {
    return true;
  }
  return grant.components.some(
    (c) =>
      c.entitlement.name.toLowerCase().includes(normalizedQuery) ||
      c.entitlement.code.toLowerCase().includes(normalizedQuery) ||
      c.entitlement.system.name.toLowerCase().includes(normalizedQuery),
  );
}
