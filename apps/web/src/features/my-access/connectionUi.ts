import type { MyGrant } from "@dopusk/contract";

export interface DatabaseConnectionUi {
  open?: boolean;
  database?: string;
}

export function reconcileConnectionUi(
  prev: Readonly<Record<number, DatabaseConnectionUi>>,
  grants: readonly MyGrant[],
): Record<number, DatabaseConnectionUi> {
  const next: Record<number, DatabaseConnectionUi> = {};
  for (const { id, databaseConnection } of grants) {
    const ui = prev[id];
    if (!databaseConnection || !ui) continue;

    const { database, ...remaining } = ui;
    next[id] =
      database !== undefined && !databaseConnection.databases?.includes(database) ? remaining : ui;
  }
  return Object.entries(prev).every(([id, ui]) => next[Number(id)] === ui) ? prev : next;
}
