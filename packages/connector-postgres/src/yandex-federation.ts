import type { ClockLike } from "@dopusk/config";
import { ConnectorError, ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { z } from "zod";
import { DEFAULT_YANDEX_OPERATION_ENDPOINT, DEFAULT_YANDEX_ORGANIZATION_ENDPOINT } from "./schema";
import {
  DEFAULT_MAX_POLL_ATTEMPTS,
  DEFAULT_OPERATION_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  defaultSleep,
  MAX_LIST_PAGES,
  normalizeEndpoint,
  parseRetryAfterMs,
  type YandexFetch,
  type YandexIamTokenProvider,
  yandexOperationSchema,
} from "./yandex-mdb";

const yandexUserAccountSchema = z.object({
  id: z.string().min(1),
  samlUserAccount: z.object({ nameId: z.string().min(1) }).optional(),
});

const yandexListUserAccountsResponseSchema = z.object({
  userAccounts: z.array(yandexUserAccountSchema).default([]),
  nextPageToken: z.string().optional(),
});

const yandexUserAccountsOperationSchema = yandexOperationSchema.extend({
  response: z.unknown().optional(),
});

// An operation result arrives as `google.protobuf.Any`; only the declared field is read.
const yandexAddedUsersSchema = z.object({ userAccounts: z.array(yandexUserAccountSchema) });
const yandexActedSubjectsSchema = z.object({ subjectIds: z.array(z.string()) });

type YandexOperation = z.output<typeof yandexOperationSchema>;
type YandexOperationError = NonNullable<YandexOperation["error"]>;
type YandexFederationAction = "addUserAccounts" | "suspendUserAccounts" | "reactivateUserAccounts";

export class YandexFederatedUserAlreadyExistsError extends Error {
  constructor() {
    super("Yandex Cloud federated user already exists");
    this.name = "YandexFederatedUserAlreadyExistsError";
  }
}

export interface YandexFederatedUser {
  readonly subjectId: string;
  readonly nameId: string;
}

export interface YandexFederationClientOptions {
  readonly federationId: string;
  readonly tokenProvider: YandexIamTokenProvider;
  readonly clock: ClockLike;
  readonly organizationEndpoint?: string;
  readonly operationEndpoint?: string;
  readonly fetch?: YandexFetch;
  readonly requestTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
  readonly operationTimeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface YandexFederationClient {
  findUserAccountByNameId(nameId: string): Promise<YandexFederatedUser | null>;
  findUserAccountBySubjectId(subjectId: string): Promise<YandexFederatedUser | null>;
  // Resolves to the users the provider reports as created, undefined when it reports nothing readable.
  addUserAccounts(nameIds: readonly string[]): Promise<readonly YandexFederatedUser[] | undefined>;
  // Resolves to the subjects the provider reports as suspended, undefined when it reports nothing readable.
  suspendUserAccounts(subjectIds: readonly string[]): Promise<readonly string[] | undefined>;
  // Resolves to the subjects the provider reports as reactivated, undefined when it reports nothing readable.
  reactivateUserAccounts(subjectIds: readonly string[]): Promise<readonly string[] | undefined>;
}

function readActedSubjects(response: unknown): readonly string[] | undefined {
  const parsed = yandexActedSubjectsSchema.safeParse(response);
  return parsed.success ? parsed.data.subjectIds : undefined;
}

export function createYandexFederationClient(
  options: YandexFederationClientOptions,
): YandexFederationClient {
  const organizationEndpoint = normalizeEndpoint(
    options.organizationEndpoint,
    DEFAULT_YANDEX_ORGANIZATION_ENDPOINT,
    "Organization",
  );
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
  const { tokenProvider } = options;
  const federationUrl = `${organizationEndpoint}/organization-manager/v1/saml/federations/${encodeURIComponent(options.federationId)}`;
  const userAccountsUrl = `${federationUrl}:listUserAccounts`;

  async function requestJson<T>(
    url: string,
    init: { readonly method: "GET" | "POST"; readonly body?: unknown },
    schema: z.ZodType<T>,
    opts: { readonly conflictAsAlreadyExists?: boolean } = {},
  ): Promise<T> {
    const execute = async (token: string): Promise<Response> => {
      try {
        return await fetchImpl(url, {
          method: init.method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          "Yandex Cloud federation API request failed",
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
          "Yandex Cloud denied the federation API request (HTTP 403)",
        );
      }
      if (response.status === 404) {
        throw new ConnectorError(
          "permanent",
          "system_unavailable",
          "Yandex Cloud federation resource was not found (HTTP 404)",
        );
      }
      if (response.status === 409 && opts.conflictAsAlreadyExists) {
        throw new YandexFederatedUserAlreadyExistsError();
      }
      if (response.status === 429 || response.status >= 500) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          `Yandex Cloud federation API returned HTTP ${response.status}`,
          {
            retryAfterMs: parseRetryAfterMs(
              response.headers.get("retry-after"),
              options.clock.now().getTime(),
            ),
          },
        );
      }
      throw new ConnectorError(
        "permanent",
        "system_denied",
        `Yandex Cloud federation API returned HTTP ${response.status}`,
      );
    }

    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Invalid Yandex Cloud federation API response",
      );
    }
    return parsed.data;
  }

  function mapOperationError(error: YandexOperationError, addUserAccounts: boolean): never {
    const { code } = error;
    if (code === 6 && addUserAccounts) {
      throw new YandexFederatedUserAlreadyExistsError();
    }
    if (code === 16) {
      throw new ConnectorSecretRejectedError(
        "Yandex Cloud federation operation failed authentication (code 16)",
      );
    }
    if (code === 7) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "Yandex Cloud federation operation was denied (code 7)",
      );
    }
    if (code === 5) {
      throw new ConnectorError(
        "permanent",
        "system_unavailable",
        "Yandex Cloud federation resource was not found (code 5)",
      );
    }
    if (code === 4 || code === 8 || code === 10 || code === 13 || code === 14) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        `Yandex Cloud federation operation failed transiently (code ${code})`,
      );
    }
    throw new ConnectorError(
      "permanent",
      "system_denied",
      `Yandex Cloud federation operation failed (code ${code})`,
    );
  }

  // Runs one operation to the end and returns its result.
  async function runOperation(
    action: YandexFederationAction,
    body: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const addUserAccounts = action === "addUserAccounts";
    let op = await requestJson(
      `${federationUrl}:${action}`,
      { method: "POST", body },
      yandexUserAccountsOperationSchema,
      { conflictAsAlreadyExists: addUserAccounts },
    );

    const startedAtMs = options.clock.now().getTime();
    let attempts = 0;
    while (!op.done) {
      const elapsedMs = options.clock.now().getTime() - startedAtMs;
      if (attempts >= maxPollAttempts || elapsedMs >= operationTimeoutMs) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          "Yandex Cloud federation operation timed out",
        );
      }
      await sleep(pollIntervalMs);
      attempts += 1;
      op = await requestJson(
        `${operationEndpoint}/operations/${encodeURIComponent(op.id)}`,
        { method: "GET" },
        yandexUserAccountsOperationSchema,
      );
    }

    if (op.error) mapOperationError(op.error, addUserAccounts);
    return op.response;
  }

  async function findExact(
    field: "NameID" | "subject ID",
    matches: (user: YandexFederatedUser) => boolean,
  ): Promise<YandexFederatedUser | null> {
    let found: YandexFederatedUser | null = null;
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;

    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const url = new URL(userAccountsUrl);
      url.searchParams.set("pageSize", "1000");
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const result = await requestJson(
        url.toString(),
        { method: "GET" },
        yandexListUserAccountsResponseSchema,
      );
      for (const account of result.userAccounts) {
        if (!account.samlUserAccount) continue;
        const user: YandexFederatedUser = {
          subjectId: account.id,
          nameId: account.samlUserAccount.nameId,
        };
        if (!matches(user)) continue;
        // The same account may appear on two pages; two accounts never share one NameID.
        if (found && found.subjectId !== user.subjectId) {
          throw new ConnectorError(
            "permanent",
            "system_denied",
            `Yandex Cloud federation lists two federated users with the same ${field}`,
          );
        }
        found = user;
      }
      const nextToken = result.nextPageToken?.trim();
      if (!nextToken) return found;
      if (seenTokens.has(nextToken)) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          "Yandex Cloud federation returned a repeated pagination token",
        );
      }
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }

    throw new ConnectorError(
      "retryable",
      "system_unavailable",
      "Yandex Cloud federation user pagination exceeded limit",
    );
  }

  return {
    findUserAccountByNameId(nameId: string): Promise<YandexFederatedUser | null> {
      return findExact("NameID", (user) => user.nameId === nameId);
    },
    findUserAccountBySubjectId(subjectId: string): Promise<YandexFederatedUser | null> {
      return findExact("subject ID", (user) => user.subjectId === subjectId);
    },
    async addUserAccounts(
      nameIds: readonly string[],
    ): Promise<readonly YandexFederatedUser[] | undefined> {
      const response = yandexAddedUsersSchema.safeParse(
        await runOperation("addUserAccounts", { nameIds: [...nameIds] }),
      );
      if (!response.success) return undefined;
      return response.data.userAccounts.flatMap((account) =>
        account.samlUserAccount
          ? [{ subjectId: account.id, nameId: account.samlUserAccount.nameId }]
          : [],
      );
    },
    async suspendUserAccounts(
      subjectIds: readonly string[],
    ): Promise<readonly string[] | undefined> {
      return readActedSubjects(
        await runOperation("suspendUserAccounts", { subjectIds: [...subjectIds] }),
      );
    },
    async reactivateUserAccounts(
      subjectIds: readonly string[],
    ): Promise<readonly string[] | undefined> {
      return readActedSubjects(
        await runOperation("reactivateUserAccounts", { subjectIds: [...subjectIds] }),
      );
    },
  };
}
