import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { type ConnectorError, ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { ManualClock } from "@dopusk/testing";
import { createPostgresConnector } from "../src/index";
import {
  DEFAULT_YANDEX_IAM_ENDPOINT,
  DEFAULT_YANDEX_MDB_ENDPOINT,
  DEFAULT_YANDEX_OPERATION_ENDPOINT,
  DEFAULT_YANDEX_ORGANIZATION_ENDPOINT,
} from "../src/schema";
import {
  createYandexFederationClient,
  YandexFederatedUserAlreadyExistsError,
  type YandexFederationClientOptions,
} from "../src/yandex-federation";
import {
  createYandexIamTokenProvider,
  createYandexMdbClient,
  type YandexFetch,
} from "../src/yandex-mdb";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const SA_KEY_JSON = JSON.stringify({
  id: "aje11111111111111111",
  service_account_id: "aje22222222222222222",
  private_key: privateKey,
});
const CLUSTER_ID = "c9q1234567890abcdef0";
const FEDERATION_ID = "dpg1234567890abcdef0";
const FEDERATION_URL = `${DEFAULT_YANDEX_ORGANIZATION_ENDPOINT}/organization-manager/v1/saml/federations/${FEDERATION_ID}`;
const OPERATIONS_URL = `${DEFAULT_YANDEX_OPERATION_ENDPOINT}/operations/`;
const OPERATION_RESULT_TYPE = "type.googleapis.com/yandex.cloud.organizationmanager.v1.saml";
const PASSPORT_SUBJECT_ID = "ajepassport00000000";

const subjectId = (n: number) => `aje${String(n).padStart(17, "0")}`;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

interface StubUser {
  id: string;
  nameId: string;
  active: boolean;
}

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
  readonly authorization: string | null;
}

type AddOutcome = "created" | "http_conflict" | "operation_conflict" | "no_result";
type ActedOutcome = "reported" | "no_result";

function createFederationStub(options: {
  readonly clock: ManualClock;
  readonly users?: readonly StubUser[];
  readonly pageSize?: number;
}) {
  const users: StubUser[] = [...(options.users ?? [])];
  const pageSize = options.pageSize ?? 1000;
  const requests: RecordedRequest[] = [];
  const operations = new Map<string, unknown>();
  const pending = new Map<string, number>();
  let tokenSeq = 0;
  let opSeq = 0;
  let rejectToken = "";
  let failure: (() => Response) | undefined;
  let onRequest: ((url: string) => Response | undefined) | undefined;
  let addOutcome: AddOutcome = "created";
  let suspendOutcome: ActedOutcome = "reported";
  let reactivateOutcome: ActedOutcome = "reported";
  let operationError: { code: number; message: string } | undefined;
  let pollsBeforeDone: number | "never" = 0;
  let repeatPageToken = false;

  const account = (user: StubUser) => ({
    id: user.id,
    samlUserAccount: { federationId: FEDERATION_ID, nameId: user.nameId },
  });

  const startOperation = (action: string, body: unknown): Response => {
    const id = `op-${++opSeq}`;
    if (operationError) return jsonResponse({ id, done: true, error: operationError });

    let response: unknown;
    if (action === "addUserAccounts") {
      const { nameIds } = body as { nameIds: string[] };
      const created: StubUser[] = [];
      for (const nameId of nameIds) {
        if (users.some((user) => user.nameId === nameId)) continue;
        const user = { id: subjectId(users.length + 1), nameId, active: true };
        users.push(user);
        created.push(user);
      }
      if (addOutcome === "http_conflict") {
        return jsonResponse({ message: `user ${nameIds[0]} already exists` }, 409);
      }
      if (addOutcome === "operation_conflict") {
        return jsonResponse({ id, done: true, error: { code: 6, message: "already exists" } });
      }
      response =
        addOutcome === "no_result"
          ? undefined
          : {
              "@type": `${OPERATION_RESULT_TYPE}.AddFederatedUserAccountsResponse`,
              userAccounts: created.map(account),
            };
    } else {
      const { subjectIds } = body as { subjectIds: string[] };
      const acted: string[] = [];
      for (const id of subjectIds) {
        const user = users.find((candidate) => candidate.id === id);
        if (!user) continue;
        if (action === "suspendUserAccounts") {
          if (!user.active) continue;
          user.active = false;
        } else {
          if (user.active) continue;
          user.active = true;
        }
        acted.push(id);
      }
      const outcome = action === "suspendUserAccounts" ? suspendOutcome : reactivateOutcome;
      const type = action === "suspendUserAccounts" ? "Suspend" : "Reactivate";
      response =
        outcome === "no_result"
          ? undefined
          : {
              "@type": `${OPERATION_RESULT_TYPE}.${type}FederatedUserAccountsResponse`,
              subjectIds: acted,
            };
    }

    const final = { id, done: true, ...(response !== undefined ? { response } : {}) };
    operations.set(id, final);
    if (pollsBeforeDone === 0) return jsonResponse(final);
    pending.set(id, pollsBeforeDone === "never" ? Number.MAX_SAFE_INTEGER : pollsBeforeDone);
    return jsonResponse({ id, done: false });
  };

  const fetchImpl: YandexFetch = async (url, init) => {
    const method = init?.method ?? "GET";
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    const authorization = new Headers(init?.headers).get("authorization");
    requests.push({ method, url, body, authorization });

    if (url === `${DEFAULT_YANDEX_IAM_ENDPOINT}/iam/v1/tokens`) {
      tokenSeq += 1;
      return jsonResponse({
        iamToken: `t1.tok-${tokenSeq}`,
        expiresAt: new Date(options.clock.now().getTime() + 3_600_000).toISOString(),
      });
    }
    if (rejectToken && authorization === `Bearer ${rejectToken}`) {
      return jsonResponse({ message: "expired" }, 401);
    }
    if (failure) return failure();
    const override = onRequest?.(url);
    if (override) return override;

    const federation = /\/organization-manager\/v1\/saml\/federations\/([^:/?]+):([A-Za-z]+)$/.exec(
      new URL(url).pathname,
    );
    if (federation?.[1] === FEDERATION_ID) {
      const action = federation[2] ?? "";
      if (action === "listUserAccounts" && method === "GET") {
        const offset = Number(new URL(url).searchParams.get("pageToken") ?? 0);
        return jsonResponse({
          userAccounts: [
            ...(offset === 0
              ? [{ id: PASSPORT_SUBJECT_ID, yandexPassportUserAccount: { login: "n" } }]
              : []),
            ...users.slice(offset, offset + pageSize).map(account),
          ],
          ...(offset + pageSize < users.length
            ? { nextPageToken: repeatPageToken ? "0" : String(offset + pageSize) }
            : {}),
        });
      }
      return startOperation(action, body);
    }

    if (url.startsWith(OPERATIONS_URL) && method === "GET") {
      const id = url.slice(OPERATIONS_URL.length);
      const remaining = pending.get(id);
      if (remaining === undefined) return jsonResponse(operations.get(id));
      if (remaining > 1) {
        pending.set(id, remaining - 1);
        return jsonResponse({ id, done: false });
      }
      pending.delete(id);
      return jsonResponse(operations.get(id));
    }

    return jsonResponse({ message: `unhandled ${method} ${url}` }, 404);
  };

  const organizationRequests = (action?: string) =>
    requests.filter(({ url }) =>
      action ? url === `${FEDERATION_URL}:${action}` : url.startsWith(FEDERATION_URL),
    );

  return {
    users,
    requests,
    organizationRequests,
    fetch: fetchImpl,
    get tokenSeq() {
      return tokenSeq;
    },
    setRejectToken(token: string) {
      rejectToken = token;
    },
    setFailure(value: (() => Response) | undefined) {
      failure = value;
    },
    setOnRequest(value: typeof onRequest) {
      onRequest = value;
    },
    setAddOutcome(value: AddOutcome) {
      addOutcome = value;
    },
    setSuspendOutcome(value: ActedOutcome) {
      suspendOutcome = value;
    },
    setReactivateOutcome(value: ActedOutcome) {
      reactivateOutcome = value;
    },
    setOperationError(value: typeof operationError) {
      operationError = value;
    },
    setPollsBeforeDone(value: number | "never") {
      pollsBeforeDone = value;
    },
    setRepeatPageToken(value: boolean) {
      repeatPageToken = value;
    },
    setActive(subject: string, active: boolean) {
      const user = users.find((candidate) => candidate.id === subject);
      if (user) user.active = active;
    },
  };
}

type FederationStub = ReturnType<typeof createFederationStub>;
type Failure = Partial<ConnectorError>;

const retryable: Failure = { kind: "retryable", reason: "system_unavailable" };
const denied: Failure = { kind: "permanent", reason: "system_denied" };
const unavailable: Failure = { kind: "permanent", reason: "system_unavailable" };
const conflict: Failure = { kind: "permanent", reason: "yandex_mdb_iam_subject_conflict" };
const START = new Date("2026-12-08T10:00:00.000Z");
const NAME_ID = "b3a1c2d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

function createClient(
  stub: FederationStub,
  clock: ManualClock,
  overrides: Partial<YandexFederationClientOptions> = {},
) {
  return createYandexFederationClient({
    federationId: FEDERATION_ID,
    tokenProvider: createYandexIamTokenProvider({
      saKeyJson: SA_KEY_JSON,
      clock,
      fetch: stub.fetch,
    }),
    clock,
    fetch: stub.fetch,
    pollIntervalMs: 10,
    sleep: async (ms) => {
      clock.advanceBy(ms);
    },
    ...overrides,
  });
}

// `null` gives a plain PostgreSQL system without any Yandex provider.
function createConnector(
  stub: FederationStub,
  clock: ManualClock,
  auth: Record<string, unknown> | null = {},
) {
  return createPostgresConnector(
    {
      connection: {
        roles: ["app_ro"],
        ...(auth === null
          ? {}
          : {
              auth: {
                provider: "yandex_mdb",
                clusterId: CLUSTER_ID,
                federationId: FEDERATION_ID,
                ...auth,
              },
            }),
      },
      secrets: {
        urlEnv: "postgresql://dopusk_conn:unused@127.0.0.1:1/app",
        yandexSaKeyJsonEnv: SA_KEY_JSON,
      },
    },
    {
      clock,
      fetch: stub.fetch,
      yandexMdbLockUrl: "postgresql://127.0.0.1:1/dopusk",
      yandexMdb: { pollIntervalMs: 1, sleep: async () => {} },
    },
  );
}

async function rejection(promise: Promise<unknown>): Promise<ConnectorError> {
  try {
    await promise;
  } catch (error) {
    return error as ConnectorError;
  }
  throw new Error("Expected the call to fail");
}

describe("createYandexFederationClient", () => {
  test("reads every page with pageSize 1000 and matches the NameID or the subject ID exactly", async () => {
    const clock = new ManualClock(START);
    const named = (n: number, nameId = `name-${n}`): StubUser => ({
      id: subjectId(n),
      nameId,
      active: true,
    });
    const stub = createFederationStub({
      clock,
      pageSize: 10,
      users: [
        ...Array.from({ length: 25 }, (_, i) => named(i + 1)),
        named(26, "Name-7"),
        named(27, "name-70"),
        named(28, "xname-7"),
        named(29, "name-7x"),
      ],
    });
    const client = createClient(stub, clock);

    // The user sits on the first of three pages; the other pages are still read before answering.
    expect(await client.findUserAccountByNameId("name-7")).toEqual({
      subjectId: subjectId(7),
      nameId: "name-7",
    });
    expect(
      stub.organizationRequests().map(({ url }) => new URL(url).searchParams.get("pageToken")),
    ).toEqual([null, "10", "20"]);
    for (const { method, url, authorization } of stub.organizationRequests()) {
      expect(method).toBe("GET");
      expect(url.startsWith(`${FEDERATION_URL}:listUserAccounts?`)).toBe(true);
      expect(new URL(url).searchParams.get("pageSize")).toBe("1000");
      expect(authorization).toBe("Bearer t1.tok-1");
    }

    // A difference in case or in one character on either side is another user, never a match.
    expect(await client.findUserAccountByNameId("Name-7")).toEqual({
      subjectId: subjectId(26),
      nameId: "Name-7",
    });
    expect(await client.findUserAccountByNameId("xname-7")).toEqual({
      subjectId: subjectId(28),
      nameId: "xname-7",
    });
    for (const absent of ["NAME-7", "name-", " name-7", "name-7 ", "name-07", ""]) {
      expect(await client.findUserAccountByNameId(absent), JSON.stringify(absent)).toBeNull();
    }

    expect(await client.findUserAccountBySubjectId(subjectId(7))).toEqual({
      subjectId: subjectId(7),
      nameId: "name-7",
    });
    expect(await client.findUserAccountBySubjectId(subjectId(7).toUpperCase())).toBeNull();
    // An account of another kind in the same listing is not a federated user.
    expect(await client.findUserAccountBySubjectId(PASSPORT_SUBJECT_ID)).toBeNull();
    expect(stub.tokenSeq).toBe(1);
  });

  test("refuses a NameID held by two users instead of picking one", async () => {
    const clock = new ManualClock(START);
    const users: StubUser[] = Array.from({ length: 12 }, (_, i) => ({
      id: subjectId(i + 1),
      nameId: `name-${i + 1}`,
      active: true,
    }));
    const other = users[11];
    if (!other) throw new Error("Expected twelve stub users");
    other.nameId = "name-1";
    const stub = createFederationStub({ clock, pageSize: 10, users });
    const client = createClient(stub, clock);

    // The duplicate sits on the second page.
    await expect(client.findUserAccountByNameId("name-1")).rejects.toMatchObject(denied);
    expect(stub.organizationRequests()).toHaveLength(2);
    expect(await client.findUserAccountByNameId("name-2")).toEqual({
      subjectId: subjectId(2),
      nameId: "name-2",
    });
  });

  test("fails retryable on a repeated page token instead of looping", async () => {
    const clock = new ManualClock(START);
    const stub = createFederationStub({
      clock,
      pageSize: 10,
      users: Array.from({ length: 12 }, (_, i) => ({
        id: subjectId(i + 1),
        nameId: `name-${i + 1}`,
        active: true,
      })),
    });
    const client = createClient(stub, clock);
    stub.setRepeatPageToken(true);

    await expect(client.findUserAccountByNameId("name-2")).rejects.toMatchObject(retryable);
    expect(stub.organizationRequests()).toHaveLength(2);
  });

  test("adds, suspends and reactivates through operations and reports only what the provider acted on", async () => {
    const clock = new ManualClock(START);
    const stub = createFederationStub({
      clock,
      users: [{ id: subjectId(1), nameId: "name-1", active: true }],
    });
    const client = createClient(stub, clock);

    expect(await client.addUserAccounts(["name-1", "name-2"])).toEqual([
      { subjectId: subjectId(2), nameId: "name-2" },
    ]);
    expect(stub.organizationRequests("addUserAccounts")).toEqual([
      {
        method: "POST",
        url: `${FEDERATION_URL}:addUserAccounts`,
        body: { nameIds: ["name-1", "name-2"] },
        authorization: "Bearer t1.tok-1",
      },
    ]);
    expect(stub.users.map(({ nameId, active }) => ({ nameId, active }))).toEqual([
      { nameId: "name-1", active: true },
      { nameId: "name-2", active: true },
    ]);

    stub.setPollsBeforeDone(2);
    expect(await client.suspendUserAccounts([subjectId(1)])).toEqual([subjectId(1)]);
    expect(
      stub.requests
        .filter(({ url }) => url.startsWith(OPERATIONS_URL))
        .map(({ method, url }) => `${method} ${url.slice(OPERATIONS_URL.length)}`),
    ).toEqual(["GET op-2", "GET op-2"]);
    stub.setPollsBeforeDone(0);
    expect(await client.suspendUserAccounts([subjectId(1)])).toEqual([]);
    expect(stub.users[0]?.active).toBe(false);
    expect(await client.reactivateUserAccounts([subjectId(1)])).toEqual([subjectId(1)]);
    expect(await client.reactivateUserAccounts([subjectId(1)])).toEqual([]);
    expect(stub.users[0]?.active).toBe(true);
    expect(stub.organizationRequests("suspendUserAccounts").at(-1)?.body).toEqual({
      subjectIds: [subjectId(1)],
    });
    expect(stub.organizationRequests("reactivateUserAccounts").at(-1)?.body).toEqual({
      subjectIds: [subjectId(1)],
    });

    // The provider skips a subject that is not a user of the federation.
    expect(await client.reactivateUserAccounts([subjectId(99)])).toEqual([]);

    // Without a readable result nothing can be told about the subjects.
    stub.setSuspendOutcome("no_result");
    stub.setReactivateOutcome("no_result");
    expect(await client.suspendUserAccounts([subjectId(1)])).toBeUndefined();
    expect(await client.reactivateUserAccounts([subjectId(1)])).toBeUndefined();
  });

  test("maps failures like the cluster client and keeps provider text and tokens out of messages", async () => {
    const clock = new ManualClock(START);
    const stub = createFederationStub({
      clock,
      users: [{ id: subjectId(1), nameId: "name-1", active: true }],
    });
    const client = createClient(stub, clock);
    const providerText = "private detail of the provider";

    const cases: Array<{ name: string; respond: () => Response; expected: Failure }> = [
      {
        name: "network error",
        respond: () => {
          throw new Error("socket hang up");
        },
        expected: retryable,
      },
      {
        name: "HTTP 400",
        respond: () => jsonResponse({ message: providerText }, 400),
        expected: denied,
      },
      {
        name: "HTTP 403",
        respond: () => jsonResponse({ message: providerText }, 403),
        expected: denied,
      },
      {
        name: "HTTP 404",
        respond: () => jsonResponse({ message: providerText }, 404),
        expected: unavailable,
      },
      {
        name: "HTTP 429",
        respond: () => jsonResponse({}, 429, { "retry-after": "20" }),
        expected: { ...retryable, retryAfterMs: 20_000 },
      },
      {
        name: "HTTP 500",
        respond: () => jsonResponse({ message: providerText }, 500),
        expected: retryable,
      },
      {
        name: "HTTP 503",
        respond: () => jsonResponse({ message: providerText }, 503),
        expected: retryable,
      },
      {
        name: "unreadable body",
        respond: () => jsonResponse({ userAccounts: "not-a-list" }),
        expected: retryable,
      },
    ];
    for (const { name, respond, expected } of cases) {
      stub.setFailure(respond);
      const error = await rejection(client.findUserAccountByNameId("name-1"));
      expect(error, name).toMatchObject(expected);
      expect(error.message, name).not.toContain("private detail");
      expect(error.message, name).not.toContain("t1.tok-");
    }

    // A rejected token is replaced once and the request is repeated with the new one.
    stub.setFailure(undefined);
    stub.setRejectToken("t1.tok-1");
    expect(await client.findUserAccountByNameId("name-1")).toEqual({
      subjectId: subjectId(1),
      nameId: "name-1",
    });
    expect(stub.tokenSeq).toBe(2);
    expect(stub.organizationRequests().at(-1)?.authorization).toBe("Bearer t1.tok-2");

    stub.setFailure(() => jsonResponse({ message: providerText }, 401));
    const rejected = await rejection(client.reactivateUserAccounts([subjectId(1)]));
    expect(rejected).toBeInstanceOf(ConnectorSecretRejectedError);
    expect(rejected.message).not.toContain("private detail");
    expect(rejected.message).not.toContain("t1.tok-");
    expect(stub.tokenSeq).toBe(3);
    stub.setFailure(undefined);

    for (const [code, expected] of [
      [7, denied],
      [3, denied],
      [5, unavailable],
      [14, retryable],
    ] as const) {
      stub.setOperationError({ code, message: providerText });
      const error = await rejection(client.reactivateUserAccounts([subjectId(1)]));
      expect(error, `operation error ${code}`).toMatchObject(expected);
      expect(error.message).not.toContain("private detail");
    }
    stub.setOperationError({ code: 16, message: providerText });
    await expect(client.reactivateUserAccounts([subjectId(1)])).rejects.toBeInstanceOf(
      ConnectorSecretRejectedError,
    );

    // "Already exists" is a lost race only for an add; for any other action it is a refusal.
    stub.setOperationError({ code: 6, message: "exists" });
    await expect(client.addUserAccounts(["name-9"])).rejects.toBeInstanceOf(
      YandexFederatedUserAlreadyExistsError,
    );
    await expect(client.reactivateUserAccounts([subjectId(1)])).rejects.toMatchObject(denied);

    stub.setOperationError(undefined);
    stub.setAddOutcome("http_conflict");
    await expect(client.addUserAccounts(["name-9"])).rejects.toBeInstanceOf(
      YandexFederatedUserAlreadyExistsError,
    );
    stub.setAddOutcome("operation_conflict");
    await expect(client.addUserAccounts(["name-9"])).rejects.toBeInstanceOf(
      YandexFederatedUserAlreadyExistsError,
    );
    // Outside an add, HTTP 409 has no "already exists" meaning.
    stub.setFailure(() => jsonResponse({ message: "conflict" }, 409));
    await expect(client.suspendUserAccounts([subjectId(1)])).rejects.toMatchObject(denied);
    stub.setFailure(undefined);

    stub.setPollsBeforeDone("never");
    const impatient = createClient(stub, clock, { maxPollAttempts: 2 });
    await expect(impatient.suspendUserAccounts([subjectId(1)])).rejects.toMatchObject(retryable);
  });

  test("uses the default organization endpoint, honours another one and refuses an unsafe one", async () => {
    const clock = new ManualClock(START);
    const stub = createFederationStub({ clock });
    const tokenProvider = createYandexIamTokenProvider({
      saKeyJson: SA_KEY_JSON,
      clock,
      fetch: stub.fetch,
    });
    const base = { federationId: FEDERATION_ID, tokenProvider, clock, fetch: stub.fetch };

    expect(() =>
      createYandexFederationClient({ ...base, organizationEndpoint: "http://localhost" }),
    ).toThrow("Invalid Yandex Organization endpoint URL");
    await createYandexFederationClient(base).findUserAccountByNameId("name-1");
    await createYandexFederationClient({
      ...base,
      organizationEndpoint: "https://organization-manager.api.yandexcloud.kz/",
    }).findUserAccountByNameId("name-1");
    expect(stub.requests.map(({ url }) => url)).toEqual([
      `${DEFAULT_YANDEX_IAM_ENDPOINT}/iam/v1/tokens`,
      `${FEDERATION_URL}:listUserAccounts?pageSize=1000`,
      "https://organization-manager.api.yandexcloud.kz/organization-manager/v1/saml/federations/dpg1234567890abcdef0:listUserAccounts?pageSize=1000",
    ]);
  });

  test("shares one IAM token cache with the cluster client", async () => {
    const clock = new ManualClock(START);
    const stub = createFederationStub({ clock });
    stub.setOnRequest((url) =>
      url === `${DEFAULT_YANDEX_MDB_ENDPOINT}/managed-postgresql/v1/clusters/${CLUSTER_ID}`
        ? jsonResponse({ id: CLUSTER_ID })
        : undefined,
    );
    const tokenProvider = createYandexIamTokenProvider({
      saKeyJson: SA_KEY_JSON,
      clock,
      fetch: stub.fetch,
    });
    // The key is at hand too: the client must still take the shared provider instead of its own.
    const mdb = createYandexMdbClient({
      clusterId: CLUSTER_ID,
      connLimit: 10,
      saKeyJson: SA_KEY_JSON,
      tokenProvider,
      clock,
      fetch: stub.fetch,
    });
    const federation = createYandexFederationClient({
      federationId: FEDERATION_ID,
      tokenProvider,
      clock,
      fetch: stub.fetch,
    });

    await mdb.getCluster();
    await federation.findUserAccountByNameId("name-1");
    expect(stub.tokenSeq).toBe(1);

    // A token rejected on either side is replaced once, for both.
    stub.setRejectToken("t1.tok-1");
    await mdb.getCluster();
    await federation.findUserAccountByNameId("name-1");
    expect(stub.tokenSeq).toBe(2);
    expect(stub.organizationRequests().at(-1)?.authorization).toBe("Bearer t1.tok-2");
    expect(mdb.scrubbedSecrets()).toContain("t1.tok-1");
    expect(mdb.scrubbedSecrets()).toContain("t1.tok-2");
  });
});

describe("PostgreSQL connector federated users", () => {
  test("ensureFederatedUser reports already for a listed NameID and changed for a new one", async () => {
    const clock = new ManualClock(START);
    const stub = createFederationStub({
      clock,
      pageSize: 10,
      users: Array.from({ length: 12 }, (_, i) => ({
        id: subjectId(i + 1),
        nameId: `name-${i + 1}`,
        active: true,
      })),
    });
    const connector = createConnector(stub, clock);

    expect(await connector.ensureFederatedUser("name-12")).toEqual({
      result: "already",
      subjectId: subjectId(12),
    });
    expect(stub.organizationRequests("addUserAccounts")).toHaveLength(0);
    expect(stub.organizationRequests()).toHaveLength(2);

    expect(await connector.ensureFederatedUser(NAME_ID)).toEqual({
      result: "changed",
      subjectId: subjectId(13),
    });
    expect(stub.organizationRequests("addUserAccounts")).toHaveLength(1);
    expect(await connector.ensureFederatedUser(NAME_ID)).toEqual({
      result: "already",
      subjectId: subjectId(13),
    });
    expect(stub.organizationRequests("addUserAccounts")).toHaveLength(1);

    // An operation result that cannot be read falls back to the listing for the ID.
    stub.setAddOutcome("no_result");
    expect(await connector.ensureFederatedUser("second-name-id")).toEqual({
      result: "changed",
      subjectId: subjectId(14),
    });
  });

  test("resolves a concurrent add to the existing user", async () => {
    for (const outcome of ["http_conflict", "operation_conflict"] as const) {
      const clock = new ManualClock(START);
      const stub = createFederationStub({ clock });
      const connector = createConnector(stub, clock);
      stub.setAddOutcome(outcome);

      expect(await connector.ensureFederatedUser(NAME_ID), outcome).toEqual({
        result: "already",
        subjectId: subjectId(1),
      });
      expect(stub.organizationRequests("addUserAccounts"), outcome).toHaveLength(1);
    }

    // The provider says "already exists" but never lists the user: retry later, never name another one.
    const clock = new ManualClock(START);
    const stub = createFederationStub({
      clock,
      users: [
        { id: subjectId(1), nameId: "Name-With-Other-Case", active: true },
        { id: subjectId(2), nameId: `${NAME_ID}x`, active: true },
      ],
    });
    const connector = createConnector(stub, clock);
    stub.setOnRequest((url) =>
      url === `${FEDERATION_URL}:addUserAccounts`
        ? jsonResponse({ message: "already exists" }, 409)
        : undefined,
    );
    const error = await rejection(connector.ensureFederatedUser(NAME_ID));
    expect(error).toMatchObject(retryable);
    expect(error.message).not.toContain("already exists");
  });

  test("suspends and reactivates idempotently", async () => {
    const clock = new ManualClock(START);
    const stub = createFederationStub({
      clock,
      users: [{ id: subjectId(1), nameId: "name-1", active: true }],
    });
    const connector = createConnector(stub, clock);

    expect(await connector.suspendFederatedUser(subjectId(1))).toEqual({ result: "changed" });
    expect(await connector.suspendFederatedUser(subjectId(1))).toEqual({ result: "already" });
    // An unreadable result leaves only "changed" to report.
    stub.setSuspendOutcome("no_result");
    expect(await connector.suspendFederatedUser(subjectId(1))).toEqual({ result: "changed" });

    // The provider names the reactivated subject: no listing is needed.
    expect(await connector.reactivateFederatedUser(subjectId(1))).toEqual({ result: "changed" });
    expect(stub.organizationRequests()).toHaveLength(4);
    // Not named: the user is looked up and found, so it is already active.
    expect(await connector.reactivateFederatedUser(subjectId(1))).toEqual({ result: "already" });
    expect(stub.organizationRequests().map(({ method }) => method)).toEqual([
      "POST",
      "POST",
      "POST",
      "POST",
      "POST",
      "GET",
    ]);
    // Unreadable result of a listed user: a change is assumed.
    stub.setActive(subjectId(1), false);
    stub.setReactivateOutcome("no_result");
    expect(await connector.reactivateFederatedUser(subjectId(1))).toEqual({ result: "changed" });
    expect(stub.users[0]?.active).toBe(true);
  });

  test("reactivation refuses an ID that is not a user of the federation", async () => {
    const clock = new ManualClock(START);
    const stub = createFederationStub({
      clock,
      users: [{ id: subjectId(1), nameId: "name-1", active: true }],
    });
    const connector = createConnector(stub, clock);
    // An old cluster account named by an IAM subject that never joined the federation.
    const legacySubject = "aje99999999999999999";

    // The provider skips the subject silently; success is never reported for it.
    await expect(connector.reactivateFederatedUser(legacySubject)).rejects.toMatchObject(conflict);
    expect(stub.organizationRequests("reactivateUserAccounts")).toHaveLength(1);
    expect(stub.organizationRequests().at(-1)?.method).toBe("GET");

    // Nor when the provider reports nothing readable.
    stub.setReactivateOutcome("no_result");
    const error = await rejection(connector.reactivateFederatedUser(legacySubject));
    expect(error).toMatchObject(conflict);
    expect(error.message).not.toContain(legacySubject);
    expect(stub.users.map(({ id }) => id)).toEqual([subjectId(1)]);
  });

  test("fails permanently without a federationId", async () => {
    const clock = new ManualClock(START);
    const stub = createFederationStub({ clock });
    const connectors = [
      createConnector(stub, clock, { federationId: undefined }),
      createConnector(stub, clock, null),
    ];

    for (const connector of connectors) {
      await expect(connector.ensureFederatedUser(NAME_ID)).rejects.toMatchObject(denied);
      await expect(connector.suspendFederatedUser(subjectId(1))).rejects.toMatchObject(denied);
      await expect(connector.reactivateFederatedUser(subjectId(1))).rejects.toMatchObject(denied);
    }
    expect(stub.requests).toHaveLength(0);
  });
});
