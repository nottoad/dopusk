import { createPrivateKey } from "node:crypto";
import { ConnectorError, ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { z } from "zod";
import type { GitHubHttp } from "./http";
import { type GitHubConnection, githubOrgSchema } from "./schema";

const installationSchema = z.object({
  id: z.number().int().positive(),
  account: z.object({ login: githubOrgSchema, type: z.literal("Organization") }),
  permissions: z.object({ members: z.string().optional() }),
});

const installationTokenSchema = z.object({
  token: z.string().min(1),
  expires_at: z.iso.datetime(),
  permissions: z.object({ members: z.enum(["read", "write"]) }),
});

interface InstallationToken {
  readonly value: string;
  readonly refreshAt: number;
}

function jwtPart(value: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export class GitHubAppTokens {
  private readonly http: GitHubHttp;
  private readonly connection: GitHubConnection;
  private readonly pem: string | undefined;
  private readonly permission: "read" | "write";
  private current?: InstallationToken;
  private pending?: Promise<InstallationToken>;

  constructor(
    http: GitHubHttp,
    connection: GitHubConnection,
    pem: string | undefined,
    permission: "read" | "write",
  ) {
    this.http = http;
    this.connection = connection;
    this.pem = pem;
    this.permission = permission;
  }

  get(): Promise<InstallationToken> {
    if (this.current && this.http.now() < this.current.refreshAt) {
      return Promise.resolve(this.current);
    }
    this.pending ??= this.exchange()
      .then((token) => {
        this.current = token;
        return token;
      })
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }

  invalidate(token: InstallationToken): void {
    if (this.current === token) this.current = undefined;
  }

  private async exchange(): Promise<InstallationToken> {
    const assertion = await this.signAssertion();
    const { org, installationId } = this.connection;
    const { data: installation } = await this.http.request(
      this.http.url(`orgs/${org}/installation`),
      assertion,
      installationSchema,
    );
    if (
      installation.account.login !== org ||
      (installationId && installation.id !== installationId)
    ) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "GitHub App installation does not match the organization",
      );
    }
    const members = installation.permissions.members;
    if (members !== "write" && !(members === "read" && this.permission === "read")) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "GitHub App installation lacks Members permission",
      );
    }
    const { data } = await this.http.request(
      this.http.url(`app/installations/${installation.id}/access_tokens`),
      assertion,
      installationTokenSchema,
      { method: "POST", body: { permissions: { members: this.permission } } },
    );
    if (data.permissions.members !== this.permission) {
      throw new ConnectorError("permanent", "system_denied", "Unexpected GitHub token permissions");
    }
    const expiresAt = Date.parse(data.expires_at);
    const now = this.http.now();
    const lifetime = expiresAt - now;
    if (!Number.isFinite(expiresAt) || lifetime <= 0) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "GitHub returned an expired installation token",
      );
    }
    return { value: data.token, refreshAt: expiresAt - Math.min(60_000, lifetime / 10) };
  }

  private async signAssertion(): Promise<string> {
    const issuer = this.connection.clientId ?? String(this.connection.appId);
    try {
      const privateKey = createPrivateKey(this.pem ?? "");
      const pkcs8 = Uint8Array.from(privateKey.export({ type: "pkcs8", format: "der" }));
      const key = await crypto.subtle.importKey(
        "pkcs8",
        pkcs8,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const now = Math.floor(this.http.now() / 1000);
      const header = jwtPart({ alg: "RS256", typ: "JWT" });
      const claims = jwtPart({ iss: issuer, iat: now - 60, exp: now + 540 });
      const input = `${header}.${claims}`;
      const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        key,
        new TextEncoder().encode(input),
      );
      return `${input}.${Buffer.from(signature).toString("base64url")}`;
    } catch {
      throw new ConnectorSecretRejectedError("Invalid GitHub App private key");
    }
  }
}
