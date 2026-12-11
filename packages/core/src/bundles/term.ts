import type { CatalogTerm } from "@dopusk/contract";

function smallest(values: readonly (number | undefined)[]): number | undefined {
  const known = values.filter((value): value is number => value !== undefined);
  return known.length === 0 ? undefined : Math.min(...known);
}

// A package has one term for all of its access items: the intersection of their term policies.
// It is perpetual only when every item allows it, and its default and maximum durations are the
// shortest the items set, the default never exceeding the maximum.
export function bundleTerm(terms: readonly CatalogTerm[]): CatalogTerm {
  const maxDays = smallest(terms.map((term) => term.maxDays));
  const shortestDefault = smallest(terms.map((term) => term.defaultDays));
  const defaultDays =
    shortestDefault !== undefined && maxDays !== undefined
      ? Math.min(shortestDefault, maxDays)
      : shortestDefault;
  return {
    perpetual: terms.every((term) => term.perpetual),
    ...(defaultDays !== undefined ? { defaultDays } : {}),
    ...(maxDays !== undefined ? { maxDays } : {}),
  };
}

// A package can be requested while its own flag is on, it is not retired and none of its access
// items is retired; the items themselves need not be requestable on their own.
export function isBundleRequestable(
  bundle: { is_requestable: boolean; retired_at: Date | null },
  items: readonly { retired_at: Date | null }[],
): boolean {
  return (
    bundle.is_requestable &&
    bundle.retired_at === null &&
    items.every((item) => item.retired_at === null)
  );
}
