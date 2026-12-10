import { AUDIT_OBJECT_TYPES } from "@dopusk/contract";

export type RequestReference = {
  source: string;
  path: string;
  requestId: number;
  itemId?: number;
};

const idKinds: Readonly<Record<string, string>> = {
  accountId: "account",
  actorId: "actor",
  appId: "application",
  campaignId: "campaign",
  entitlementId: "entitlement",
  grantId: "grant",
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
      collectReferences(entry, source, references, ids, `${path}${selector}`);
    });
    return;
  }
  const record = recordOf(value);
  if (!record) return;
  if (source === "POST /api/requests" && path === "$") {
    const requestId = numericId(record.id);
    if (requestId !== undefined) references.push({ source, path: "$.id", requestId });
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
    if (/^(id|.*Id|.*Ids)$/.test(key) && key !== "id" && key !== "externalId") {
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
    collectReferences(nested, source, references, ids, childPath);
  }
}
