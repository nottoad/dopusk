import type { AppConfig } from "@dopusk/config";
import type { Connector } from "@dopusk/connector-kit";
import type { SshCaConnector } from "@dopusk/connector-ssh-ca";
import {
  issueSshCertificate,
  type OutboxRegistry,
  TaskError,
  type WorkerLogger,
} from "@dopusk/core";
import { type SystemConnectorDeps, toTaskError } from "./common";

interface SshHandlerDeps extends SystemConnectorDeps {
  config: AppConfig;
  logger?: WorkerLogger;
  onSecretRejected: (systemCode: string, error: unknown) => Promise<void>;
}

function canIssueCertificate(connector: Connector): connector is SshCaConnector {
  return "issueSshCertificate" in connector && typeof connector.issueSshCertificate === "function";
}

export function registerSshHandler(registry: OutboxRegistry, deps: SshHandlerDeps): void {
  registry.register("issue_ssh_certificate", {
    execute: async (task, ctx) => {
      let signingSystem: string | undefined;
      try {
        return await issueSshCertificate(task, ctx, {
          systems: deps.config.systems,
          secretValues: deps.secretValues,
          logger: deps.logger,
          sign: (systemCode, input) => {
            signingSystem = systemCode;
            const connector = deps.resolveConnector(systemCode);
            if (!canIssueCertificate(connector)) {
              throw new TaskError("permanent", "Configured SSH CA algorithm is unavailable", {
                code: "ssh_ca_algorithm_unavailable",
              });
            }
            return connector.issueSshCertificate(input);
          },
        });
      } catch (error) {
        if (signingSystem === undefined) throw error;
        await deps.onSecretRejected(signingSystem, error);
        toTaskError(error, deps.secretValues ?? [], signingSystem);
      }
    },
  });
}
