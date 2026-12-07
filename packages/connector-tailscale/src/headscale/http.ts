import { ConnectorError, ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { z } from "zod";
import { createPolicyClient } from "../client";
import {
  assertResponseOk,
  createPolicyRequest,
  type PolicyClientOptions,
  readPolicyJson,
} from "../http";
import { headscaleConnectionSchema } from "../schema";

const timestamp = z.iso.datetime({ offset: true });
const id = z.string().regex(/^[1-9]\d*$/);
const owner = z.object({ id: z.string().regex(/^\d+$/) }).nullish();
const policySchema = z.object({
  policy: z.string(),
  updatedAt: timestamp.nullish(),
});
const versionSchema = z.object({ version: z.string().min(1) });
const usersSchema = z.object({
  users: z.array(
    z.object({
      id,
      name: z.string().min(1),
      email: z.string().optional(),
      displayName: z.string().optional(),
      providerId: z.string().optional(),
    }),
  ),
});
const nodesSchema = z.object({
  nodes: z.array(
    z.object({
      id,
      user: owner,
      tags: z.array(z.string()).optional(),
      expiry: timestamp.nullish(),
      lastSeen: timestamp.nullish(),
    }),
  ),
});
const preAuthKeysSchema = z.object({
  preAuthKeys: z.array(
    z.object({
      id,
      user: owner,
      aclTags: z.array(z.string()).optional(),
      expiration: timestamp.nullish(),
    }),
  ),
});
const apiKeysSchema = z.object({
  apiKeys: z.array(z.object({ prefix: z.string().min(1), expiration: timestamp.nullish() })),
});

export type HeadscaleUser = z.infer<typeof usersSchema>["users"][number];

export function supportsPolicyMembership(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:\+[a-zA-Z0-9.-]+)?$/.exec(version);
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  return (
    major !== undefined &&
    minor !== undefined &&
    patch !== undefined &&
    (major > 0 || minor > 29 || (minor === 29 && patch >= 5))
  );
}

function maskedApiKeyPrefix(apiKey: string | undefined): string | undefined {
  if (!apiKey) return undefined;
  const [, prefix] = /^hskey-api-([\w-]{12})-[\w-]{64}$/.exec(apiKey) ?? [];
  if (prefix) return `hskey-api-${prefix}-***`;
  const [, legacyPrefix] = /^([\w-]{7})\.[\w-]{32}$/.exec(apiKey) ?? [];
  return legacyPrefix ? `${legacyPrefix}***` : undefined;
}

export function createHeadscaleApi(
  baseUrl: string,
  apiKey: string | undefined,
  options: PolicyClientOptions = {},
) {
  const base = new URL(baseUrl);
  base.pathname = `${base.pathname.replace(/\/+$/, "")}/`;
  const request = createPolicyRequest(() => {
    if (!apiKey) throw new ConnectorSecretRejectedError("Headscale API key is missing");
    return apiKey;
  }, options);
  const accept = { accept: "application/json" };

  function get(path: string) {
    return request(new URL(path, base), { headers: accept });
  }

  function send(path: string, method: "POST" | "PUT", data?: Record<string, string>) {
    return request(new URL(path, base), {
      method,
      headers: data ? { ...accept, "content-type": "application/json" } : accept,
      body: data ? JSON.stringify(data) : undefined,
    });
  }

  async function readPolicy() {
    const response = await get("api/v1/policy");
    const data = await readPolicyJson(response, policySchema);
    return { text: data.policy, updatedAt: data.updatedAt };
  }

  async function readVersion() {
    const { version } = await readPolicyJson(await get("version"), versionSchema);
    return version;
  }

  async function writePolicy(snapshot: Awaited<ReturnType<typeof readPolicy>>, text: string) {
    if (!snapshot.updatedAt) {
      throw new ConnectorError("permanent", "system_denied", "Headscale policy is read-only");
    }

    if (!supportsPolicyMembership(await readVersion())) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "Headscale 0.29.5 or later is required",
      );
    }

    // The validation RPC maps policy test failures to HTTP 400.
    const validation = await send("api/v1/policy/check", "POST", { policy: text });
    await assertResponseOk(validation);
    await validation.body?.cancel();

    const latest = await readPolicy();
    if (latest.updatedAt !== snapshot.updatedAt || latest.text !== snapshot.text) return false;
    const response = await send("api/v1/policy", "PUT", { policy: text });
    const saved = await readPolicyJson(response, policySchema);
    if (saved.policy !== text) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Headscale returned a different policy",
      );
    }
    return true;
  }

  async function expire(path: string, data?: Record<string, string>) {
    const response = await send(path, "POST", data);
    if (response.status === 404) {
      await response.body?.cancel();
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Headscale expiry target was not found",
      );
    }
    await assertResponseOk(response);
    await response.body?.cancel();
  }

  return {
    readPolicy,
    readVersion,
    writePolicy,
    async listUsers() {
      const { users } = await readPolicyJson(await get("api/v1/user"), usersSchema);
      return users;
    },
    async listNodes() {
      const { nodes } = await readPolicyJson(await get("api/v1/node"), nodesSchema);
      return nodes;
    },
    async listPreAuthKeys() {
      const { preAuthKeys } = await readPolicyJson(
        await get("api/v1/preauthkey"),
        preAuthKeysSchema,
      );
      return preAuthKeys;
    },
    async readCredentialExpiry() {
      const { apiKeys } = await readPolicyJson(await get("api/v1/apikey"), apiKeysSchema);
      const ownPrefix = maskedApiKeyPrefix(apiKey);
      const expiration = apiKeys.find(({ prefix }) => prefix === ownPrefix)?.expiration;
      return expiration ? new Date(expiration) : undefined;
    },
    expireNode: (nodeId: string) => expire(`api/v1/node/${nodeId}/expire`),
    expirePreAuthKey: (keyId: string) => expire("api/v1/preauthkey/expire", { id: keyId }),
  };
}

export function createHeadscalePolicyClient(
  connection: Readonly<Record<string, unknown>>,
  apiKey: string,
  options: PolicyClientOptions = {},
) {
  const { baseUrl, scope } = headscaleConnectionSchema.parse(connection);
  const api = createHeadscaleApi(baseUrl, apiKey, options);
  return createPolicyClient(scope.groups, true, api.readPolicy, api.writePolicy);
}
