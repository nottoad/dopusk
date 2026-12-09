import { redactSecrets } from "@dopusk/config";
import { type ConnectionCheck, ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { type OutboxHandlerContext, recordPanelSystemCheck, TaskError } from "@dopusk/core";
import type { JsonValue } from "@dopusk/db";
import type { PanelSystemConnector } from "../connectors";
import { toTaskError } from "./common";

export interface PanelSystemCheckDeps {
  resolvePanelConnector?: (systemId: string) => Promise<PanelSystemConnector>;
  secretValues?: readonly string[];
  onSecretRejected?: (systemCode: string, error: unknown) => Promise<void>;
}

const MISSING_CREDENTIAL: ConnectionCheck = {
  reachable: false,
  missingPermissions: [],
  warnings: [],
  error: { code: "system_denied" },
};

// The check runs on the fields read before it started; a system changed meanwhile discards the
// result and stays unchecked. The task result carries the status of each credential file, never
// its contents, and the file names the statuses belong to.
export async function checkPanelSystemConnection(
  ctx: OutboxHandlerContext,
  systemId: string,
  deps: PanelSystemCheckDeps,
): Promise<JsonValue> {
  const resolve = deps.resolvePanelConnector;
  if (!resolve) {
    throw new TaskError("permanent", "Panel systems are not available in this worker", {
      code: "unknown",
    });
  }
  const {
    system,
    secretStatus,
    secretValues: fileValues,
    connector,
    refusedRequests,
  } = await resolve(systemId);
  const secretValues = [...(deps.secretValues ?? []), ...fileValues];
  const hostNotAllowed = () =>
    refusedRequests().length > 0
      ? new TaskError("permanent", "Panel system address is not in panelSystems.allowedHosts", {
          code: "system_denied",
        })
      : undefined;

  let check = MISSING_CREDENTIAL;
  if (connector) {
    try {
      check = await connector.check();
      const refused = hostNotAllowed();
      if (refused) throw refused;
    } catch (error) {
      if (error instanceof TaskError) throw error;
      const refused = hostNotAllowed();
      if (refused) throw refused;
      await deps.onSecretRejected?.(system.code, error);
      toTaskError(error, secretValues, system.code);
    }
  }
  if (check.error && check.credentialsRejected) {
    await deps.onSecretRejected?.(
      system.code,
      new ConnectorSecretRejectedError("Connector rejected credentials during connection check"),
    );
  }

  const { recorded } = await recordPanelSystemCheck(
    ctx.db,
    system.id,
    {
      connection: system.connection,
      scope: system.scope,
      credentialRefs: system.credentialRefs,
    },
    check.error === undefined,
    { clock: ctx.clock },
  );
  const checkedAt = ctx.clock.now().toISOString();
  if (!recorded) {
    return { ok: false, stale: true, checkedAt };
  }
  const { error, missingPermissions, warnings } = check;
  return {
    ok: error === undefined,
    reachable: check.reachable,
    ...(check.version !== undefined ? { version: redactSecrets(check.version, secretValues) } : {}),
    missingPermissions: [...missingPermissions],
    warnings: [...warnings],
    checkedAt,
    ...(error !== undefined ? { error } : {}),
    secrets: { ...secretStatus },
    credentialRefs: { ...system.credentialRefs },
  };
}
