import { constants, createPrivateKey, type KeyObject, sign } from "node:crypto";
import type { ClockLike } from "@dopusk/config";
import {
  ConnectorError,
  type ConnectorErrorReason,
  ConnectorSecretRejectedError,
} from "@dopusk/connector-kit";
import { z } from "zod";
import {
  DEFAULT_YANDEX_IAM_ENDPOINT,
  DEFAULT_YANDEX_MDB_ENDPOINT,
  DEFAULT_YANDEX_OPERATION_ENDPOINT,
  parseYandexEndpoint,
} from "./schema";

export const YANDEX_JWT_TTL_SECONDS = 3600;
const YANDEX_IAM_REFRESH_MARGIN_MS = 300_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
// Creating a user on a cluster with many databases takes well over a minute.
export const DEFAULT_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_MAX_POLL_ATTEMPTS = 150;
export const DEFAULT_OPERATION_TIMEOUT_MS = 300_000;
export const MAX_LIST_PAGES = 200;
const MAX_TRACKED_DYNAMIC_SECRETS = 40;
const PEM_PRIVATE_KEY_LABELS = ["PRIVATE KEY", "RSA PRIVATE KEY"] as const;

export function extractPemPrivateKeyBlock(input: string): string | undefined {
  for (const label of PEM_PRIVATE_KEY_LABELS) {
    const begin = `-----BEGIN ${label}-----`;
    const end = `-----END ${label}-----`;
    const start = input.indexOf(begin);
    if (start === -1) continue;
    const bodyStart = start + begin.length;
    const endStart = input.indexOf(end, bodyStart);
    if (endStart === -1) continue;
    if (input.slice(bodyStart, endStart).trim().length === 0) continue;
    return input.slice(start, endStart + end.length);
  }
  return undefined;
}

export class InvalidYandexMdbCredentialsError extends ConnectorSecretRejectedError {
  constructor(message = "Invalid or missing Yandex Cloud service account key JSON") {
    super(message);
    this.name = "InvalidYandexMdbCredentialsError";
  }
}

export class YandexMdbUserAlreadyExistsError extends Error {
  constructor() {
    super("Yandex Managed PostgreSQL user already exists");
    this.name = "YandexMdbUserAlreadyExistsError";
  }
}

export class YandexMdbOperationNotFoundError extends ConnectorError {
  constructor() {
    super("permanent", "system_unavailable", "Yandex Managed PostgreSQL operation was not found");
    this.name = "YandexMdbOperationNotFoundError";
  }
}

const yandexSaKeySchema = z.object({
  id: z.string().trim().min(1),
  service_account_id: z.string().trim().min(1),
  private_key: z.string().trim().min(1),
});

const iamTokenResponseSchema = z.object({
  iamToken: z.string().min(1),
  expiresAt: z.string().min(1),
});

const yandexPermissionSchema = z.object({
  databaseName: z.string().min(1),
});

const yandexUserSchema = z.object({
  name: z.string().min(1),
  clusterId: z.string().optional(),
  login: z.boolean().default(true),
  grants: z.array(z.string()).default([]),
  permissions: z.array(yandexPermissionSchema).default([]),
  authMethod: z.string().optional(),
});

const yandexListUsersResponseSchema = z.object({
  users: z.array(yandexUserSchema).default([]),
  nextPageToken: z.string().optional(),
});

const yandexClusterSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  status: z.string().optional(),
  health: z.string().optional(),
});

const yandexOperationErrorSchema = z.object({
  code: z.number().int(),
  message: z.string().optional(),
});

const yandexErrorSchema = z.object({
  message: z.string().optional(),
});

// Known provider messages; the provider does not guarantee them as a contract.
const CONNECTION_BUDGET_SIGNATURES = [
  "max_connections is less than sum of users connection limit",
  "conn_limit is too high",
];

export const yandexOperationSchema = z.object({
  id: z.string().min(1),
  done: z.boolean().default(false),
  error: yandexOperationErrorSchema.optional(),
});

export interface ParsedYandexSaKey {
  readonly id: string;
  readonly serviceAccountId: string;
  readonly rawPrivateKey: string;
  readonly privateKeyPem: string;
  readonly keyObject: KeyObject;
}

export interface YandexMdbUser {
  readonly name: string;
  readonly clusterId?: string;
  readonly login: boolean;
  readonly grants: readonly string[];
  readonly permissions: readonly { readonly databaseName: string }[];
  readonly authMethod?: string;
}

export interface YandexMdbCluster {
  readonly id: string;
  readonly name?: string;
  readonly status?: string;
  readonly health?: string;
}

export type YandexMdbCreateUserSpec = {
  readonly name: string;
  readonly login: boolean;
  readonly grants?: readonly string[];
  readonly permissions?: readonly { readonly databaseName: string }[];
} & (
  | { readonly authMethod?: "AUTH_METHOD_IAM" }
  | {
      readonly authMethod: "AUTH_METHOD_PASSWORD";
      readonly login: false;
      readonly password: string;
      readonly idempotencyKey: string;
    }
);

export interface YandexMdbUpdateUserPatch {
  readonly login?: boolean;
  readonly grants?: readonly string[];
  readonly permissions?: readonly { readonly databaseName: string }[];
  readonly password?: string;
}

export type YandexMdbOperation = z.output<typeof yandexOperationSchema>;

export interface YandexMdbOperationHooks {
  readonly onOperation?: (operation: YandexMdbOperation) => Promise<void>;
  readonly onTerminal?: (operation: YandexMdbOperation) => Promise<void>;
}

export interface YandexMdbUpdateOptions extends YandexMdbOperationHooks {
  readonly idempotencyKey?: string;
}

export type YandexFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface YandexIamTokenProviderOptions {
  readonly saKeyJson: string | undefined;
  readonly iamEndpoint?: string;
  readonly clock: ClockLike;
  readonly fetch?: YandexFetch;
  readonly requestTimeoutMs?: number;
}

export interface YandexIamTokenProvider {
  getToken(): Promise<string>;
  invalidate(token?: string): void;
  scrubbedSecrets(): readonly string[];
}

export interface YandexMdbClientOptions extends Omit<YandexIamTokenProviderOptions, "saKeyJson"> {
  readonly clusterId: string;
  readonly connLimit: number;
  // Unused when `tokenProvider` is given.
  readonly saKeyJson?: string;
  readonly mdbEndpoint?: string;
  readonly operationEndpoint?: string;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
  readonly operationTimeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  // Shares one token cache with the organization client; without it a provider is created from the key.
  readonly tokenProvider?: YandexIamTokenProvider;
}

export interface YandexMdbClient {
  getIamToken(): Promise<string>;
  invalidateIamToken(token?: string): void;
  getCluster(): Promise<YandexMdbCluster>;
  listUsers(): Promise<readonly YandexMdbUser[]>;
  getUser(name: string): Promise<YandexMdbUser | null>;
  createUser(spec: YandexMdbCreateUserSpec, hooks?: YandexMdbOperationHooks): Promise<void>;
  waitCreateUserOperation(
    id: string,
    hooks?: Pick<YandexMdbOperationHooks, "onTerminal">,
  ): Promise<void>;
  updateUser(
    name: string,
    patch: YandexMdbUpdateUserPatch,
    options?: YandexMdbUpdateOptions,
  ): Promise<void>;
  waitPasswordOperation(operation: YandexMdbOperation): Promise<YandexMdbOperation>;
  getPasswordOperation(id: string): Promise<YandexMdbOperation>;
  deleteUser(name: string): Promise<void>;
  scrubbedSecrets(): readonly string[];
}

function encodeJwtSegment(value: Readonly<Record<string, string | number>>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function parseRetryAfterMs(header: string | null, nowMs: number): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return Number.isSafeInteger(ms) ? ms : undefined;
  }
  const timestamp = Date.parse(trimmed);
  return Number.isNaN(timestamp) ? undefined : Math.max(0, timestamp - nowMs);
}

function extractKeySecrets(raw: string | undefined): readonly string[] {
  if (!raw || raw.trim() === "") return [];
  const secrets = new Set<string>([raw]);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      "private_key" in parsed &&
      typeof parsed.private_key === "string" &&
      parsed.private_key.trim() !== ""
    ) {
      secrets.add(parsed.private_key);
      const pem = extractPemPrivateKeyBlock(parsed.private_key);
      if (pem) secrets.add(pem);
    }
  } catch {
    const pem = extractPemPrivateKeyBlock(raw);
    if (pem) secrets.add(pem);
  }
  return [...secrets];
}

/** Parse and validate a Yandex Cloud service account authorized key JSON payload. */
export function parseYandexServiceAccountKey(raw: string | undefined): ParsedYandexSaKey {
  if (!raw || raw.trim() === "") {
    throw new InvalidYandexMdbCredentialsError(
      "Yandex Cloud service account key JSON is missing in secrets.yandexSaKeyJsonEnv",
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    throw new InvalidYandexMdbCredentialsError();
  }
  const validated = yandexSaKeySchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new InvalidYandexMdbCredentialsError();
  }
  const rawPrivateKey = validated.data.private_key;
  const privateKeyPem = extractPemPrivateKeyBlock(rawPrivateKey);
  if (!privateKeyPem) {
    throw new InvalidYandexMdbCredentialsError();
  }
  let keyObject: KeyObject;
  try {
    keyObject = createPrivateKey({ key: privateKeyPem, format: "pem" });
  } catch {
    throw new InvalidYandexMdbCredentialsError();
  }
  if (keyObject.asymmetricKeyType !== "rsa") {
    throw new InvalidYandexMdbCredentialsError();
  }
  return {
    id: validated.data.id,
    serviceAccountId: validated.data.service_account_id,
    rawPrivateKey,
    privateKeyPem,
    keyObject,
  };
}

/** Build a PS256-signed JWT for Yandex Cloud IAM token exchange without external dependencies. */
export function buildYandexIamJwt(params: {
  readonly key: ParsedYandexSaKey;
  readonly audience: string;
  readonly now: Date;
  readonly ttlSeconds?: number;
}): string {
  const nowMs = params.now.getTime();
  if (Number.isNaN(nowMs)) {
    throw new ConnectorError("permanent", "unknown", "Invalid clock timestamp");
  }
  const ttlSeconds = params.ttlSeconds ?? YANDEX_JWT_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > YANDEX_JWT_TTL_SECONDS) {
    throw new ConnectorError("permanent", "unknown", "Invalid Yandex IAM JWT lifetime");
  }
  const iat = Math.floor(nowMs / 1000);
  const header = encodeJwtSegment({
    typ: "JWT",
    alg: "PS256",
    kid: params.key.id,
  });
  const payload = encodeJwtSegment({
    iss: params.key.serviceAccountId,
    aud: params.audience,
    iat,
    exp: iat + ttlSeconds,
  });
  const signingInput = `${header}.${payload}`;
  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: params.key.keyObject,
    padding: constants.RSA_PKCS1_PSS_PADDING,
    saltLength: 32,
  });
  return `${signingInput}.${signature.toString("base64url")}`;
}

export function normalizeEndpoint(
  raw: string | undefined,
  fallback: string,
  label: string,
): string {
  const value = raw ?? fallback;
  const normalized = parseYandexEndpoint(value);
  if (!normalized) {
    throw new ConnectorError("permanent", "unknown", `Invalid Yandex ${label} endpoint URL`);
  }
  return normalized;
}

interface CachedIamToken {
  readonly value: string;
  readonly issuedAtMs: number;
  readonly refreshAtMs: number;
}

export function createYandexIamTokenProvider(
  options: YandexIamTokenProviderOptions,
): YandexIamTokenProvider {
  const iamEndpoint = normalizeEndpoint(options.iamEndpoint, DEFAULT_YANDEX_IAM_ENDPOINT, "IAM");
  const tokenUrl = `${iamEndpoint}/iam/v1/tokens`;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const staticSecrets = extractKeySecrets(options.saKeyJson);
  const dynamicSecrets = new Set<string>();

  let parsedKey: ParsedYandexSaKey | undefined;
  let cached: CachedIamToken | undefined;
  let pending: Promise<string> | undefined;

  const trackSecret = (value: string): void => {
    if (value.length === 0) return;
    for (const candidate of [value, encodeURIComponent(value)]) {
      if (dynamicSecrets.has(candidate)) dynamicSecrets.delete(candidate);
      dynamicSecrets.add(candidate);
    }
    while (dynamicSecrets.size > MAX_TRACKED_DYNAMIC_SECRETS) {
      const oldest = dynamicSecrets.values().next().value;
      if (oldest === undefined) break;
      dynamicSecrets.delete(oldest);
    }
  };

  const getKey = (): ParsedYandexSaKey => {
    if (!parsedKey) {
      parsedKey = parseYandexServiceAccountKey(options.saKeyJson);
    }
    return parsedKey;
  };

  const exchange = async (): Promise<string> => {
    const key = getKey();
    const now = options.clock.now();
    const nowMs = now.getTime();
    const jwt = buildYandexIamJwt({ key, audience: tokenUrl, now });
    trackSecret(jwt);
    const sigPart = jwt.split(".")[2];
    if (sigPart) trackSecret(sigPart);

    let response: Response;
    try {
      response = await fetchImpl(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jwt }),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Yandex IAM token exchange request failed",
      );
    }

    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        throw new ConnectorSecretRejectedError(
          `Yandex IAM rejected the service account credentials (HTTP ${response.status})`,
        );
      }
      if (response.status === 429 || response.status >= 500) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          `Yandex IAM returned HTTP ${response.status}`,
          { retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after"), nowMs) },
        );
      }
      throw new ConnectorError(
        "permanent",
        "system_denied",
        `Yandex IAM returned HTTP ${response.status}`,
      );
    }

    const parsed = iamTokenResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Invalid Yandex IAM token response",
      );
    }
    const { iamToken, expiresAt } = parsed.data;
    trackSecret(iamToken);
    const expiresAtMs = Date.parse(expiresAt);
    if (Number.isNaN(expiresAtMs) || expiresAtMs <= nowMs) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Invalid Yandex IAM token expiration timestamp",
      );
    }
    const lifetimeMs = expiresAtMs - nowMs;
    const marginMs = Math.min(YANDEX_IAM_REFRESH_MARGIN_MS, Math.floor(lifetimeMs / 10));
    cached = {
      value: iamToken,
      issuedAtMs: nowMs,
      refreshAtMs: expiresAtMs - marginMs,
    };
    return iamToken;
  };

  return {
    async getToken(): Promise<string> {
      const nowMs = options.clock.now().getTime();
      if (cached && nowMs >= cached.issuedAtMs && nowMs < cached.refreshAtMs) {
        return cached.value;
      }
      pending ??= exchange().finally(() => {
        pending = undefined;
      });
      return pending;
    },
    invalidate(token?: string): void {
      if (!token || cached?.value === token) {
        cached = undefined;
      }
    },
    scrubbedSecrets(): readonly string[] {
      return [...new Set([...staticSecrets, ...dynamicSecrets])];
    },
  };
}

function connectionBudgetExceeded(detail: string): ConnectorError {
  return new ConnectorError(
    "permanent",
    "yandex_mdb_connection_budget_exceeded",
    `Yandex Managed PostgreSQL cluster has no free connection budget for a new user (${detail})`,
  );
}

function isConnectionBudgetExceeded(message: string | undefined): boolean {
  return (
    message !== undefined &&
    CONNECTION_BUDGET_SIGNATURES.some((signature) => message.includes(signature))
  );
}

function mapOperationError(
  error: z.output<typeof yandexOperationErrorSchema>,
  missingReason: ConnectorErrorReason,
  createUser: boolean,
): never {
  const { code } = error;
  if (code === 6 && createUser) {
    throw new YandexMdbUserAlreadyExistsError();
  }
  if (code === 16) {
    throw new ConnectorSecretRejectedError(
      "Yandex Managed PostgreSQL operation failed authentication (code 16)",
    );
  }
  if (code === 7) {
    throw new ConnectorError(
      "permanent",
      "system_denied",
      "Yandex Managed PostgreSQL operation was denied (code 7)",
    );
  }
  if (code === 5) {
    throw new ConnectorError(
      "permanent",
      missingReason,
      "Yandex Managed PostgreSQL resource was not found (code 5)",
    );
  }
  if (createUser && isConnectionBudgetExceeded(error.message)) {
    throw connectionBudgetExceeded(`code ${code}`);
  }
  if (code === 4 || code === 8 || code === 10 || code === 13 || code === 14) {
    throw new ConnectorError(
      "retryable",
      "system_unavailable",
      `Yandex Managed PostgreSQL operation failed transiently (code ${code})`,
    );
  }
  throw new ConnectorError(
    "permanent",
    "system_denied",
    `Yandex Managed PostgreSQL operation failed (code ${code})`,
  );
}

// The operation ID is stored in the database, which must never hold a password.
function requireSafeOperationId(id: string, password: string): void {
  if (id.includes(password)) {
    throw new ConnectorError(
      "retryable",
      "system_unavailable",
      "Yandex Managed PostgreSQL returned an invalid operation ID",
    );
  }
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createYandexMdbClient(options: YandexMdbClientOptions): YandexMdbClient {
  const mdbEndpoint = normalizeEndpoint(options.mdbEndpoint, DEFAULT_YANDEX_MDB_ENDPOINT, "MDB");
  const operationEndpoint = normalizeEndpoint(
    options.operationEndpoint,
    DEFAULT_YANDEX_OPERATION_ENDPOINT,
    "Operation",
  );
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxPollAttempts = options.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;
  const operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
  const sleep = options.sleep ?? defaultSleep;
  const encodedClusterId = encodeURIComponent(options.clusterId);
  const clusterUrl = `${mdbEndpoint}/managed-postgresql/v1/clusters/${encodedClusterId}`;
  const usersUrl = `${clusterUrl}/users`;

  const tokenProvider =
    options.tokenProvider ??
    createYandexIamTokenProvider({ ...options, saKeyJson: options.saKeyJson });

  async function requestJson<T>(
    url: string,
    init: {
      readonly method: "GET" | "POST" | "PATCH" | "DELETE";
      readonly body?: unknown;
      readonly idempotencyKey?: string;
    },
    schema: z.ZodType<T>,
    opts: {
      readonly notFoundAsNull?: boolean;
      readonly notFoundReason?: ConnectorErrorReason;
      readonly conflictAsAlreadyExists?: boolean;
      readonly conflictAsRetryable?: boolean;
      readonly detectConnectionBudget?: boolean;
      readonly requestTimeoutMs?: number;
    } = {},
  ): Promise<T | null> {
    const execute = async (token: string): Promise<Response> => {
      try {
        return await fetchImpl(url, {
          method: init.method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
            ...(init.idempotencyKey !== undefined
              ? { "Idempotency-Key": init.idempotencyKey }
              : {}),
          },
          ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
          redirect: "manual",
          signal: AbortSignal.timeout(opts.requestTimeoutMs ?? timeoutMs),
        });
      } catch {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          "Yandex Managed PostgreSQL API request failed",
        );
      }
    };

    let token = await tokenProvider.getToken();
    let response = await execute(token);
    if (response.status === 401) {
      tokenProvider.invalidate(token);
      token = await tokenProvider.getToken();
      response = await execute(token);
    }

    if (response.status === 404 && opts.notFoundAsNull) {
      return null;
    }

    const payload: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      if (response.status === 401) {
        tokenProvider.invalidate(token);
        throw new ConnectorSecretRejectedError("Yandex Cloud rejected the IAM token (HTTP 401)");
      }
      if (response.status === 403) {
        throw new ConnectorError(
          "permanent",
          "system_denied",
          "Yandex Cloud denied the Managed PostgreSQL API request (HTTP 403)",
        );
      }
      if (response.status === 404) {
        throw new ConnectorError(
          "permanent",
          opts.notFoundReason ?? "system_unavailable",
          "Yandex Managed PostgreSQL resource was not found (HTTP 404)",
        );
      }
      if (response.status === 409 && opts.conflictAsAlreadyExists) {
        throw new YandexMdbUserAlreadyExistsError();
      }
      if (response.status === 409 && opts.conflictAsRetryable) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          "Yandex Managed PostgreSQL has another operation in progress",
        );
      }
      if (response.status === 429 || response.status >= 500) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          `Yandex Managed PostgreSQL API returned HTTP ${response.status}`,
          {
            retryAfterMs: parseRetryAfterMs(
              response.headers.get("retry-after"),
              options.clock.now().getTime(),
            ),
          },
        );
      }
      const providerError = yandexErrorSchema.safeParse(payload);
      if (
        opts.detectConnectionBudget &&
        providerError.success &&
        isConnectionBudgetExceeded(providerError.data.message)
      ) {
        throw connectionBudgetExceeded(`HTTP ${response.status}`);
      }
      throw new ConnectorError(
        "permanent",
        "system_denied",
        `Yandex Managed PostgreSQL API returned HTTP ${response.status}`,
      );
    }

    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Invalid Yandex Managed PostgreSQL API response",
      );
    }
    return parsed.data;
  }

  async function pollOperation(
    initial: z.output<typeof yandexOperationSchema>,
    missingReason: ConnectorErrorReason,
    createUser = false,
    onTerminal?: YandexMdbOperationHooks["onTerminal"],
  ): Promise<void> {
    let op = initial;
    const startedAtMs = options.clock.now().getTime();
    let attempts = 0;

    while (!op.done) {
      const elapsedMs = options.clock.now().getTime() - startedAtMs;
      if (attempts >= maxPollAttempts || elapsedMs >= operationTimeoutMs) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          "Yandex Managed PostgreSQL operation timed out",
        );
      }
      await sleep(pollIntervalMs);
      attempts += 1;
      const opUrl = `${operationEndpoint}/operations/${encodeURIComponent(op.id)}`;
      const next = await requestJson(opUrl, { method: "GET" }, yandexOperationSchema, {
        notFoundReason: "system_unavailable",
      });
      if (!next) {
        throw new ConnectorError(
          "permanent",
          "system_unavailable",
          "Yandex Managed PostgreSQL operation was not found",
        );
      }
      op = next;
    }

    await onTerminal?.(op);
    if (op.error) {
      mapOperationError(op.error, missingReason, createUser);
    }
  }

  async function readOperation(
    id: string,
    remainingMs?: number,
  ): Promise<YandexMdbOperation | null> {
    const operation = await requestJson(
      `${operationEndpoint}/operations/${encodeURIComponent(id)}`,
      { method: "GET" },
      yandexOperationSchema,
      {
        notFoundAsNull: true,
        ...(remainingMs !== undefined
          ? { requestTimeoutMs: Math.max(1, Math.min(timeoutMs, remainingMs)) }
          : {}),
      },
    );
    if (operation && operation.id !== id)
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Yandex Managed PostgreSQL returned another operation",
      );
    return operation;
  }

  async function getPasswordOperation(
    id: string,
    remainingMs?: number,
  ): Promise<YandexMdbOperation> {
    const operation = await readOperation(id, remainingMs);
    if (!operation)
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Yandex Managed PostgreSQL operation status is unavailable",
      );
    return operation;
  }

  async function waitPasswordOperation(initial: YandexMdbOperation): Promise<YandexMdbOperation> {
    let operation = initial;
    const startedAtMs = options.clock.now().getTime();
    let attempts = 0;
    while (!operation.done) {
      if (
        attempts >= maxPollAttempts ||
        options.clock.now().getTime() - startedAtMs >= operationTimeoutMs
      ) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          "Yandex Managed PostgreSQL operation timed out",
        );
      }
      await sleep(pollIntervalMs);
      attempts += 1;
      const remainingMs = operationTimeoutMs - (options.clock.now().getTime() - startedAtMs);
      if (remainingMs <= 0) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          "Yandex Managed PostgreSQL operation timed out",
        );
      }
      operation = await getPasswordOperation(operation.id, remainingMs);
    }
    return operation;
  }

  return {
    getPasswordOperation,
    waitPasswordOperation,
    getIamToken(): Promise<string> {
      return tokenProvider.getToken();
    },
    invalidateIamToken(token?: string): void {
      tokenProvider.invalidate(token);
    },
    async getCluster(): Promise<YandexMdbCluster> {
      const cluster = await requestJson(clusterUrl, { method: "GET" }, yandexClusterSchema, {
        notFoundReason: "system_unavailable",
      });
      if (!cluster) {
        throw new ConnectorError(
          "permanent",
          "system_unavailable",
          "Yandex Managed PostgreSQL cluster was not found",
        );
      }
      return cluster;
    },
    async listUsers(): Promise<readonly YandexMdbUser[]> {
      const all: YandexMdbUser[] = [];
      const seenTokens = new Set<string>();
      let pageToken: string | undefined;

      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const url = new URL(usersUrl);
        url.searchParams.set("pageSize", "100");
        if (pageToken) url.searchParams.set("pageToken", pageToken);
        const result = await requestJson(
          url.toString(),
          { method: "GET" },
          yandexListUsersResponseSchema,
          { notFoundReason: "system_unavailable" },
        );
        if (!result) {
          throw new ConnectorError(
            "permanent",
            "system_unavailable",
            "Yandex Managed PostgreSQL cluster was not found",
          );
        }
        all.push(...result.users);
        const nextToken = result.nextPageToken?.trim();
        if (!nextToken) return all;
        if (seenTokens.has(nextToken)) {
          throw new ConnectorError(
            "retryable",
            "system_unavailable",
            "Yandex Managed PostgreSQL returned a repeated pagination token",
          );
        }
        seenTokens.add(nextToken);
        pageToken = nextToken;
      }

      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Yandex Managed PostgreSQL user pagination exceeded limit",
      );
    },
    async getUser(name: string): Promise<YandexMdbUser | null> {
      return requestJson(
        `${usersUrl}/${encodeURIComponent(name)}`,
        { method: "GET" },
        yandexUserSchema,
        { notFoundAsNull: true },
      );
    },
    async createUser(
      spec: YandexMdbCreateUserSpec,
      hooks: YandexMdbOperationHooks = {},
    ): Promise<void> {
      const op = await requestJson(
        usersUrl,
        {
          method: "POST",
          ...(spec.authMethod === "AUTH_METHOD_PASSWORD"
            ? { idempotencyKey: spec.idempotencyKey }
            : {}),
          body: {
            userSpec: {
              name: spec.name,
              login: spec.login,
              connLimit: String(options.connLimit),
              authMethod: spec.authMethod ?? "AUTH_METHOD_IAM",
              ...(spec.authMethod === "AUTH_METHOD_PASSWORD"
                ? {
                    password: spec.password,
                    userPasswordEncryption: "USER_PASSWORD_ENCRYPTION_SCRAM_SHA_256",
                  }
                : {}),
              ...(spec.grants && spec.grants.length > 0 ? { grants: [...spec.grants] } : {}),
              ...(spec.permissions && spec.permissions.length > 0
                ? { permissions: [...spec.permissions] }
                : {}),
            },
          },
        },
        yandexOperationSchema,
        {
          notFoundReason: "system_unavailable",
          conflictAsAlreadyExists: true,
          detectConnectionBudget: true,
        },
      );
      if (!op) {
        throw new ConnectorError(
          "permanent",
          "system_unavailable",
          "Yandex Managed PostgreSQL cluster was not found",
        );
      }
      if (spec.authMethod === "AUTH_METHOD_PASSWORD") {
        requireSafeOperationId(op.id, spec.password);
      }
      await hooks.onOperation?.(op);
      await pollOperation(op, "system_unavailable", true, hooks.onTerminal);
    },
    async waitCreateUserOperation(
      id: string,
      hooks: Pick<YandexMdbOperationHooks, "onTerminal"> = {},
    ): Promise<void> {
      const operation = await readOperation(id);
      if (!operation) throw new YandexMdbOperationNotFoundError();
      await pollOperation(operation, "system_unavailable", true, hooks.onTerminal);
    },
    async updateUser(
      name: string,
      patch: YandexMdbUpdateUserPatch,
      updateOptions: YandexMdbUpdateOptions = {},
    ): Promise<void> {
      const maskFields: string[] = [];
      const body: Record<string, unknown> = {};
      if (patch.password !== undefined) {
        if (
          !updateOptions.idempotencyKey ||
          patch.grants !== undefined ||
          patch.permissions !== undefined
        ) {
          throw new ConnectorError(
            "permanent",
            "system_denied",
            "A password write requires a key and cannot change grants or permissions",
          );
        }
        maskFields.push("password", "userPasswordEncryption");
        body.password = patch.password;
        body.userPasswordEncryption = "USER_PASSWORD_ENCRYPTION_SCRAM_SHA_256";
      }
      if (patch.login !== undefined) {
        maskFields.push("login");
        body.login = patch.login;
      }
      if (patch.grants !== undefined) {
        maskFields.push("grants");
        body.grants = [...patch.grants];
      }
      if (patch.permissions !== undefined) {
        maskFields.push("permissions");
        body.permissions = [...patch.permissions];
      }
      if (maskFields.length === 0) return;
      body.updateMask = maskFields.join(",");
      const op = await requestJson(
        `${usersUrl}/${encodeURIComponent(name)}`,
        {
          method: "PATCH",
          body,
          ...(updateOptions.idempotencyKey ? { idempotencyKey: updateOptions.idempotencyKey } : {}),
        },
        yandexOperationSchema,
        { notFoundReason: "account_missing", conflictAsRetryable: patch.password !== undefined },
      );
      if (!op) {
        throw new ConnectorError(
          "permanent",
          "account_missing",
          "Yandex Managed PostgreSQL user was not found",
        );
      }
      if (patch.password !== undefined) {
        requireSafeOperationId(op.id, patch.password);
        await updateOptions.onOperation?.(op);
        const terminal = await waitPasswordOperation(op);
        await updateOptions.onTerminal?.(terminal);
        if (terminal.error) mapOperationError(terminal.error, "account_missing", false);
      } else {
        await pollOperation(op, "account_missing");
      }
    },
    async deleteUser(name: string): Promise<void> {
      const op = await requestJson(
        `${usersUrl}/${encodeURIComponent(name)}`,
        { method: "DELETE" },
        yandexOperationSchema,
        { notFoundAsNull: true },
      );
      if (!op) return;
      await pollOperation(op, "account_missing");
    },
    scrubbedSecrets(): readonly string[] {
      return tokenProvider.scrubbedSecrets();
    },
  };
}
