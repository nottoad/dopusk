import { createHash, createHmac } from "node:crypto";
import type { ClockLike } from "@dopusk/config";
import { ConnectorError, ConnectorSecretRejectedError } from "@dopusk/connector-kit";

export const RDS_IAM_TOKEN_EXPIRES_SECONDS = 900;
const RDS_IAM_TOKEN_REFRESH_MARGIN_MS = 60_000;
const RDS_IAM_SERVICE = "rds-db";
const SIGV4_ALGORITHM = "AWS4-HMAC-SHA256";
const SIGV4_TERMINATOR = "aws4_request";
const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const MAX_TRACKED_TOKENS = 10;

export class MissingAwsIamCredentialsError extends ConnectorSecretRejectedError {
  constructor() {
    super("AWS IAM credentials are missing for PostgreSQL RDS IAM authentication");
    this.name = "MissingAwsIamCredentialsError";
  }
}

export interface RdsIamTokenParams {
  readonly hostname: string;
  readonly port: number;
  readonly region: string;
  readonly username: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly now: Date;
  readonly expiresSeconds?: number;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatAmzDate(date: Date): { readonly amzDate: string; readonly dateStamp: string } {
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = pad2(date.getUTCMonth() + 1);
  const day = pad2(date.getUTCDate());
  const hour = pad2(date.getUTCHours());
  const minute = pad2(date.getUTCMinutes());
  const second = pad2(date.getUTCSeconds());
  const dateStamp = `${year}${month}${day}`;
  return { amzDate: `${dateStamp}T${hour}${minute}${second}Z`, dateStamp };
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

/** Build an AWS SigV4 presigned `rds-db:connect` auth token without external AWS SDK dependencies. */
export function buildRdsIamAuthToken(params: RdsIamTokenParams): string {
  const hostname = params.hostname.trim().toLowerCase();
  const region = params.region.trim();
  const username = params.username;
  const accessKeyId = params.accessKeyId.trim();
  const secretAccessKey = params.secretAccessKey;
  const sessionToken = params.sessionToken?.trim();
  const expiresSeconds = params.expiresSeconds ?? RDS_IAM_TOKEN_EXPIRES_SECONDS;

  if (!hostname || !Number.isInteger(params.port) || params.port < 1 || params.port > 65535) {
    throw new ConnectorError(
      "permanent",
      "unknown",
      "Invalid PostgreSQL endpoint for AWS RDS IAM token generation",
    );
  }
  if (!region || !username) {
    throw new ConnectorError(
      "permanent",
      "unknown",
      "Missing region or username for AWS RDS IAM token generation",
    );
  }
  if (!accessKeyId || !secretAccessKey.trim()) {
    throw new MissingAwsIamCredentialsError();
  }
  if (
    !Number.isInteger(expiresSeconds) ||
    expiresSeconds < 1 ||
    expiresSeconds > RDS_IAM_TOKEN_EXPIRES_SECONDS
  ) {
    throw new ConnectorError(
      "permanent",
      "unknown",
      "Invalid expiration window for AWS RDS IAM token generation",
    );
  }
  if (Number.isNaN(params.now.getTime())) {
    throw new ConnectorError("permanent", "unknown", "Invalid clock timestamp");
  }

  const host = `${hostname}:${params.port}`;
  const { amzDate, dateStamp } = formatAmzDate(params.now);
  const credentialScope = `${dateStamp}/${region}/${RDS_IAM_SERVICE}/${SIGV4_TERMINATOR}`;

  const queryEntries: Array<[string, string]> = [
    ["Action", "connect"],
    ["DBUser", username],
    ["X-Amz-Algorithm", SIGV4_ALGORITHM],
    ["X-Amz-Credential", `${accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSeconds)],
    ["X-Amz-SignedHeaders", "host"],
  ];
  if (sessionToken) {
    queryEntries.push(["X-Amz-Security-Token", sessionToken]);
  }

  const canonicalQueryString = queryEntries
    .map(([key, value]): [string, string] => [encodeRfc3986(key), encodeRfc3986(value)])
    .sort(([aKey, aVal], [bKey, bVal]) =>
      aKey === bKey ? (aVal < bVal ? -1 : aVal > bVal ? 1 : 0) : aKey < bKey ? -1 : 1,
    )
    .map(([key, value]) => `${key}=${value}`)
    .join("&");

  const canonicalRequest = [
    "GET",
    "/",
    canonicalQueryString,
    `host:${host}\n`,
    "host",
    EMPTY_PAYLOAD_SHA256,
  ].join("\n");

  const stringToSign = [
    SIGV4_ALGORITHM,
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, RDS_IAM_SERVICE);
  const kSigning = hmacSha256(kService, SIGV4_TERMINATOR);
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  return `${host}/?${canonicalQueryString}&X-Amz-Signature=${signature}`;
}

export interface RdsIamTokenProviderOptions {
  readonly hostname: string;
  readonly port: number;
  readonly region: string;
  readonly username: string;
  readonly accessKeyId: string | undefined;
  readonly secretAccessKey: string | undefined;
  readonly sessionToken?: string | undefined;
  readonly clock: ClockLike;
}

export interface RdsIamTokenProvider {
  getToken(): Promise<string>;
  invalidate(): void;
  scrubbedSecrets(): readonly string[];
}

interface CachedRdsIamToken {
  readonly value: string;
  readonly issuedAtMs: number;
  readonly refreshAtMs: number;
}

export function createRdsIamTokenProvider(
  options: RdsIamTokenProviderOptions,
): RdsIamTokenProvider {
  let cached: CachedRdsIamToken | undefined;
  const trackedTokens = new Set<string>();

  const recordToken = (token: string): void => {
    for (const candidate of [token, encodeURIComponent(token)]) {
      if (trackedTokens.has(candidate)) {
        trackedTokens.delete(candidate);
      }
      trackedTokens.add(candidate);
    }
    while (trackedTokens.size > MAX_TRACKED_TOKENS * 2) {
      const oldest = trackedTokens.values().next().value;
      if (oldest === undefined) break;
      trackedTokens.delete(oldest);
    }
  };

  return {
    async getToken(): Promise<string> {
      const accessKeyId = options.accessKeyId?.trim() ?? "";
      const secretAccessKey = options.secretAccessKey ?? "";
      if (!accessKeyId || secretAccessKey.trim() === "") {
        throw new MissingAwsIamCredentialsError();
      }
      const now = options.clock.now();
      const nowMs = now.getTime();
      if (cached && nowMs >= cached.issuedAtMs && nowMs < cached.refreshAtMs) {
        return cached.value;
      }
      const value = buildRdsIamAuthToken({
        hostname: options.hostname,
        port: options.port,
        region: options.region,
        username: options.username,
        accessKeyId,
        secretAccessKey,
        sessionToken: options.sessionToken,
        now,
      });
      recordToken(value);
      cached = {
        value,
        issuedAtMs: nowMs,
        refreshAtMs: nowMs + RDS_IAM_TOKEN_EXPIRES_SECONDS * 1000 - RDS_IAM_TOKEN_REFRESH_MARGIN_MS,
      };
      return value;
    },
    invalidate(): void {
      cached = undefined;
    },
    scrubbedSecrets(): readonly string[] {
      return [...trackedTokens];
    },
  };
}
