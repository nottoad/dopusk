import type { AppConfig } from "@dopusk/config";
import {
  type Clock,
  failGrantsAwaitingAccount,
  handleOnboardingEnsureAccountFailure,
  handleOnboardingEnsureAccountSuccess,
  type OutboxFailureInfo,
  type OutboxOperation,
  type OutboxOperationRegistration,
  type OutboxRegistry,
  type OutboxTaskFor,
  type WorkerLogger,
} from "@dopusk/core";
import type { DopuskDatabase, JsonValue } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import type { PgBoss } from "pg-boss";
import { type AccountHandlerDeps, registerAccountHandlers } from "./accounts";

type DbTransaction = Parameters<
  Parameters<ReturnType<DopuskDatabase["transaction"]>["execute"]>[0]
>[0];

export interface OnboardingHandlerDeps {
  config: AppConfig;
  boss: PgBoss;
  secretValues?: readonly string[];
  logger?: WorkerLogger;
}

async function onOnboardingEnsureAccountFailure(
  trx: DbTransaction,
  task: OutboxTaskFor<"ensure_account">,
  error: OutboxFailureInfo,
  deps: OnboardingHandlerDeps,
  ctx: { clock: Clock },
): Promise<void> {
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });
  await handleOnboardingEnsureAccountFailure(
    trx,
    task,
    error,
    {
      config: deps.config,
      notify: (t, event) => notifier.notify(t, event),
      logger: deps.logger,
      secretValues: deps.secretValues,
    },
    ctx,
  );
}

async function onOnboardingEnsureAccountSuccess(
  trx: DbTransaction,
  task: OutboxTaskFor<"ensure_account">,
  deps: Pick<OnboardingHandlerDeps, "config">,
  ctx: { clock: Clock },
): Promise<void> {
  await handleOnboardingEnsureAccountSuccess(trx, task, { config: deps.config }, ctx);
}

async function onWaitingGrantsFailure(
  trx: DbTransaction,
  task: OutboxTaskFor<"ensure_account">,
  error: OutboxFailureInfo,
  deps: OnboardingHandlerDeps,
  ctx: { clock: Clock },
): Promise<void> {
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });
  await failGrantsAwaitingAccount(
    trx,
    task,
    error,
    {
      identitySystem: deps.config.auth.identitySystem,
      notify: (t, event) => notifier.notify(t, event),
      secretValues: deps.secretValues,
    },
    ctx,
  );
}

export function registerOnboardingAccountHandlers(
  registry: OutboxRegistry,
  accountDeps: AccountHandlerDeps,
  onboardingDeps: OnboardingHandlerDeps,
): OutboxRegistry {
  const captured = new Map<OutboxOperation, unknown>();
  const proxyRegistry: OutboxRegistry = {
    register(operation, registration) {
      captured.set(operation, registration);
      return proxyRegistry;
    },
    has: (operation) => captured.has(operation) || registry.has(operation),
    operations: () => [...new Set([...registry.operations(), ...captured.keys()])],
    getInternal: (operation) => registry.getInternal(operation),
  };

  registerAccountHandlers(proxyRegistry, accountDeps);

  const ensureReg = captured.get("ensure_account") as
    | OutboxOperationRegistration<"ensure_account">
    | undefined;
  if (ensureReg) {
    registry.register("ensure_account", {
      execute: async (task, ctx): Promise<JsonValue | undefined> => {
        const result = await ensureReg.execute(task, ctx);
        await ctx.db
          .transaction()
          .execute((trx) =>
            onOnboardingEnsureAccountSuccess(trx, task, onboardingDeps, { clock: ctx.clock }),
          );
        return result === undefined ? undefined : result;
      },
      onFailure: async (trx, task, error, ctx) => {
        if (ensureReg.onFailure) {
          await ensureReg.onFailure(trx, task, error, ctx);
        }
        await onOnboardingEnsureAccountFailure(trx, task, error, onboardingDeps, ctx);
        await onWaitingGrantsFailure(trx, task, error, onboardingDeps, ctx);
      },
    });
  }

  const disableReg = captured.get("disable_account") as
    | OutboxOperationRegistration<"disable_account">
    | undefined;
  if (disableReg) {
    registry.register("disable_account", disableReg);
  }

  const enableReg = captured.get("enable_account") as
    | OutboxOperationRegistration<"enable_account">
    | undefined;
  if (enableReg) {
    registry.register("enable_account", enableReg);
  }

  const removeAccountAccessReg = captured.get("remove_account_access") as
    | OutboxOperationRegistration<"remove_account_access">
    | undefined;
  if (removeAccountAccessReg) {
    registry.register("remove_account_access", removeAccountAccessReg);
  }

  return registry;
}
