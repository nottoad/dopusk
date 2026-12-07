import { ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { z } from "zod";
import { type GoogleHttp, parseGoogleResponse, readJson } from "./http";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPES = [
  "https://www.googleapis.com/auth/admin.directory.user.readonly",
  "https://www.googleapis.com/auth/admin.directory.group.readonly",
  "https://www.googleapis.com/auth/admin.directory.group.member",
].join(" ");
const JWT_LIFETIME_SECONDS = 3600;
export const SERVICE_ACCOUNT_TYPE = "service_account";

const serviceAccountSchema = z.object({
  type: z.literal(SERVICE_ACCOUNT_TYPE),
  client_email: z.email(),
  private_key: z.string(),
  private_key_id: z.string().min(1).optional(),
});
const tokenSchema = z.object({
  access_token: z.string().regex(/^[A-Za-z0-9._~+/-]+=*$/),
  expires_in: z.int().positive(),
  token_type: z.string().toLowerCase().pipe(z.literal("bearer")),
});
const rejectionSchema = z.object({
  error: z.enum(["invalid_grant", "invalid_client", "unauthorized_client"]),
});

interface Token {
  readonly value: string;
  readonly refreshAt: number;
}

function jwtPart(value: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export class ServiceAccountTokens {
  private readonly http: GoogleHttp;
  private readonly credentials: string | undefined;
  private readonly delegatedAdmin: string | undefined;
  private cached: Token | undefined;
  private pending: Promise<Token> | undefined;

  constructor(
    http: GoogleHttp,
    credentials: string | undefined,
    delegatedAdmin: string | undefined,
  ) {
    this.http = http;
    this.credentials = credentials;
    this.delegatedAdmin = delegatedAdmin;
  }

  async get(): Promise<Token> {
    if (this.cached && this.http.now() < this.cached.refreshAt) return this.cached;
    this.pending ??= this.exchange()
      .then((token) => {
        this.cached = token;
        return token;
      })
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }

  invalidate(token: Token): void {
    if (this.cached === token) this.cached = undefined;
  }

  private async exchange(): Promise<Token> {
    const assertion = await this.signAssertion();
    const startedAt = this.http.now();
    const response = await this.http.request(new URL(TOKEN_URL), {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }),
    });
    const body = await readJson(response);
    if (!response.ok) {
      if (
        response.status === 401 ||
        (response.status === 400 && rejectionSchema.safeParse(body).success)
      ) {
        throw new ConnectorSecretRejectedError("Google rejected the service account credentials");
      }
      return this.http.throwResponseError(response, body);
    }
    const token = parseGoogleResponse(tokenSchema, body);
    const lifetimeMs = token.expires_in * 1000;
    return {
      value: token.access_token,
      refreshAt: startedAt + lifetimeMs - Math.min(300_000, lifetimeMs / 10),
    };
  }

  private async signAssertion(): Promise<string> {
    try {
      const account = serviceAccountSchema.parse(JSON.parse(this.credentials ?? ""));
      const pem = account.private_key.trim();
      const pkcs8 =
        /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+)\s+-----END PRIVATE KEY-----$/.exec(
          pem,
        )?.[1];
      if (!pkcs8) throw new Error("Expected a PKCS#8 private key");
      const key = await crypto.subtle.importKey(
        "pkcs8",
        Buffer.from(pkcs8, "base64"),
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const iat = Math.floor(this.http.now() / 1000);
      const header = jwtPart({
        alg: "RS256",
        typ: "JWT",
        ...(account.private_key_id ? { kid: account.private_key_id } : {}),
      });
      const claims = jwtPart({
        iss: account.client_email,
        scope: SCOPES,
        aud: TOKEN_URL,
        iat,
        exp: iat + JWT_LIFETIME_SECONDS,
        ...(this.delegatedAdmin ? { sub: this.delegatedAdmin } : {}),
      });
      const input = `${header}.${claims}`;
      const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        key,
        new TextEncoder().encode(input),
      );
      return `${input}.${Buffer.from(signature).toString("base64url")}`;
    } catch {
      throw new ConnectorSecretRejectedError("Invalid Google service account key");
    }
  }
}
