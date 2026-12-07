import {
  type ConnectionCheck,
  type ConnectionCheckPermission,
  type ConnectionCheckWarning,
  type Connector,
  type ConnectorContext,
  ConnectorError,
  ConnectorSecretRejectedError,
  type ExternalObject,
} from "@dopusk/connector-kit";
import { z } from "zod";
import { createPolicyClient, normalizePolicyAccount } from "../client";
import { createPolicyFetch, type PolicyClientOptions } from "../http";
import { readPolicyGroups } from "../policy";
import { createTailscaleConnectorSchema, tailscaleConnectionSchema } from "../schema";
import { createTailscaleApi, createTailscaleRequest } from "./http";
import { createTailscaleTokens, TailscaleScopeDeniedError } from "./oauth";

const writeScopes = ["policy_file", "users"];
const readScopes = ["policy_file:read", "users:read"];
const protectedRoles = new Set(["owner", "admin", "it-admin", "network-admin"]);
const policyRules = z.object({
  grants: z.array(z.unknown()).optional(),
  acls: z.array(z.unknown()).optional(),
});
const ruleDestinations = z.object({ src: z.array(z.string()), dst: z.array(z.string()) });

interface TailscaleConnectorOptions extends PolicyClientOptions {
  readonly now?: () => number;
}

export function createTailscaleConnector(
  context: ConnectorContext,
  options: TailscaleConnectorOptions = {},
): Connector {
  const parsed = tailscaleConnectionSchema.safeParse(context.connection);
  if (!parsed.success) {
    throw new ConnectorError("permanent", "system_denied", "Invalid Tailscale connection");
  }
  const { tailnet, oauthClientId, scope, protectedAccounts } = parsed.data;
  const schema = createTailscaleConnectorSchema(context.connection);
  const groups = new Set(scope.groups.map((group) => `group:${group}`));
  const protectedLogins = new Set(protectedAccounts);

  const fetcher = createPolicyFetch(options);
  const now = options.now ?? Date.now;
  const secret = context.secrets.oauthClientSecretEnv;
  const tokens = createTailscaleTokens(fetcher, oauthClientId, secret, writeScopes, now);
  const readTokens = createTailscaleTokens(fetcher, oauthClientId, secret, readScopes, now);
  let readOnlyCredential = false;

  async function checkWriteScopes() {
    try {
      await tokens.get();
      readOnlyCredential = false;
    } catch (error) {
      if (!(error instanceof TailscaleScopeDeniedError)) throw error;
      readOnlyCredential = true;
    }
  }

  const read = createTailscaleRequest(fetcher, {
    async get() {
      if (!readOnlyCredential) {
        try {
          return await tokens.get();
        } catch (error) {
          if (!(error instanceof TailscaleScopeDeniedError)) throw error;
          readOnlyCredential = true;
        }
      }
      return readTokens.get();
    },
    invalidate(token) {
      tokens.invalidate(token);
      readTokens.invalidate(token);
    },
  });
  const api = createTailscaleApi(tailnet, read, createTailscaleRequest(fetcher, tokens));
  const policy = createPolicyClient(scope.groups, false, api.readPolicy, api.writePolicy);

  async function readGroups() {
    const { text } = await api.readPolicy();
    return readPolicyGroups(text, groups);
  }

  return {
    describe: () => schema,
    async check(): Promise<ConnectionCheck> {
      let permission: ConnectionCheckPermission | undefined;
      try {
        await checkWriteScopes();
        permission = "policy_view";
        const { groups: declared } = await readGroups();
        const { aclsExternallyManagedOn } = await api.readSettings();
        permission = "users_view";
        await api.listUsers();

        const warnings: ConnectionCheckWarning[] = [];
        if (declared.size !== groups.size) warnings.push("policy_group_missing");
        if (aclsExternallyManagedOn) warnings.push("policy_externally_managed");
        return readOnlyCredential
          ? {
              reachable: true,
              error: { code: "system_denied" },
              missingPermissions: ["policy_manage", "users_manage"],
              warnings,
            }
          : { reachable: true, missingPermissions: [], warnings };
      } catch (error) {
        if (error instanceof ConnectorSecretRejectedError) {
          return {
            reachable: true,
            error: { code: "system_denied" },
            missingPermissions: ["authentication"],
            warnings: ["credentials_rejected"],
            credentialsRejected: true,
          };
        }
        if (!(error instanceof ConnectorError)) throw error;
        if (error.kind === "retryable") {
          return {
            reachable: false,
            error: { code: "system_unavailable" },
            missingPermissions: [],
            warnings: ["no_response"],
          };
        }
        return {
          reachable: true,
          error: { code: "system_denied" },
          missingPermissions: permission ? [permission] : [],
          warnings: ["response_forbidden"],
        };
      }
    },
    async listObjects() {
      const [{ groups: declared, value }, users] = await Promise.all([
        readGroups(),
        api.listUsers(),
      ]);
      const rules = policyRules.safeParse(value).data;
      const destinations = [...(rules?.grants ?? []), ...(rules?.acls ?? [])].flatMap((rule) => {
        const { data } = ruleDestinations.safeParse(rule);
        return data ? [data] : [];
      });
      const objects: ExternalObject[] = [];
      const accounts = new Map<string, ExternalObject>();
      for (const user of users) {
        const login = normalizePolicyAccount(user.loginName, false);
        if (!login || accounts.has(login)) {
          throw new ConnectorError(
            "retryable",
            "system_unavailable",
            "Invalid Tailscale user directory",
          );
        }
        accounts.set(login, {
          kind: "account",
          externalId: login,
          name: user.displayName || login,
          attrs: {
            email: login,
            login,
            userId: user.id,
            role: user.role,
            status: user.status,
            deviceCount: user.deviceCount,
            lastSeen: user.lastSeen,
          },
        });
      }
      for (const [object, members] of declared) {
        const reaches = new Set(
          destinations.filter(({ src }) => src.includes(object)).flatMap(({ dst }) => dst),
        );
        objects.push({
          kind: "group",
          externalId: object,
          name: object.slice("group:".length),
          attrs: { reaches: [...reaches] },
        });
        for (const address of members) {
          const login = normalizePolicyAccount(address, false);
          if (!login || accounts.has(login)) continue;
          accounts.set(login, {
            kind: "account",
            externalId: login,
            name: login,
            attrs: { email: login, login, registered: false },
          });
        }
      }
      return [...objects, ...accounts.values()];
    },
    async listMembers(object) {
      return (await policy.listMembers(object)).map((address) => ({
        account: { externalId: address.trim().toLowerCase() },
        attrs: { level: "member" },
      }));
    },
    async grant(account, ref, options) {
      if (
        groups.has(ref.object) &&
        (!schema.externalRef.safeParse(ref).success ||
          (options?.level !== undefined && options.level !== "member"))
      ) {
        throw new ConnectorError("permanent", "role_missing", "Invalid Tailscale access level");
      }
      return policy.grant(account, ref);
    },
    async revoke(account, ref) {
      if (groups.has(ref.object) && !normalizePolicyAccount(account.externalId, false)) {
        return { result: "already" };
      }
      return policy.revoke(account, ref);
    },
    async ensureAccount(person) {
      const login = person.email && normalizePolicyAccount(person.email, false);
      if (!login) {
        throw new ConnectorError(
          "permanent",
          "email_missing",
          "Expected a Tailscale login address",
        );
      }
      return { result: "already", account: { externalId: login, login } };
    },
    async disableAccount(account) {
      if (
        [account.externalId, account.login].some(
          (value) => value !== undefined && protectedLogins.has(value.trim().toLowerCase()),
        )
      ) {
        throw new ConnectorError(
          "permanent",
          "protected_account",
          "Tailscale account is protected",
        );
      }
      const login = normalizePolicyAccount(account.externalId, false);
      if (!login) return { result: "already" };
      const matches = (await api.listUsers()).filter(
        ({ loginName }) => normalizePolicyAccount(loginName, false) === login,
      );
      if (matches.length > 1) {
        throw new ConnectorError("permanent", "system_denied", "Tailscale login is ambiguous");
      }
      const [user] = matches;
      if (!user) return { result: "already" };
      if (protectedRoles.has(user.role)) {
        throw new ConnectorError(
          "permanent",
          "protected_account",
          "Tailscale account is protected",
        );
      }
      if (user.status === "suspended") return { result: "already" };
      return { result: (await api.suspendUser(user.id)) ? "changed" : "already" };
    },
  };
}
