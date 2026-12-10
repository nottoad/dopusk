import type { ContractHandlers } from "@dopusk/contract";
import { decideGovernanceRequest, listGovernanceRequests } from "@dopusk/core";
import { getAuditCorrelationId } from "../audit";
import { type CatalogHandlersDeps, createCatalogMutationOptions } from "../catalog";
import { panelSystemsSettings } from "../panel-systems";

export function createGovernanceHandlers(
  deps: CatalogHandlersDeps,
): Pick<
  ContractHandlers,
  "governance.list" | "governance.approve" | "governance.reject" | "governance.cancel"
> {
  const catalogOptions = createCatalogMutationOptions(deps);
  const options = () => {
    const catalog = catalogOptions();
    return {
      catalog,
      panelSystems: panelSystemsSettings(deps.config),
      memberImport: {
        config: deps.config,
        outbox: catalog.outbox,
        clock: deps.clock,
        secretValues: deps.secretValues,
      },
      clock: deps.clock,
      secretValues: deps.secretValues,
      correlationId: getAuditCorrelationId(),
    };
  };
  return {
    "governance.list": async ({ request }) =>
      listGovernanceRequests(deps.db, await deps.resolveRequestActor(request)),
    "governance.approve": async ({ request, params, body }) =>
      decideGovernanceRequest(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        "approve",
        body,
        options(),
      ),
    "governance.reject": async ({ request, params, body }) =>
      decideGovernanceRequest(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        "reject",
        body,
        options(),
      ),
    "governance.cancel": async ({ request, params, body }) =>
      decideGovernanceRequest(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        "cancel",
        body,
        options(),
      ),
  };
}
