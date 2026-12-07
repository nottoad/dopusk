import type { IssueVpnProfilePayload } from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export function vpnGrantDevicesQueryOptions(id: number) {
  return queryOptions({
    queryKey: ["grants", id, "vpn-devices"],
    queryFn: async ({ signal }) =>
      unwrapEden(await api.api.grants({ id }).devices.get({ fetch: { signal } })),
  });
}

export function orderVpnProfileMutationOptions() {
  return mutationOptions({
    mutationFn: async ({
      id,
      body,
      signal,
    }: {
      id: number;
      body: IssueVpnProfilePayload;
      signal: AbortSignal;
    }) => unwrapEden(await api.api.grants({ id })["vpn-profile"].post(body, { fetch: { signal } })),
  });
}

export async function pickupVpnProfile(id: number, signal: AbortSignal) {
  return unwrapEden(
    await api.api.vpn.devices({ id }).pickup.post(undefined, { fetch: { signal } }),
  );
}
