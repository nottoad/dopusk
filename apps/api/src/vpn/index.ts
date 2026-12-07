import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  type Clock,
  listGrantVpnDevices,
  listPersonVpnDevices,
  type OutboxService,
  pickupVpnProfile,
  requestVpnProfile,
  revokeVpnDevice,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { getAuditCorrelationId } from "../audit";

interface VpnHandlersDeps {
  db: DopuskDatabase;
  systems: AppConfig["systems"];
  clock: Clock;
  outbox: OutboxService;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
}

type VpnRoute =
  | "vpn.sendProfile"
  | "vpn.pickupProfile"
  | "vpn.grantDevices"
  | "vpn.personDevices"
  | "vpn.revokeDevice";

export function createVpnHandlers(deps: VpnHandlersDeps): Pick<ContractHandlers, VpnRoute> {
  const options = () => ({
    systems: deps.systems,
    clock: deps.clock,
    outbox: deps.outbox,
    secretValues: deps.secretValues,
    correlationId: getAuditCorrelationId(),
  });

  return {
    "vpn.sendProfile": async ({ request, params, body }) =>
      requestVpnProfile(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        body?.delivery === "download" ? body : { delivery: "email" },
        options(),
      ),
    "vpn.pickupProfile": async ({ request, params }) =>
      pickupVpnProfile(deps.db, await deps.resolveRequestActor(request), params.id, options()),
    "vpn.grantDevices": async ({ request, params }) =>
      listGrantVpnDevices(deps.db, await deps.resolveRequestActor(request), params.id, deps),
    "vpn.personDevices": async ({ request, params }) =>
      listPersonVpnDevices(deps.db, await deps.resolveRequestActor(request), params.id),
    "vpn.revokeDevice": async ({ request, params }) =>
      revokeVpnDevice(deps.db, await deps.resolveRequestActor(request), params.id, options()),
  };
}
