import type { ContractHandlers } from "@dopusk/contract";
import { getHierarchySettings, previewHierarchy, updateHierarchySettings } from "@dopusk/core";
import { getAuditCorrelationId } from "../audit";
import type { ErrorLogger } from "../http/errors";
import type { SettingsHandlersDeps } from "./index";

type HierarchyHandlerKeys = "hierarchy.get" | "hierarchy.update" | "hierarchy.preview";

export function createHierarchyHandlers(
  deps: Omit<SettingsHandlersDeps, "notify"> & { logger: ErrorLogger },
): Pick<ContractHandlers, HierarchyHandlerKeys> {
  return {
    "hierarchy.get": async ({ request }) => {
      const actor = await deps.resolveRequestActor(request);
      return getHierarchySettings(deps.db, actor, deps.config, deps.logger);
    },
    "hierarchy.update": async ({ request, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return updateHierarchySettings(deps.db, actor, deps.config, body, {
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        logger: deps.logger,
        secretValues: deps.secretValues,
      });
    },
    "hierarchy.preview": async ({ request, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return previewHierarchy(deps.db, actor, deps.config, body, {
        clock: deps.clock,
        logger: deps.logger,
      });
    },
  };
}
