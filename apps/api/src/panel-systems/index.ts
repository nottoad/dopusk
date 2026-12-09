import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers, PanelSystem } from "@dopusk/contract";
import {
  type Actor,
  AppError,
  type Clock,
  createPanelSystem,
  disablePanelSystem,
  enablePanelSystem,
  getPanelSystem,
  listPanelSystems,
  type PanelSystemOptions,
  type PanelSystemRecord,
  type PanelSystemsSettings,
  panelSecretStatuses,
  requireAdmin,
  updatePanelSystem,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { getAuditCorrelationId } from "../audit";

export interface PanelSystemHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
}

export type PanelSystemHandlerKeys =
  | "adminPanelSystems.list"
  | "adminPanelSystems.create"
  | "adminPanelSystems.get"
  | "adminPanelSystems.update"
  | "adminPanelSystems.enable"
  | "adminPanelSystems.disable";

export function panelSystemsSettings(config: AppConfig): PanelSystemsSettings {
  return {
    enabled: config.panelSystems?.enabled === true,
    allowedHosts: config.panelSystems?.allowedHosts ?? [],
  };
}

export function createPanelSystemHandlers(
  deps: PanelSystemHandlersDeps,
): Pick<ContractHandlers, PanelSystemHandlerKeys> {
  const settings = panelSystemsSettings(deps.config);
  const { db } = deps;
  const options = (): PanelSystemOptions => ({
    clock: deps.clock,
    correlationId: getAuditCorrelationId(),
    secretValues: deps.secretValues,
  });
  // The worker answers a credential file reference only with found or missing; the value is read
  // nowhere but in the worker.
  const toPanelSystem = async (record: PanelSystemRecord): Promise<PanelSystem> => ({
    ...record,
    secretStatus: (await panelSecretStatuses(db, [record.id])).get(record.id) ?? {},
  });

  return {
    "adminPanelSystems.list": async ({ request }) => {
      requireAdmin(await deps.resolveRequestActor(request));
      const records = await listPanelSystems(db);
      const statuses = await panelSecretStatuses(
        db,
        records.map((record) => record.id),
      );
      return {
        items: records.map((record) => ({
          ...record,
          secretStatus: statuses.get(record.id) ?? {},
        })),
      };
    },
    "adminPanelSystems.create": async ({ request, body }) =>
      toPanelSystem(
        await createPanelSystem(
          db,
          await deps.resolveRequestActor(request),
          settings,
          body,
          options(),
        ),
      ),
    "adminPanelSystems.get": async ({ request, params }) => {
      requireAdmin(await deps.resolveRequestActor(request));
      const record = await getPanelSystem(db, params.id);
      if (!record) {
        throw new AppError("not_found", "Panel system not found");
      }
      return toPanelSystem(record);
    },
    "adminPanelSystems.update": async ({ request, params, body }) =>
      toPanelSystem(
        await updatePanelSystem(
          db,
          await deps.resolveRequestActor(request),
          settings,
          params.id,
          body,
          options(),
        ),
      ),
    "adminPanelSystems.enable": async ({ request, params }) =>
      toPanelSystem(
        await enablePanelSystem(
          db,
          await deps.resolveRequestActor(request),
          settings,
          params.id,
          options(),
        ),
      ),
    "adminPanelSystems.disable": async ({ request, params }) =>
      toPanelSystem(
        await disablePanelSystem(db, await deps.resolveRequestActor(request), params.id, options()),
      ),
  };
}
