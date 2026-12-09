import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  type Clock,
  issueAgentCredential,
  listAdminAgentCredentials,
  listMyAgentCredentials,
  revokeAgentCredentialAsAdmin,
  revokeMyAgentCredential,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createPgAgentCredentials } from "@dopusk/mcp";
import { getAuditCorrelationId } from "../audit";

export interface AgentCredentialHandlersDeps {
  db: DopuskDatabase;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
}

export type AgentCredentialHandlerKeys =
  | "me.agentCredentials"
  | "me.createAgentCredential"
  | "me.revokeAgentCredential"
  | "adminAgentCredentials.list"
  | "adminAgentCredentials.revoke";

export function createAgentCredentialHandlers(
  deps: AgentCredentialHandlersDeps,
): Pick<ContractHandlers, AgentCredentialHandlerKeys> {
  const store = createPgAgentCredentials(deps.db);
  const options = () => ({
    clock: deps.clock,
    store,
    secretValues: deps.secretValues,
    correlationId: getAuditCorrelationId(),
  });
  return {
    "me.agentCredentials": async ({ request }) =>
      listMyAgentCredentials(deps.db, await deps.resolveRequestActor(request)),
    "me.createAgentCredential": async ({ request, body }) =>
      issueAgentCredential(deps.db, await deps.resolveRequestActor(request), body, options()),
    "me.revokeAgentCredential": async ({ request, params }) =>
      revokeMyAgentCredential(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        options(),
      ),
    "adminAgentCredentials.list": async ({ request, query }) =>
      listAdminAgentCredentials(deps.db, await deps.resolveRequestActor(request), query),
    "adminAgentCredentials.revoke": async ({ request, params }) =>
      revokeAgentCredentialAsAdmin(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        options(),
      ),
  };
}
