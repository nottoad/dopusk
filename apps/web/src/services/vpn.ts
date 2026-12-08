import type { IssueVpnProfilePayload } from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const vpnKeys = {
  grantDevices: (id: number) => ["grants", id, "vpn-devices"] as const,
  personDevices: (id: number) => ["people", id, "vpn-devices"] as const,
};

export function vpnGrantDevicesQueryOptions(id: number) {
  return queryOptions({
    queryKey: vpnKeys.grantDevices(id),
    queryFn: async ({ signal }) =>
      unwrapEden(await api.api.grants({ id }).devices.get({ fetch: { signal } })),
  });
}

export function personVpnDevicesQueryOptions(id: number) {
  return queryOptions({
    queryKey: vpnKeys.personDevices(id),
    queryFn: async ({ signal }) =>
      unwrapEden(await api.api.people({ id })["vpn-devices"].get({ fetch: { signal } })),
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

export function revokeVpnDeviceMutationOptions() {
  return mutationOptions({
    mutationFn: async (id: number) => unwrapEden(await api.api.vpn.devices({ id }).delete()),
  });
}

export async function pickupVpnProfile(id: number, signal: AbortSignal) {
  return unwrapEden(
    await api.api.vpn.devices({ id }).pickup.post(undefined, { fetch: { signal } }),
  );
}
