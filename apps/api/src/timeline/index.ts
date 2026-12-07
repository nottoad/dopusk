import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import { type Actor, type Clock, getRequestTimelineDetail } from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";

export interface TimelineHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
}

export type TimelineHandlerKeys = "requests.get";

export function createTimelineHandlers(
  deps: TimelineHandlersDeps,
): Pick<ContractHandlers, TimelineHandlerKeys> {
  return {
    "requests.get": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return getRequestTimelineDetail(deps.db, actor, params.id, {
        clock: deps.clock,
        identitySystemCode: deps.config.auth.identitySystem,
        systems: deps.config.systems,
      });
    },
  };
}
