import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  type Clock,
  getAdminSettings,
  getEffectiveSettings,
  type SettingsChangedNotifier,
  updateAdminSettings,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { getAuditCorrelationId } from "../audit";

export interface SettingsHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
  notify?: SettingsChangedNotifier;
}

export type SettingsHandlerKeys =
  "settings.effective" | "adminSettings.get" | "adminSettings.update";

export function createSettingsHandlers(
  deps: SettingsHandlersDeps,
): Pick<ContractHandlers, SettingsHandlerKeys> {
  return {
    "settings.effective": async ({ request }) => {
      const actor = await deps.resolveRequestActor(request);
      return getEffectiveSettings(deps.db, actor);
    },
    "adminSettings.get": async ({ request }) => {
      const actor = await deps.resolveRequestActor(request);
      return getAdminSettings(deps.db, actor, deps.config);
    },
    "adminSettings.update": async ({ request, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return updateAdminSettings(deps.db, actor, body, {
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
        notify: deps.notify,
      });
    },
  };
}
