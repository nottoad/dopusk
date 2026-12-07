import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  AppError,
  type Clock,
  checkOnboardingAvailability,
  createOnboarding,
  createOutbox,
  type OnboardingNotifier,
  type OutboxService,
  retryOnboardingAccount,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import type { PgBoss } from "pg-boss";
import { getAuditCorrelationId } from "../audit";

export interface OnboardingHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
  boss: PgBoss;
  bossReady: () => Promise<boolean>;
}

export type OnboardingHandlerKeys =
  | "onboarding.check"
  | "onboarding.create"
  | "onboarding.retryAccount";

export function createOnboardingHandlers(
  deps: OnboardingHandlersDeps,
): Pick<ContractHandlers, OnboardingHandlerKeys> {
  const ensureBossReady = async (): Promise<void> => {
    if (!(await deps.bossReady())) {
      throw new AppError("internal", "Queue is unavailable");
    }
  };
  const rawOutbox = createOutbox({ boss: deps.boss, outboxConfig: deps.config.outbox });
  const outbox: OutboxService = {
    enqueue: async (trx, task) => {
      await ensureBossReady();
      return rawOutbox.enqueue(trx, task);
    },
  };
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });
  const notify: OnboardingNotifier = async (trx, event) => {
    await ensureBossReady();
    return notifier.notify(trx, event);
  };

  return {
    "onboarding.check": async ({ request, query }) => {
      const actor = await deps.resolveRequestActor(request);
      return checkOnboardingAvailability(deps.db, actor, query, deps.config);
    },
    "onboarding.create": async ({ request, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return createOnboarding(deps.db, actor, body, {
        config: deps.config,
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
        notify,
      });
    },
    "onboarding.retryAccount": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return retryOnboardingAccount(deps.db, actor, params.requestId, {
        config: deps.config,
        outbox,
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
      });
    },
  };
}
