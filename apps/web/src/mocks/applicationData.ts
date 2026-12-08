import type { ApplicationDetail, ApplicationSummary } from "@dopusk/contract";

const ID_PREFIX = "00000000-0000-4000-8000-00000000a0";

export const BILLING_APPLICATION: ApplicationSummary = {
  id: `${ID_PREFIX}81`,
  slug: "billing",
  name: "Billing",
  mark: "5",
};

export const GRAFANA_APPLICATION: ApplicationSummary = {
  id: `${ID_PREFIX}82`,
  slug: "grafana",
  name: "Grafana",
  mark: "2",
};

export const PLATFORM_APPLICATION: ApplicationSummary = {
  id: `${ID_PREFIX}83`,
  slug: "platform",
  name: "Platform",
  mark: null,
};

const CREATED_AT = "2026-11-20T09:30:00.000Z";

// The directory is shared by the catalog and application mocks, so a link change and a
// directory change see the same applications.
export const applicationDirectory: { items: ApplicationDetail[] } = {
  items: [
    {
      ...BILLING_APPLICATION,
      description: "Invoices, payments, and billing reports",
      entitlementsCount: 0,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    },
    { ...GRAFANA_APPLICATION, entitlementsCount: 0, createdAt: CREATED_AT, updatedAt: CREATED_AT },
    {
      ...PLATFORM_APPLICATION,
      description: "Shared platform services and repositories",
      entitlementsCount: 0,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    },
  ],
};

export function applicationSummary(id: string): ApplicationSummary | undefined {
  const item = applicationDirectory.items.find((entry) => entry.id === id);
  return item ? { id: item.id, slug: item.slug, name: item.name, mark: item.mark } : undefined;
}
