import type { FetchLike } from "../../apps/cli/src/keycloak-setup/keycloak-http";
import type { VerifyConfig } from "./config";
import { checkKeycloakPerms } from "./kc-check-perms";

export interface ProbeResult {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

const TIMEOUT_MS = 120_000;

export function withTimeout(baseFetch: FetchLike, timeoutMs: number): FetchLike {
  const deadline = AbortSignal.timeout(timeoutMs);
  return (url, init) => {
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    return baseFetch(url, { ...init, signal });
  };
}

export async function runKeycloakCheckPerms(
  config: VerifyConfig,
  deps: { fetch?: FetchLike; timeoutMs?: number } = {},
): Promise<ProbeResult[]> {
  const kc = config.keycloak;
  const fetchWithTimeout = withTimeout(deps.fetch ?? fetch, deps.timeoutMs ?? TIMEOUT_MS);
  const result = await checkKeycloakPerms(
    {
      baseUrl: kc.baseUrl,
      realm: kc.realm,
      clientId: kc.clientId,
      clientSecret: kc.clientSecret,
      protectedUsernames: kc.checkPerms.protectedUsers,
      unprotectedUsername: kc.checkPerms.unprotectedUser,
      testGroupName: kc.group,
      privilegedGroupName: kc.checkPerms.privilegedGroup,
      forbiddenRealmRoleNames: kc.checkPerms.forbiddenRealmRoles,
      forbiddenCompositeRoleNames: kc.checkPerms.forbiddenCompositeRoles,
      benignCompositeRoleNames: kc.checkPerms.benignCompositeRoles,
      // Never on: the probe overwrites the password of an unprotected account.
      probeUnprotectedResetPassword: false,
    },
    { fetch: fetchWithTimeout },
  );
  return result.probes.map((probe) => ({
    name: probe.name,
    passed: probe.passed,
    detail: `expected=${probe.expectedStatus} actual=${probe.actualStatus}`,
  }));
}
