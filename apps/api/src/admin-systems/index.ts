import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  AppError,
  type PanelSystemsSettings,
  requestPanelSystemCheck,
  requestSystemCheck,
  requestSystemRefresh,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import type { PgBoss } from "pg-boss";

export interface AdminSystemTaskHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  boss: PgBoss;
  bossReady: () => Promise<boolean>;
}

export type AdminSystemTaskHandlerKeys =
  | "adminSystems.check"
  | "adminSystems.refresh"
  | "adminPanelSystems.check";

function wrapBossForLazyStart(boss: PgBoss, bossReady: () => Promise<boolean>): PgBoss {
  // Start the queue only when a task row is actually inserted and enqueued.
  const send = (async (...args: unknown[]) => {
    if (!(await bossReady())) {
      throw new AppError("internal", "Queue is unavailable");
    }
    return Reflect.apply(boss.send, boss, args);
  }) as PgBoss["send"];

  return new Proxy(boss, {
    get(target, prop) {
      if (prop === "send") {
        return send;
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function createAdminSystemTaskHandlers(
  deps: AdminSystemTaskHandlersDeps & { panelSystems: PanelSystemsSettings },
): Pick<ContractHandlers, AdminSystemTaskHandlerKeys> {
  const boss = wrapBossForLazyStart(deps.boss, deps.bossReady);
  return {
    "adminSystems.check": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return requestSystemCheck(deps.db, boss, actor, params.code, {
        outboxConfig: deps.config.outbox,
      });
    },
    "adminSystems.refresh": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return requestSystemRefresh(deps.db, boss, actor, params.code, {
        outboxConfig: deps.config.outbox,
      });
    },
    "adminPanelSystems.check": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return requestPanelSystemCheck(deps.db, boss, actor, deps.panelSystems, params.id, {
        outboxConfig: deps.config.outbox,
      });
    },
  };
}
