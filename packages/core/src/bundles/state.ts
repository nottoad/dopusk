import type { BundleComponentState, BundleGrantState } from "@dopusk/contract";

// A component follows its grant while the package holds it; a hold released while the package is
// still active leaves it removed.
export function componentState(
  source: { released: boolean },
  grantStatus: string,
): BundleComponentState {
  if (source.released) {
    return "removed";
  }
  switch (grantStatus) {
    case "pending":
      return "pending";
    case "active":
      return "applied";
    case "failed":
      return "failed";
    default:
      return "removed";
  }
}

// The state of a package grant is derived from the components it still holds: every one failed,
// some failed while the rest is applied or still in progress, some still in progress, or all applied.
export function bundleGrantState(
  status: string,
  components: readonly BundleComponentState[],
): BundleGrantState {
  if (status === "revoked") {
    return "revoked";
  }
  const held = components.filter((state) => state !== "removed");
  if (held.some((state) => state === "failed")) {
    return held.every((state) => state === "failed") ? "failed" : "partial_failed";
  }
  return held.some((state) => state === "pending") ? "provisioning" : "active";
}
