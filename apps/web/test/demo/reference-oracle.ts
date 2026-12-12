import { AUDIT_OBJECT_TYPES } from "@dopusk/contract";

export type RequestReference = {
  source: string;
  path: string;
  requestId: number;
  itemId?: number;
};

type ObjectKind = "other" | "request-list" | "request" | "request-item";

const requestRoutes: readonly {
  method: string;
  path: RegExp;
  root: ObjectKind;
  items: ObjectKind;
}[] = [
  { method: "GET", path: /^\/api\/requests$/, root: "request-list", items: "request" },
  { method: "GET", path: /^\/api\/requests\/\d+$/, root: "request", items: "request-item" },
  { method: "POST", path: /^\/api\/requests$/, root: "request", items: "request-item" },
  {
    method: "POST",
    path: /^\/api\/requests\/\d+\/archive$/,
    root: "request",
    items: "request-item",
  },
  {
    method: "POST",
    path: /^\/api\/requests\/\d+\/cancel$/,
    root: "request",
    items: "request-item",
  },
];

function requestRoute(source: string) {
  const [method, url] = source.split(" ");
  const pathname = url?.split("?")[0] ?? "";
  if (!/^\/api\/requests(?:\/|$)/.test(pathname)) return undefined;
  const route = requestRoutes.find((entry) => entry.method === method && entry.path.test(pathname));
  if (!route) throw new Error(`Unclassified request route ${source}`);
  return route;
}

const idKinds: Readonly<Record<string, string>> = {
  accountId: "account",
  actorId: "actor",
  appId: "application",
  bundleGrantId: "bundle grant",
  bundleId: "access bundle",
  campaignId: "campaign",
  entitlementId: "entitlement",
  grantId: "grant",
  heldBundleGrantId: "bundle grant",
  installationId: "installation",
  personId: "person",
  runId: "reconciliation run",
  systemId: "system",
};

function numericId(value: unknown): number | undefined {
  const number =
    typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : undefined;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

export function referenceKey(ref: RequestReference): string {
  return `${ref.source} ${ref.path}=${ref.requestId}${ref.itemId === undefined ? "" : `:${ref.itemId}`}`;
}

export function collectReferences(
  value: unknown,
  source: string,
  references: RequestReference[],
  ids: Set<number>,
  path = "$",
  kind: ObjectKind = requestRoute(source)?.root ?? "other",
  parentRequestId?: number,
): void {
  if (Array.isArray(value)) {
    const identities = new Set<string>();
    value.forEach((entry, index) => {
      const record = recordOf(entry);
      const identity = record?.id ?? record?.itemId;
      const selector =
        typeof identity === "number" || typeof identity === "string"
          ? `[${record?.id === identity ? "id" : "itemId"}=${identity}]`
          : `[${index}]`;
      if (identities.has(selector))
        throw new Error(`Duplicate record ${source}:${path}${selector}`);
      identities.add(selector);
      collectReferences(
        entry,
        source,
        references,
        ids,
        `${path}${selector}`,
        kind,
        parentRequestId,
      );
    });
    return;
  }
  const record = recordOf(value);
  if (!record) return;
  if (kind === "request") {
    const requestId = numericId(record.id);
    if (requestId !== undefined) references.push({ source, path: `${path}.id`, requestId });
  } else if (kind === "request-item" && parentRequestId !== undefined) {
    const itemId = numericId(record.id);
    if (itemId !== undefined)
      references.push({ source, path: `${path}.id`, requestId: parentRequestId, itemId });
  }
  if (record.objectType === "request_item") {
    const details = recordOf(record.details);
    const requestId = numericId(details?.requestId);
    const itemId = numericId(record.objectId);
    if (requestId !== undefined && itemId !== undefined)
      references.push({ source, path: `${path}.details.requestId+objectId`, requestId, itemId });
  }
  for (const [key, nested] of Object.entries(record)) {
    const childPath = `${path}.${key}`;
    if (
      /^(id|.*Id|.*Ids)$/.test(key) &&
      key !== "id" &&
      key !== "externalId" &&
      !(
        key === "requestId" &&
        record.status === "pending" &&
        /^(PATCH \/api\/admin\/(?:entitlements|panel-systems)\/|POST \/api\/admin\/catalog\/import\/members)/.test(
          source,
        )
      )
    ) {
      const values = Array.isArray(nested) ? nested : [nested];
      const numbers = values.map(numericId);
      if (numbers.some((id) => id !== undefined)) {
        const kind = /requestids?$/i.test(key)
          ? "request"
          : /itemids?$/i.test(key)
            ? "request_item"
            : key === "objectId" &&
                typeof record.objectType === "string" &&
                AUDIT_OBJECT_TYPES.some((objectType) => objectType === record.objectType)
              ? record.objectType
              : idKinds[key.endsWith("Ids") ? key.slice(0, -1) : key];
        if (!kind) throw new Error(`Unclassified ID key ${source}:${childPath}`);
        for (const [index, id] of numbers.entries()) {
          if (id === undefined) continue;
          if (kind === "request" || kind === "request_item") ids.add(id);
          if (kind === "request") {
            references.push({
              source,
              path: Array.isArray(nested) ? `${childPath}[${index}]` : childPath,
              requestId: id,
            });
          }
        }
      }
    }
    if (key === "requestId" || key.endsWith("RequestId")) {
      const prefix = key === "requestId" ? "" : key.slice(0, -"RequestId".length);
      const requestId = numericId(nested);
      for (const itemKey of prefix ? [`${prefix}ItemId`] : ["itemId", "requestItemId"]) {
        const itemId = numericId(record[itemKey]);
        if (requestId !== undefined && itemId !== undefined)
          references.push({ source, path: `${childPath}+${itemKey}`, requestId, itemId });
      }
    }
    const route = requestRoute(source);
    const childKind = key === "items" && route?.root === kind ? route.items : "other";
    collectReferences(nested, source, references, ids, childPath, childKind, numericId(record.id));
  }
}

export function governanceReferences(request: import("@dopusk/contract").GovernanceRequest) {
  const entitlements = [
    request.entitlementId,
    ...(Array.isArray(request.summary.entitlementIds) ? request.summary.entitlementIds : []),
    ...(Array.isArray(request.summary.entitlements)
      ? request.summary.entitlements.map((entry: unknown) => recordOf(entry)?.id)
      : []),
  ];
  return {
    id: request.id,
    people: [request.initiatedBy, request.decidedBy].filter((id): id is number => id !== null),
    systems: request.systemId === null ? [] : [request.systemId],
    entitlements: entitlements.filter((id): id is number => typeof id === "number"),
  };
}
