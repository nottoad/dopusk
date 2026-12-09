import type { AppConfig } from "@dopusk/config";
import { formatConfigForPrint } from "@dopusk/config";
import { validateConfiguredConnections } from "./connections";

export { executeAdminCommand } from "./admin";
export { executeAgentTokenCommand } from "./agent-token";
export { validateConfiguredConnections } from "./connections";

export interface CliDeps {
  config: AppConfig;
  runMigrate?: () => Promise<void>;
  runApi?: (args: readonly string[]) => Promise<number>;
  runAdmin?: (args: readonly string[]) => Promise<number>;
  runAgentToken?: (args: readonly string[]) => Promise<number>;
  runAuditVerify?: () => Promise<number>;
  runWorker?: (args: readonly string[]) => Promise<number>;
}

export interface CliApp {
  run: (argv: readonly string[]) => Promise<number>;
}

const CLI_USAGE =
  "Usage: dopusk <config print | migrate | api | admin | agent-token | audit verify | worker | keycloak-setup | vpn-ca init>";

export function createCli(deps: CliDeps): CliApp {
  return {
    run: async (argv) => {
      if (argv[0] === "config" && argv[1] === "print") {
        validateConfiguredConnections(deps.config);
        console.log(formatConfigForPrint(deps.config));
        return 0;
      }
      if (argv[0] === "migrate") {
        validateConfiguredConnections(deps.config);
        if (!deps.runMigrate) {
          console.error("migrate handler is not configured");
          return 1;
        }
        await deps.runMigrate();
        console.log(`Migrated database and synced ${deps.config.systems.length} target system(s).`);
        return 0;
      }
      if (argv[0] === "api") {
        if (!deps.runApi) {
          console.error("api handler is not configured");
          return 1;
        }
        return deps.runApi(argv.slice(1));
      }
      if (argv[0] === "admin") {
        if (!deps.runAdmin) {
          console.error("admin handler is not configured");
          return 1;
        }
        return deps.runAdmin(argv.slice(1));
      }
      if (argv[0] === "agent-token") {
        if (!deps.runAgentToken) {
          console.error("agent-token handler is not configured");
          return 1;
        }
        return deps.runAgentToken(argv.slice(1));
      }
      if (argv[0] === "audit") {
        if (argv.length !== 2 || argv[1] !== "verify") {
          console.error("Usage: dopusk audit verify");
          return 2;
        }
        if (!deps.runAuditVerify) {
          console.error("audit verify handler is not configured");
          return 1;
        }
        return deps.runAuditVerify();
      }
      if (argv[0] === "worker") {
        if (!deps.runWorker) {
          console.error("worker handler is not configured");
          return 1;
        }
        return deps.runWorker(argv.slice(1));
      }
      console.error(CLI_USAGE);
      return 2;
    },
  };
}
