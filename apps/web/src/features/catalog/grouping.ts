import type { ApplicationSummary, CatalogNameParts } from "@dopusk/contract";

export type CatalogGroupMode = "app" | "system";
export type CatalogGroupKind = "app" | "system";

export const CATALOG_GROUP_THRESHOLD = 7;

export const CATALOG_GROUP_MODE_STORAGE_KEY = "dopusk.catalog.groupMode";
export const CATALOG_ADMIN_GROUP_MODE_STORAGE_KEY = "dopusk.catalogAdmin.groupMode";

export interface CatalogGroupableItem {
  code: string;
  name: string;
  nameParts?: CatalogNameParts;
  application?: ApplicationSummary;
  system: {
    code: string;
    name: string;
  };
}

export interface CatalogRowGroup<T> {
  key: string;
  title: string;
  groupKind: CatalogGroupKind;
  // Set when the directory names the group.
  application?: ApplicationSummary;
  rows: T[];
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

interface IndexedEntry<T> {
  row: T;
  item: CatalogGroupableItem;
}

interface NamedGroup<T> {
  key: string;
  title: string;
  application?: ApplicationSummary;
  entries: IndexedEntry<T>[];
}

function compareEntriesByRole<T>(a: IndexedEntry<T>, b: IndexedEntry<T>): number {
  return (
    (a.item.nameParts?.rank ?? 0) - (b.item.nameParts?.rank ?? 0) ||
    compareText(a.item.nameParts?.role ?? "", b.item.nameParts?.role ?? "") ||
    compareText(a.item.name, b.item.name) ||
    compareText(a.item.code, b.item.code)
  );
}

export function groupCatalogRows<T>(
  rows: readonly T[],
  getItem: (row: T) => CatalogGroupableItem,
  options: {
    mode: CatalogGroupMode;
  },
): CatalogRowGroup<T>[] {
  if (options.mode === "system") {
    const groups: CatalogRowGroup<T>[] = [];
    const byCode = new Map<string, CatalogRowGroup<T>>();
    for (const row of rows) {
      const sys = getItem(row).system;
      let grp = byCode.get(sys.code);
      if (!grp) {
        grp = {
          key: `sys:${sys.code}`,
          title: sys.name,
          groupKind: "system",
          rows: [],
        };
        byCode.set(sys.code, grp);
        groups.push(grp);
      }
      grp.rows.push(row);
    }
    return groups;
  }

  const appBuckets = new Map<string, { title: string; entries: IndexedEntry<T>[] }>();
  const directoryBuckets = new Map<
    string,
    { application: ApplicationSummary; entries: IndexedEntry<T>[] }
  >();
  const systemBuckets = new Map<string, { code: string; title: string; rows: T[] }>();

  for (const row of rows) {
    const item = getItem(row);
    const entry = { row, item };
    // An application of the directory names the group; otherwise the name is parsed.
    const application = item.application;
    if (application) {
      let bucket = directoryBuckets.get(application.id);
      if (!bucket) {
        bucket = { application, entries: [] };
        directoryBuckets.set(application.id, bucket);
      }
      bucket.entries.push(entry);
      continue;
    }
    const parts = item.nameParts;
    if (!parts) {
      let sysBucket = systemBuckets.get(item.system.code);
      if (!sysBucket) {
        sysBucket = {
          code: item.system.code,
          title: item.system.name,
          rows: [],
        };
        systemBuckets.set(item.system.code, sysBucket);
      }
      sysBucket.rows.push(row);
      continue;
    }
    const key = JSON.stringify([parts.app, parts.env, parts.team]);
    let bucket = appBuckets.get(key);
    if (!bucket) {
      bucket = {
        title: [parts.app, parts.env, parts.team].filter(Boolean).join(" · "),
        entries: [],
      };
      appBuckets.set(key, bucket);
    }
    bucket.entries.push(entry);
  }

  const namedGroups: NamedGroup<T>[] = [
    ...[...directoryBuckets.values()].map((bucket) => ({
      key: `application:${bucket.application.id}`,
      title: bucket.application.name,
      application: bucket.application,
      entries: bucket.entries,
    })),
    ...[...appBuckets.entries()].map(([key, bucket]) => ({
      key: `app:${key}`,
      title: bucket.title,
      entries: bucket.entries,
    })),
  ];

  const sortedAppGroups: CatalogRowGroup<T>[] = namedGroups
    .sort((a, b) => compareText(a.title, b.title))
    .map(({ application, entries, ...group }) => ({
      ...group,
      groupKind: "app",
      ...(application ? { application } : {}),
      rows: [...entries].sort(compareEntriesByRole).map((entry) => entry.row),
    }));

  const sortedSystemGroups: CatalogRowGroup<T>[] = Array.from(systemBuckets.values())
    .sort((a, b) => compareText(a.title, b.title) || compareText(a.code, b.code))
    .map((bucket) => ({
      key: `sys:${bucket.code}`,
      title: bucket.title,
      groupKind: "system",
      rows: bucket.rows,
    }));

  return [...sortedAppGroups, ...sortedSystemGroups];
}

export function readStoredGroupMode(storageKey: string): CatalogGroupMode {
  if (typeof window === "undefined") return "app";
  try {
    return window.localStorage.getItem(storageKey) === "system" ? "system" : "app";
  } catch {
    return "app";
  }
}

export function writeStoredGroupMode(storageKey: string, mode: CatalogGroupMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey, mode);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}
