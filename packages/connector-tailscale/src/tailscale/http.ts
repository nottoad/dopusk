import { ConnectorError } from "@dopusk/connector-kit";
import { z } from "zod";
import { createPolicyClient } from "../client";
import {
  assertResponseOk,
  createPolicyRequest,
  type PolicyClientOptions,
  readPolicyJson,
} from "../http";
import { tailscaleConnectionSchema } from "../schema";
import type { TailscaleTokens } from "./oauth";

export const TAILSCALE_API = "https://api.tailscale.com/api/v2";

const settingsSchema = z.object({ aclsExternallyManagedOn: z.boolean() });
const usersSchema = z.object({
  users: z.array(
    z.object({
      id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
      displayName: z.string().optional(),
      loginName: z.string().min(1),
      type: z.enum(["member", "shared"]),
      role: z.enum([
        "owner",
        "admin",
        "it-admin",
        "network-admin",
        "billing-admin",
        "auditor",
        "member",
      ]),
      status: z.enum(["active", "idle", "suspended", "needs-approval", "over-billing-limit"]),
      deviceCount: z.number().int().nonnegative().optional(),
      lastSeen: z.string().optional(),
    }),
  ),
});

type Request = (url: URL, init: RequestInit) => Promise<Response>;

export function createTailscaleRequest(fetcher: Request, tokens: TailscaleTokens): Request {
  return async (url, init) => {
    const headers = new Headers(init.headers);
    const token = await tokens.get();
    headers.set("authorization", `Bearer ${token.value}`);
    const response = await fetcher(url, { ...init, headers });
    if (response.status !== 401) return response;

    await response.body?.cancel();
    tokens.invalidate(token);
    const refreshed = await tokens.get();
    headers.set("authorization", `Bearer ${refreshed.value}`);
    const retry = await fetcher(url, { ...init, headers });
    if (retry.status === 401) tokens.invalidate(refreshed);
    return retry;
  };
}

export function createTailscaleApi(tailnet: string, read: Request, write: Request = read) {
  const base = `${TAILSCALE_API}/tailnet/${encodeURIComponent(tailnet)}`;
  const acl = new URL(`${base}/acl`);
  const settings = new URL(`${base}/settings`);
  const users = new URL(`${base}/users`);
  users.searchParams.set("type", "member");
  const json = { accept: "application/json" };

  async function readSettings() {
    return readPolicyJson(await read(settings, { headers: json }), settingsSchema);
  }

  return {
    readSettings,
    async readPolicy() {
      const response = await read(acl, { headers: { accept: "application/hujson" } });
      await assertResponseOk(response);
      const text = await response
        .arrayBuffer()
        .then((body) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body))
        .catch(() => {
          throw new ConnectorError(
            "retryable",
            "system_unavailable",
            "Invalid Tailscale policy response",
          );
        });
      return { text, etag: response.headers.get("etag") };
    },
    async writePolicy({ etag }: { etag: string | null }, text: string) {
      if (
        !etag ||
        !/^(?:"[^"]+"|[a-zA-Z0-9._:-]+)$/.test(etag) ||
        etag === "ts-default" ||
        etag === '"ts-default"'
      ) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          "Missing a usable Tailscale policy ETag",
        );
      }
      const { aclsExternallyManagedOn } = await readSettings();
      if (aclsExternallyManagedOn) {
        throw new ConnectorError(
          "permanent",
          "system_denied",
          "Tailscale policy is managed externally",
        );
      }
      const response = await write(acl, {
        method: "POST",
        headers: {
          accept: "application/hujson",
          "content-type": "application/hujson",
          "if-match": etag,
        },
        body: text,
      });
      if (response.status === 412) {
        await response.body?.cancel();
        return false;
      }
      await assertResponseOk(response);
      await response.body?.cancel();
      return true;
    },
    async listUsers() {
      const body = await readPolicyJson(await read(users, { headers: json }), usersSchema);
      return body.users.filter((user) => user.type === "member");
    },
    async suspendUser(id: string) {
      const url = new URL(`${TAILSCALE_API}/users/${encodeURIComponent(id)}/suspend`);
      const response = await write(url, { method: "POST", headers: json });
      if (response.status === 404) {
        await response.body?.cancel();
        return false;
      }
      await assertResponseOk(response);
      await response.body?.cancel();
      return true;
    },
  };
}

export function createTailscalePolicyClient(
  connection: Readonly<Record<string, unknown>>,
  getAccessToken: () => Promise<string>,
  options: PolicyClientOptions = {},
) {
  const { tailnet, scope } = tailscaleConnectionSchema.parse(connection);
  const api = createTailscaleApi(tailnet, createPolicyRequest(getAccessToken, options));
  return createPolicyClient(scope.groups, false, api.readPolicy, api.writePolicy);
}
