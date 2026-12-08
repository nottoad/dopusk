import { createSanitizer } from "@dopusk/config";
import {
  type Env,
  loadSetupConfig,
  type SetupConfig,
  SetupRefusedError,
  sensitiveValues,
} from "./config";
import {
  cachedToken,
  type FetchLike,
  KeycloakAdminClient,
  readOnlyFetch,
  requestClientCredentialsToken,
  requestPasswordToken,
} from "./keycloak-http";
import {
  RealmRefusedError,
  type SetupPermissionsOptions,
  type SetupStep,
  setupKeycloakPermissions,
} from "./setup-permissions";
import { type ProbeResult, verifyKeycloakPermissions } from "./verify-permissions";

const USAGE =
  "Usage: dopusk keycloak-setup [--dry-run] [--protect-only] (in a checkout: bun run keycloak:setup)";
const FLAGS = new Set(["--dry-run", "--protect-only"]);
const TOKEN_TTL_MS = 20_000;

export interface SetupOutcome {
  readonly exitCode: number;
  readonly lines: readonly string[];
}

export interface SetupDeps {
  readonly yaml?: string;
  readonly fetch?: FetchLike;
}

function renderSteps(steps: readonly SetupStep[]): string[] {
  const width = Math.max(...steps.map((step) => step.name.length));
  return steps.map((step) =>
    `  ${step.name.padEnd(width)}  ${step.action.padEnd(9)}  ${step.detail}`.trimEnd(),
  );
}

function passed(probe: ProbeResult): boolean {
  return probe.actual === probe.expected;
}

function renderProbes(clientId: string, probes: readonly ProbeResult[]): string[] {
  const width = Math.max(...probes.map((probe) => probe.name.length));
  const failed = probes.filter((probe) => !passed(probe)).length;
  return [
    `Verification as the service client ${clientId}: ${probes.length} probes.`,
    ...probes.map((probe) =>
      passed(probe)
        ? `  pass  ${probe.name.padEnd(width)}  ${probe.actual}`
        : `  FAIL  ${probe.name.padEnd(width)}  expected ${probe.expected}, got ${probe.actual ?? "not sent"}`,
    ),
    "",
    failed === 0
      ? "Verified: the service client can do what dopusk needs and none of what the setup denies."
      : `Not verified: ${failed} of ${probes.length} probes failed (marked FAIL). The configuration is written, but the service client is not restricted as ADR-0002 requires: fix the realm and run again.`,
  ];
}

function summarize(steps: readonly SetupStep[], dryRun: boolean): string {
  if (steps.some((step) => step.action === "refuse")) {
    return "A real run would refuse before its first write: see the steps marked refuse. Nothing was written.";
  }
  const created = steps.filter((step) => step.action === "create").length;
  const updated = steps.filter((step) => step.action === "update").length;
  const unchanged = steps.length - created - updated;
  if (created + updated === 0) {
    return dryRun
      ? "Nothing to change: the realm already matches the configuration."
      : "Nothing changed: the realm already matches the configuration.";
  }
  return dryRun
    ? `Would change ${created + updated} (${created} create, ${updated} update); ${unchanged} unchanged. Nothing was written.`
    : `Changed ${created + updated} (${created} created, ${updated} updated); ${unchanged} unchanged.`;
}

function header(
  config: SetupConfig,
  flags: { dryRun: boolean; protectOnly: boolean },
  steps: readonly SetupStep[],
): string[] {
  return [
    flags.dryRun
      ? "keycloak:setup — dry run: the plan of changes; nothing is written."
      : "keycloak:setup — run.",
    `Realm ${config.realm}, service client ${config.serviceClientId}, ${
      flags.protectOnly ? "protected accounts only" : "full setup"
    }.`,
    "",
    ...renderSteps(steps),
    "",
    summarize(steps, flags.dryRun),
  ];
}

function requestAdminToken(config: SetupConfig, fetch: FetchLike): Promise<string> {
  const auth = config.auth;
  return auth.kind === "clientCredentials"
    ? requestClientCredentialsToken({
        baseUrl: config.baseUrl,
        realm: "master",
        clientId: auth.clientId,
        clientSecret: auth.clientSecret,
        fetch,
      })
    : requestPasswordToken({
        baseUrl: config.baseUrl,
        realm: "master",
        clientId: "admin-cli",
        username: auth.username,
        password: auth.password,
        fetch,
      });
}

async function run(
  config: SetupConfig,
  flags: { dryRun: boolean; protectOnly: boolean },
  fetchFn: FetchLike,
): Promise<SetupOutcome> {
  const httpFetch = flags.dryRun ? readOnlyFetch(fetchFn) : fetchFn;
  const admin = new KeycloakAdminClient(
    config.baseUrl,
    config.realm,
    cachedToken(() => requestAdminToken(config, httpFetch), TOKEN_TTL_MS),
    httpFetch,
  );
  const options: SetupPermissionsOptions = {
    serviceClientId: config.serviceClientId,
    protectedUsernames: config.protectedUsernames,
    protectedGroups: config.protectedGroups,
    forbiddenRealmRoleNames: config.forbiddenRealmRoles,
    forbiddenClientRoles: config.forbiddenClientRoles,
  };
  const steps = await setupKeycloakPermissions(admin, options, flags);
  if (flags.dryRun) {
    return {
      exitCode: steps.some((step) => step.action === "refuse") ? 2 : 0,
      lines: [
        ...header(config, flags, steps),
        "",
        "Verification: skipped in a dry run; a real run signs in as the service client and probes what it may do.",
      ],
    };
  }

  // Success is what the service client can do after the run, not what the configuration says.
  const signIn = (clientId: string, clientSecret: string) =>
    new KeycloakAdminClient(
      config.baseUrl,
      config.realm,
      cachedToken(
        () =>
          requestClientCredentialsToken({
            baseUrl: config.baseUrl,
            realm: config.realm,
            clientId,
            clientSecret,
            fetch: httpFetch,
          }),
        TOKEN_TTL_MS,
      ),
      httpFetch,
    );
  const probes = await verifyKeycloakPermissions(admin, signIn, options, flags);
  return {
    exitCode: probes.every(passed) ? 0 : 3,
    lines: [...header(config, flags, steps), "", ...renderProbes(config.serviceClientId, probes)],
  };
}

// 0: done and verified (or planned); 1: a call failed; 2: refused or misused, nothing was written;
// 3: written, but a probe found the service client not restricted as required.
export async function keycloakSetup(
  argv: readonly string[],
  env: Env,
  deps: SetupDeps = {},
): Promise<SetupOutcome> {
  const sanitize = createSanitizer(sensitiveValues(env));
  const finish = (exitCode: number, lines: readonly string[]): SetupOutcome => ({
    exitCode,
    lines: lines.map(sanitize),
  });

  if (argv.some((arg) => !FLAGS.has(arg))) return finish(2, [USAGE]);

  let config: SetupConfig;
  try {
    config = loadSetupConfig(env, { yaml: deps.yaml });
  } catch (error) {
    if (error instanceof SetupRefusedError) {
      return finish(2, [`Refused: ${error.message}. No calls were made.`]);
    }
    throw error;
  }

  const flags = {
    dryRun: argv.includes("--dry-run"),
    protectOnly: argv.includes("--protect-only"),
  };
  try {
    const outcome = await run(config, flags, deps.fetch ?? fetch);
    return finish(outcome.exitCode, outcome.lines);
  } catch (error) {
    if (error instanceof RealmRefusedError) {
      return finish(2, [`Refused: ${error.message}. Nothing was written.`]);
    }
    const message = error instanceof Error ? error.message : String(error);
    return finish(1, [
      `Failed: ${message}`,
      ...(flags.dryRun
        ? []
        : ["Steps before the failure may be applied; run again after the fix."]),
    ]);
  }
}
