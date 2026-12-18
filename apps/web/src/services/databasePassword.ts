import type { DatabasePasswordOrderBody } from "@dopusk/contract";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export async function orderDatabasePassword(
  id: number,
  body: DatabasePasswordOrderBody,
  signal: AbortSignal,
) {
  return unwrapEden(
    await api.api.grants({ id })["database-password"].post(body, { fetch: { signal } }),
  );
}

export async function pickupDatabasePassword(id: number, signal: AbortSignal) {
  return unwrapEden(
    await api.api["database-passwords"]({ id }).pickup.post(undefined, { fetch: { signal } }),
  );
}
