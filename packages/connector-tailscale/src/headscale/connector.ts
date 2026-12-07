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
import type { PolicyClientOptions } from "../http";
import { readPolicyGroups } from "../policy";
import { createHeadscaleConnectorSchema, headscaleConnectionSchema } from "../schema";
import { createHeadscaleApi, type HeadscaleUser, supportsPolicyMembership } from "./http";

const policyRules = z.object({
  grants: z.array(z.unknown()).optional(),
  acls: z.array(z.unknown()).optional(),
});
const ruleDestinations = z.object({ src: z.array(z.string()), dst: z.array(z.string()) });
const zeroNodeExpiry = "0001-01-01T00:00:00Z";

interface HeadscaleConnectorOptions extends PolicyClientOptions {
  readonly now?: () => number;
}

function userLogin(user: HeadscaleUser): string | null {
  return user.email
    ? normalizePolicyAccount(user.email, false)
    : normalizePolicyAccount(`${user.name}@`, true);
}

export function createHeadscaleConnector(
  context: ConnectorContext,
  options: HeadscaleConnectorOptions = {},
): Connector {
  const parsed = headscaleConnectionSchema.safeParse(context.connection);
  if (!parsed.success) {
    throw new ConnectorError("permanent", "system_denied", "Invalid Headscale connection");
  }
  const { baseUrl, scope, protectedAccounts } = parsed.data;
  const schema = createHeadscaleConnectorSchema(context.connection);
  const groups = new Set(scope.groups.map((group) => `group:${group}`));
  const protectedLogins = new Set(protectedAccounts);
  const now = options.now ?? Date.now;
  const api = createHeadscaleApi(baseUrl, context.secrets.apiKeyEnv, options);
  const policy = createPolicyClient(scope.groups, true, api.readPolicy, api.writePolicy);

  return {
    describe: () => schema,
    async check(): Promise<ConnectionCheck> {
      const warnings: ConnectionCheckWarning[] = [];
      let version: string | undefined;
      let permission: ConnectionCheckPermission | undefined;
      try {
        version = await api.readVersion();
        if (!supportsPolicyMembership(version)) warnings.push("version_unsupported");
        permission = "policy_view";
        const { text, updatedAt } = await api.readPolicy();
        if (!updatedAt) warnings.push("policy_read_only");
        if (readPolicyGroups(text, groups).groups.size !== groups.size) {
          warnings.push("policy_group_missing");
        }
        permission = "admin";
        const credentialExpiresAt = await api.readCredentialExpiry();
        return { reachable: true, version, missingPermissions: [], warnings, credentialExpiresAt };
      } catch (error) {
        if (error instanceof ConnectorSecretRejectedError) {
          return {
            reachable: true,
            version,
            error: { code: "system_denied" },
            missingPermissions: ["authentication"],
            warnings: [...warnings, "credentials_rejected"],
            credentialsRejected: true,
          };
        }
        if (!(error instanceof ConnectorError)) throw error;
        if (error.kind === "retryable") {
          return {
            reachable: false,
            version,
            error: { code: "system_unavailable" },
            missingPermissions: [],
            warnings: [...warnings, "no_response"],
          };
        }
        return {
          reachable: true,
          version,
          error: { code: "system_denied" },
          missingPermissions: permission ? [permission] : [],
          warnings: [...warnings, "response_forbidden"],
        };
      }
    },
    async listObjects() {
      const [{ text }, users, nodes] = await Promise.all([
        api.readPolicy(),
        api.listUsers(),
        api.listNodes(),
      ]);
      const { groups: declared, value } = readPolicyGroups(text, groups);
      const rules = policyRules.safeParse(value).data;
      const destinations = [...(rules?.grants ?? []), ...(rules?.acls ?? [])].flatMap((rule) => {
        const { data } = ruleDestinations.safeParse(rule);
        return data ? [data] : [];
      });
      const statsByUser = new Map<string, { count: number; lastSeen?: string }>();
      for (const { user, tags, lastSeen } of nodes) {
        if (!user || tags?.length) continue;
        const stats = statsByUser.get(user.id) ?? { count: 0 };
        stats.count += 1;
        if (lastSeen && (!stats.lastSeen || Date.parse(lastSeen) > Date.parse(stats.lastSeen))) {
          stats.lastSeen = lastSeen;
        }
        statsByUser.set(user.id, stats);
      }
      const objects: ExternalObject[] = [];
      const accounts = new Map<string, ExternalObject>();
      for (const user of users) {
        const login = userLogin(user);
        if (!login || accounts.has(login)) {
          throw new ConnectorError("retryable", "system_unavailable", "Invalid Headscale users");
        }
        const stats = statsByUser.get(user.id);
        accounts.set(login, {
          kind: "account",
          externalId: login,
          name: user.displayName || login,
          attrs: {
            email: user.email ? login : undefined,
            login,
            providerId: user.providerId,
            nodeCount: stats?.count ?? 0,
            lastSeen: stats?.lastSeen,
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
          const login = normalizePolicyAccount(address, true);
          if (!login || accounts.has(login)) continue;
          accounts.set(login, {
            kind: "account",
            externalId: login,
            name: login,
            attrs: { email: login.endsWith("@") ? undefined : login, login, registered: false },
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
        throw new ConnectorError("permanent", "role_missing", "Invalid Headscale access level");
      }
      return policy.grant(account, ref);
    },
    async revoke(account, ref) {
      if (groups.has(ref.object) && !normalizePolicyAccount(account.externalId, true)) {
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
          "Expected a Headscale login address",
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
          "Headscale account is protected",
        );
      }
      const login = normalizePolicyAccount(account.externalId, true);
      if (!login) return { result: "already" };
      const matches = (await api.listUsers()).filter((user) => userLogin(user) === login);
      if (matches.length > 1) {
        throw new ConnectorError("permanent", "system_denied", "Headscale login is ambiguous");
      }
      const [user] = matches;
      if (!user) return { result: "already" };

      let changed = false;
      // Revoke personal keys before listing nodes so those keys cannot register more nodes.
      const keys = await api.listPreAuthKeys();
      const keyCutoff = now();
      for (const key of keys) {
        if (key.user?.id !== user.id || key.aclTags?.length) continue;
        if (!key.expiration || Date.parse(key.expiration) > keyCutoff) {
          await api.expirePreAuthKey(key.id);
          changed = true;
        }
      }
      const nodes = await api.listNodes();
      const nodeCutoff = now();
      for (const node of nodes) {
        if (node.user?.id !== user.id || node.tags?.length) continue;
        if (
          !node.expiry ||
          node.expiry === zeroNodeExpiry ||
          Date.parse(node.expiry) > nodeCutoff
        ) {
          await api.expireNode(node.id);
          changed = true;
        }
      }
      return { result: changed ? "changed" : "already" };
    },
  };
}
