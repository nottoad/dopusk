import type { AppConfig } from "@dopusk/config";
import { isPasswordIssuanceConnector } from "@dopusk/connector-postgres";
import {
  type IssueDatabasePasswordOptions,
  issueDatabasePassword,
  type OutboxRegistry,
  TaskError,
  type WorkerLogger,
} from "@dopusk/core";
import type { Notifier } from "@dopusk/notify";
import { type SystemConnectorDeps, toTaskError } from "./common";

export function registerDatabasePasswordHandler(
  registry: OutboxRegistry,
  deps: SystemConnectorDeps & {
    config: AppConfig;
    notifier: Notifier;
    logger?: WorkerLogger;
    onSecretRejected: (systemCode: string, error: unknown) => Promise<void>;
  },
): void {
  const options: IssueDatabasePasswordOptions = {
    systems: deps.config.systems,
    emailEnabled: deps.config.notify.email?.enabled === true,
    secretValues: deps.secretValues,
    logger: deps.logger,
    async write({ systemCode, account, beforeWrite, onPasswordGenerated, secretValues }) {
      const connector = deps.resolveConnector(systemCode);
      if (!isPasswordIssuanceConnector(connector)) {
        throw new TaskError("permanent", "Database password issuance is unavailable", {
          code: "system_denied",
        });
      }
      try {
        return await connector.issuePassword({ account, beforeWrite, onPasswordGenerated });
      } catch (error) {
        await deps.onSecretRejected(systemCode, error);
        toTaskError(error, secretValues, systemCode);
      }
    },
    async notifyIssued(trx, input) {
      const result = await deps.notifier.notify(trx, {
        event: "database_password.issued",
        dedupeKey: `database_password.issued:${input.credentialId}`,
        recipients: [input.personId],
        payload: {
          credentialId: input.credentialId,
          grantId: input.grantId,
          systemName: input.systemName,
          username: input.username,
          occurredAt: input.occurredAt.toISOString(),
        },
      });
      return result.emails;
    },
  };
  registry.register("issue_database_password", {
    execute: (task, ctx) => issueDatabasePassword(task, ctx, options),
  });
}
