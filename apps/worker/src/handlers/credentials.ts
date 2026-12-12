import {
  type IssueServiceCredentialOptions,
  issueServiceCredential,
  type OutboxRegistry,
  TaskError,
  type WorkerLogger,
} from "@dopusk/core";
import { type SystemConnectorDeps, toTaskError } from "./common";

interface ServiceCredentialHandlerDeps extends SystemConnectorDeps {
  logger?: WorkerLogger;
  onSecretRejected: (systemCode: string, error: unknown) => Promise<void>;
}

export function registerServiceCredentialHandler(
  registry: OutboxRegistry,
  deps: ServiceCredentialHandlerDeps,
): void {
  const options: IssueServiceCredentialOptions = {
    logger: deps.logger,
    secretValues: deps.secretValues,
    async rotate({ systemCode, ref, account, expiresAt }) {
      const connector = deps.resolveConnector(systemCode);
      const schema = connector.describe();
      if (
        typeof connector.rotateCredential !== "function" ||
        !schema.capabilities.includes("credentials")
      ) {
        throw new TaskError(
          "permanent",
          `Connector for system "${systemCode}" does not support service credential rotation`,
          { code: "credential_inactive" },
        );
      }
      try {
        return await connector.rotateCredential(
          ref,
          account,
          expiresAt !== undefined ? { expiresAt } : undefined,
        );
      } catch (error) {
        await deps.onSecretRejected(systemCode, error);
        toTaskError(error, deps.secretValues ?? [], systemCode);
      }
    },
  };

  registry.register("issue_credential", {
    execute: (task, ctx) => issueServiceCredential(task, ctx, options),
  });
}
