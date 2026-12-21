import type { MyGrant } from "@dopusk/contract";

export function reconcileConnectionDatabase(
  prev: Readonly<Record<number, string>>,
  grants: readonly MyGrant[],
): Record<number, string> {
  const next: Record<number, string> = {};
  for (const { id, status, databaseConnection } of grants) {
    const database = prev[id];
    if (
      database === undefined ||
      status !== "active" ||
      databaseConnection?.auth.method !== "iam" ||
      !databaseConnection.databases?.includes(database)
    ) {
      continue;
    }
    next[id] = database;
  }
  return Object.entries(prev).every(([id, database]) => next[Number(id)] === database)
    ? (prev as Record<number, string>)
    : next;
}
