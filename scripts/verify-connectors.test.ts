import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createGitLabStub, type GitLabStub } from "../packages/connector-gitlab/testing/index";
import type { FetchLike } from "../packages/connector-keycloak/src/index";
import { createKubernetesStub } from "../packages/connector-kubernetes/testing";
import { verifyConnectors } from "./verify-connectors";
import {
  type ProbeResult,
  runKeycloakCheckPerms,
  withTimeout,
} from "./verify-connectors/check-perms";
import {
  type Env,
  GITLAB_TOKEN_ENV,
  KEYCLOAK_CLIENT_SECRET_ENV,
  loadVerifyConfig,
} from "./verify-connectors/config";
import { checkKeycloakPerms } from "./verify-connectors/kc-check-perms";
import { createVerifyGitLabConnector } from "./verify-connectors/suite";

const KC_SECRET = "test-keycloak-verify-secret";
const KC_BASE_URL = "http://127.0.0.1:9";
// An address of Keycloak that no variable of the environment carries.
const FOREIGN_URL = "http://keycloak.example.invalid:8080";
const VALID_YAML = `
keycloak:
  realm: test-realm
  clientId: dopusk-service
  testRealm: true
  group: dopusk-verify
  role: app-viewer
  checkPerms:
    protectedUsers: [dopusk-verify-admin, dopusk-verify-break-glass]
    unprotectedUser: dopusk-verify-person
    privilegedGroup: dopusk-verify-privileged
    forbiddenRealmRoles: [realm-admin-custom]
    forbiddenCompositeRoles: [composite-forbidden]
    benignCompositeRoles: [composite-benign]
gitlab:
  testGroup: sandbox/dopusk-verify
  usernamePrefix: dopusk-verify-
  oidcProvider: openid_connect
emailDomain: example.com
`;
const KUBERNETES_YAML = `
kubernetes:
  testNamespace: team-a
  prefix: dopusk-verify-
`;

describe("verify:connectors Kubernetes target", () => {
  const kubernetes = createKubernetesStub({ clusterAccess: true });
  const verifyEnv = {
    DOPUSK_VERIFY_KUBERNETES_SERVER: kubernetes.connection.server,
    DOPUSK_VERIFY_KUBERNETES_TOKEN: kubernetes.secrets.tokenEnv,
  };

  it("refuses a missing test namespace or a non-test prefix before making calls", async () => {
    const recorded = recorder();
    for (const [yaml, marker] of [
      [KUBERNETES_YAML.replace("testNamespace: team-a", ""), "testNamespace"],
      [KUBERNETES_YAML.replace("dopusk-verify-", '"oidc:"'), "prefix"],
    ] as const) {
      const outcome = await verifyConnectors(["kubernetes"], verifyEnv, {
        yaml,
        fetch: recorded.fetch,
      });
      expect(outcome.exitCode).toBe(2);
      expect(outcome.lines.join("\n")).toContain(marker);
    }
    expect(recorded.calls).toEqual([]);
  });

  it("checks both fences and changes only one view binding in the test namespace", async () => {
    const target = createKubernetesStub({ clusterAccess: true, bindings: [] });
    const outcome = await verifyConnectors(["kubernetes"], verifyEnv, {
      yaml: KUBERNETES_YAML,
      fetch: (input, init) => target.handle(new Request(input, init)),
    });
    expect(outcome.exitCode).toBe(0);
    expect(target.requests.filter((request) => request.includes("dryRun=All"))).toEqual([
      expect.stringMatching(/^POST .*\/clusterrolebindings\?dryRun=All$/),
      expect.stringMatching(/^POST .*\/clusterrolebindings\?dryRun=All$/),
      expect.stringMatching(/^POST .*\/namespaces\/team-a\/rolebindings\?dryRun=All$/),
      expect.stringMatching(/^POST .*\/namespaces\/team-a\/rolebindings\?dryRun=All$/),
    ]);
    expect(
      target.requests.filter(
        (request) => /^(POST|DELETE) .*rolebindings/.test(request) && !request.includes("dryRun"),
      ),
    ).toEqual([
      expect.stringMatching(/^POST .*\/namespaces\/team-a\/rolebindings$/),
      expect.stringMatching(/^DELETE .*\/namespaces\/team-a\/rolebindings\/dopusk-view-/),
    ]);
  });

  it("does not grant access when either fence admits the foreign binding", async () => {
    for (const missingFence of ["cluster", "namespace"] as const) {
      const target = createKubernetesStub({ clusterAccess: true, missingFence });
      const outcome = await verifyConnectors(["kubernetes"], verifyEnv, {
        yaml: KUBERNETES_YAML,
        fetch: (input, init) => target.handle(new Request(input, init)),
      });
      expect(outcome.exitCode).toBe(1);
      expect(outcome.lines.join("\n")).toContain("permissions_excessive");
      expect(
        target.requests.filter(
          (request) => /^(POST|DELETE) .*rolebindings/.test(request) && !request.includes("dryRun"),
        ),
      ).toEqual([]);
    }
  });

  it("prints the Kubernetes plan without calling its API", async () => {
    const recorded = recorder();
    const outcome = await verifyConnectors(["kubernetes", "--dry-run"], verifyEnv, {
      yaml: KUBERNETES_YAML,
      fetch: recorded.fetch,
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.lines.join("\n")).toMatch(/dopusk-verify-verify-.*[\s\S]*PLAN/);
    expect(recorded.calls).toEqual([]);
  });
});

let stub: GitLabStub;

function env(overrides: Env = {}): Record<string, string | undefined> {
  return {
    DOPUSK_VERIFY_KEYCLOAK_BASE_URL: KC_BASE_URL,
    [KEYCLOAK_CLIENT_SECRET_ENV]: KC_SECRET,
    DOPUSK_VERIFY_GITLAB_BASE_URL: stub.url,
    [GITLAB_TOKEN_ENV]: stub.state.token,
    ...overrides,
  };
}

// A stand-in for Keycloak: its `fetch` and the record of the requests it received.
interface KeycloakDouble {
  readonly fetch: FetchLike;
  readonly calls: string[];
}

// Stands in for an unreachable Keycloak: every request is recorded and answered with HTTP 500.
function recorder(): KeycloakDouble {
  const calls: string[] = [];
  const fetch: FetchLike = async (input, init) => {
    calls.push(`${init?.method ?? "GET"} ${input instanceof Request ? input.url : String(input)}`);
    return new Response("{}", { status: 500 });
  };
  return { fetch, calls };
}

interface KcGroup {
  readonly id: string;
  readonly path: string;
  readonly realmRoles?: readonly string[];
  readonly clientRoles?: Readonly<Record<string, readonly string[]>>;
}

const KC_REALM = "test-realm";
const KC_PREFIX = `/admin/realms/${KC_REALM}`;
const KC_ROLE = { id: "role-app-viewer", name: "app-viewer" };
const KC_GROUP = { id: "group-verify", path: "/dopusk-verify" };

function isRoleUsersPath(path: string): boolean {
  return (
    /^\/roles\/[^/]+\/users$/.test(path) || /^\/clients\/[^/]+\/roles\/[^/]+\/users$/.test(path)
  );
}

function pageOf<T>(items: readonly T[], params: URLSearchParams): T[] {
  const first = Number(params.get("first") ?? "0");
  const max = Number(params.get("max") ?? String(items.length));
  return first >= items.length ? [] : items.slice(first, first + max);
}

// Stands in for the admin API of the test realm, which holds the given groups, the given
// members in the test group and nothing else: every request is recorded and every change
// succeeds.
function realm(groups: readonly KcGroup[], members: readonly string[] = []): KeycloakDouble {
  const calls: string[] = [];
  const state = groups.map((group) => ({ ...group, realmRoles: [...(group.realmRoles ?? [])] }));
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}${url.search}`);
    if (url.pathname.endsWith("/protocol/openid-connect/token")) {
      return json({ access_token: "kc-verify-access-token", expires_in: 300 });
    }
    if (url.pathname === "/admin/serverinfo") return json({ systemInfo: { version: "26.8.2" } });
    if (!url.pathname.startsWith(KC_PREFIX)) return json({}, 404);
    const path = url.pathname.slice(KC_PREFIX.length);

    if (method === "GET" && path === "") return json({ adminPermissionsEnabled: true });
    if (method === "GET" && path === "/groups") {
      return json(
        pageOf(
          state.map((group) => ({ ...group, name: group.path.slice(1), subGroupCount: 0 })),
          url.searchParams,
        ),
      );
    }
    if (method === "GET" && path === "/roles") {
      return json(pageOf([KC_ROLE], url.searchParams));
    }
    if (method === "GET" && path === "/clients") {
      return json(
        url.searchParams.get("clientId") === "dopusk-service"
          ? [{ id: "client-svc", clientId: "dopusk-service" }]
          : [],
      );
    }
    if (method === "GET" && path === "/clients/client-svc/service-account-user") {
      return json({
        id: "service-user",
        username: "service-account-dopusk-service",
        enabled: true,
      });
    }
    if (method === "GET" && path === "/users") return json([]);
    if (method === "GET" && path === "/users/service-user") {
      return json({ id: "service-user", access: { view: true, manage: true, mapRoles: true } });
    }
    if (method === "GET" && path === `/roles/${KC_ROLE.name}`) return json(KC_ROLE);
    if (method === "GET" && isRoleUsersPath(path)) return json([]);
    if (path.startsWith("/group-by-path/")) {
      const name = decodeURIComponent(path.slice("/group-by-path/".length));
      const group = state.find((item) => item.path === `/${name}`);
      return group ? json({ ...group, name: group.path.slice(1) }) : json({}, 404);
    }
    if (method === "POST" && path === "/groups") {
      const created = { ...KC_GROUP, realmRoles: [] as string[] };
      state.push(created);
      return new Response(null, {
        status: 201,
        headers: { location: `${KC_PREFIX}/groups/${created.id}` },
      });
    }
    const membersMatch = /^\/groups\/([^/]+)\/members$/.exec(path);
    if (method === "GET" && membersMatch) {
      const listed = membersMatch[1] === KC_GROUP.id ? members : [];
      return json(pageOf(listed, url.searchParams).map((id) => ({ id, username: id })));
    }
    const mappingsMatch = /^\/groups\/([^/]+)\/role-mappings(.*)$/.exec(path);
    const group = state.find((item) => item.id === mappingsMatch?.[1]);
    if (group && mappingsMatch) {
      if (method === "GET" && mappingsMatch[2] === "") {
        const realmMappings = group.realmRoles.map((name) => ({ id: `role-${name}`, name }));
        return json({ realmMappings, clientMappings: {} });
      }
      const names = (JSON.parse(String(init?.body)) as readonly { name: string }[]).map(
        (role) => role.name,
      );
      if (method === "POST" && mappingsMatch[2] === "/realm") {
        group.realmRoles = [...group.realmRoles, ...names];
      }
      if (method === "DELETE" && mappingsMatch[2] === "/realm") {
        group.realmRoles = group.realmRoles.filter((name) => !names.includes(name));
      }
      return new Response(null, { status: 204 });
    }
    return json({}, 500);
  };
  return { fetch, calls };
}

interface RunResult {
  exitCode: number;
  output: string;
  kcCalls: readonly string[];
  glMethods: readonly string[];
  checkPermsCalls: number;
}

interface RunOptions {
  argv?: readonly string[];
  env?: Env;
  // Keycloak: the unreachable recorder unless a realm is given.
  keycloak?: KeycloakDouble;
  probes?: readonly ProbeResult[];
}

async function run(yaml: string, options: RunOptions = {}): Promise<RunResult> {
  const kc = options.keycloak ?? recorder();
  stub.clearRequests();
  let checkPermsCalls = 0;
  const outcome = await verifyConnectors(options.argv ?? [], env(options.env), {
    yaml,
    fetch: kc.fetch,
    runCheckPerms: async () => {
      checkPermsCalls += 1;
      return options.probes ?? [];
    },
  });
  return {
    exitCode: outcome.exitCode,
    output: outcome.lines.join("\n"),
    kcCalls: kc.calls,
    glMethods: stub.requests.map((request) => request.method),
    checkPermsCalls,
  };
}

// Keycloak requests other than reads and the token request: the ones that may change something.
function changingCalls(result: RunResult): readonly string[] {
  return result.kcCalls.filter(
    (call) => /^(?:POST|PUT|DELETE|PATCH) /.test(call) && !call.includes("/token"),
  );
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function row(system: string, check: string, status: string, detail: string | RegExp): RegExp {
  const detailSource = detail instanceof RegExp ? detail.source : escapeRegExp(detail);
  return new RegExp(
    `^${escapeRegExp(system)}\\s+${escapeRegExp(check)}\\s+${status}\\s+${detailSource}$`,
    "m",
  );
}

async function expectRefusal(yaml: string, reason: string): Promise<void> {
  const result = await run(yaml);
  expect(result.exitCode).toBe(2);
  expect(result.output).toContain(`Refused: ${reason}`);
  expect(result.output).toContain("No calls were made");
  expect(result.kcCalls).toEqual([]);
  expect(result.glMethods).toEqual([]);
  expect(result.checkPermsCalls).toBe(0);
}

beforeAll(() => {
  stub = createGitLabStub();
});

afterAll(() => {
  stub.stop();
});

describe("verify:connectors scope guards", () => {
  it("makes no call when the realm is not marked as a test one", async () => {
    await expectRefusal(
      VALID_YAML.replace("testRealm: true", "testRealm: false"),
      "the realm is not marked as a test one",
    );
    await expectRefusal(
      VALID_YAML.replace("  testRealm: true\n", ""),
      "the realm is not marked as a test one",
    );
  });

  it("refuses non-fixture accounts and a shared test group before any calls", async () => {
    await expectRefusal(
      VALID_YAML.replace("dopusk-verify-admin", "actual-admin"),
      "verification accounts must use the dopusk-verify- prefix",
    );
    await expectRefusal(
      VALID_YAML.replace(
        "privilegedGroup: dopusk-verify-privileged",
        "privilegedGroup: dopusk-verify",
      ),
      "invalid verification configuration: keycloak.checkPerms.privilegedGroup must name a distinct top-level group",
    );
    await expectRefusal(
      VALID_YAML.replace("dopusk-verify-person", "actual-person"),
      "verification accounts must use the dopusk-verify- prefix",
    );
    await expectRefusal(
      VALID_YAML.replace("    unprotectedUser: dopusk-verify-person\n", ""),
      "invalid verification configuration: keycloak.checkPerms.unprotectedUser must be a non-empty string",
    );
    await expectRefusal(
      VALID_YAML.replace("dopusk-verify-person", "dopusk-verify-admin"),
      "invalid verification configuration: keycloak.checkPerms.unprotectedUser must not be a protected account",
    );
  });

  it("makes no call when no test group is set for GitLab", async () => {
    await expectRefusal(
      VALID_YAML.replace("  testGroup: sandbox/dopusk-verify\n", ""),
      "no test group is set for GitLab",
    );
  });

  it("makes no call when no login prefix is set for GitLab", async () => {
    await expectRefusal(
      VALID_YAML.replace("  usernamePrefix: dopusk-verify-\n", ""),
      "no login prefix is set for GitLab",
    );
  });

  it("makes no call in dry-run", async () => {
    const result = await run(VALID_YAML, { argv: ["--dry-run"] });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("dry-run");
    expect(result.output).toContain("PLAN");
    expect(result.kcCalls).toEqual([]);
    expect(result.glMethods).toEqual([]);
    expect(result.checkPermsCalls).toBe(0);
  });

  // The stub has `platform/core` and the user `bob`: a step that ever receives them must be
  // stopped by the connector itself, before any request.
  it("refuses a GitLab target outside the test group and a login outside the prefix", async () => {
    const gl = createVerifyGitLabConnector(loadVerifyConfig(env(), { yaml: VALID_YAML }).gitlab);
    const otherGroup = { object: "group:platform/core", level: "guest" } as const;
    const account = { externalId: "102", login: "bob" };
    stub.clearRequests();
    await expect(gl.grant(account, otherGroup)).rejects.toMatchObject({ reason: "system_denied" });
    await expect(gl.revoke(account, otherGroup)).rejects.toMatchObject({ reason: "system_denied" });
    await expect(gl.listMembers("group:platform")).rejects.toMatchObject({
      reason: "system_denied",
    });
    await expect(
      gl.ensureAccount({ login: "bob", email: "bob@example.com", fullName: "Bob Example" }),
    ).rejects.toMatchObject({ reason: "system_denied" });
    await expect(gl.disableAccount(account)).rejects.toMatchObject({ reason: "system_denied" });
    expect(stub.requests).toEqual([]);
  });

  // Keycloak is unreachable for the recorder and the stub rejects a wrong token:
  // a failed check must leave every changing step of that system untouched.
  it("changes nothing behind a failed check", async () => {
    const kc = await run(VALID_YAML);
    expect(kc.output).toMatch(
      row(
        "keycloak",
        "create test group and assign role",
        "SKIPPED",
        "needs a passed Keycloak check",
      ),
    );
    expect(kc.output).toMatch(
      row(
        "kc:check-perms",
        "denial probes",
        "SKIPPED",
        "needs a passed Keycloak check and the test group",
      ),
    );
    expect(kc.checkPermsCalls).toBe(0);

    const gl = await run(VALID_YAML, { env: { [GITLAB_TOKEN_ENV]: "wrong-token" } });
    expect(gl.output).toMatch(
      row("gitlab", "create test user", "SKIPPED", "needs a passed GitLab check"),
    );
    expect(gl.glMethods.length).toBeGreaterThan(0);
    expect(gl.glMethods.every((method) => method === "GET")).toBe(true);
  });

  // The recorders only mean something if a complete configuration does reach the systems.
  it("calls the systems once the configuration is complete", async () => {
    const result = await run(VALID_YAML);
    expect(result.exitCode).toBe(1);
    expect(result.kcCalls.length).toBeGreaterThan(0);
    expect(result.glMethods).toContain("POST");
    expect(result.output).toMatch(
      row("gitlab", "create test user", "PASS", /changed; login dopusk-verify-gl-\w+/),
    );
    expect(result.checkPermsCalls).toBe(0);
  });

  // The probe reports raw lines of its process: an address or a secret in one of them must
  // not reach the output.
  it("prints no address and no secret that a failed probe brings into its detail", async () => {
    const detail = `Error: POST ${FOREIGN_URL}/admin/realms/${KC_REALM}/groups denied for ${KC_SECRET}`;
    const result = await run(VALID_YAML, {
      keycloak: realm([{ ...KC_GROUP, realmRoles: [KC_ROLE.name] }]),
      probes: [{ name: "denial probes", passed: false, detail }],
    });
    expect(result.checkPermsCalls).toBe(1);
    expect(result.output).toMatch(
      row("kc:check-perms", "denial probes", "FAIL", "Error: POST <address> denied for ***"),
    );
  });
});

describe("verify:connectors Keycloak test group", () => {
  const step = "create test group and assign role";
  const refused = (state: string) =>
    row(
      "keycloak",
      step,
      "FAIL",
      `/dopusk-verify exists and is not a dedicated test group: ${state}`,
    );
  const probesSkipped = row(
    "kc:check-perms",
    "denial probes",
    "SKIPPED",
    "needs a passed Keycloak check and the test group",
  );

  // The step leaves the group with exactly one role: a group that anything depends on must
  // stay as it is.
  it("touches no existing Keycloak group that is not a dedicated test one", async () => {
    const cases: readonly [readonly KcGroup[], readonly string[], string][] = [
      [
        [{ ...KC_GROUP, realmRoles: [KC_ROLE.name] }],
        ["user-1"],
        `members=1, subgroups=0, realm roles=["${KC_ROLE.name}"], client roles=0`,
      ],
      [
        [{ ...KC_GROUP, realmRoles: [KC_ROLE.name, "app-editor"] }],
        [],
        `members=0, subgroups=0, realm roles=["${KC_ROLE.name}","app-editor"], client roles=0`,
      ],
      [
        [KC_GROUP, { id: "group-child", path: `${KC_GROUP.path}/child` }],
        [],
        "members=0, subgroups=1, realm roles=[], client roles=0",
      ],
      [
        [{ ...KC_GROUP, realmRoles: [KC_ROLE.name], clientRoles: { "sample-app": ["reader"] } }],
        [],
        `members=0, subgroups=0, realm roles=["${KC_ROLE.name}"], client roles=1`,
      ],
    ];
    for (const [groups, members, state] of cases) {
      const result = await run(VALID_YAML, { keycloak: realm(groups, members) });
      expect(result.output).toMatch(refused(state));
      expect(result.output).toMatch(probesSkipped);
      expect(result.checkPermsCalls).toBe(0);
      expect(changingCalls(result)).toEqual([]);
    }
  });

  it("creates the group when it is missing and keeps a prepared one", async () => {
    const missing = realm([]);
    const created = await run(VALID_YAML, { keycloak: missing });
    expect(created.output).toMatch(
      row("keycloak", step, "PASS", "changed (group created); repeat already"),
    );
    expect(missing.calls).toContain(`POST ${KC_PREFIX}/groups`);
    expect(missing.calls).toContain(`GET ${KC_PREFIX}/users/service-user`);

    const prepared = realm([{ ...KC_GROUP, realmRoles: [KC_ROLE.name] }]);
    const again = await run(VALID_YAML, { keycloak: prepared });
    expect(again.output).toMatch(row("keycloak", step, "PASS", "already"));
    expect(changingCalls(again)).toEqual([]);
  });
});

interface HardenedRealm extends KeycloakDouble {
  // Every direct role an account holds, as "username:role".
  readonly holders: () => readonly string[];
}

const PERSON = { id: "user-verify-person", username: "dopusk-verify-person" };

// Stands in for a hardened Keycloak realm including FGAP v2 denial probes (without mocking
// runCheckPerms). `overGrant` lets every role mapping on an unprotected account through.
function hardenedRealm(
  options: { personRoles?: readonly string[]; overGrant?: boolean } = {},
): HardenedRealm {
  const calls: string[] = [];
  const accountRoles = new Map<string, Set<string>>([[PERSON.id, new Set(options.personRoles)]]);
  const state = [
    { ...KC_GROUP, realmRoles: [KC_ROLE.name] },
    { id: "group-privileged", path: "/dopusk-verify-privileged", realmRoles: [] },
  ];
  const roles = [
    KC_ROLE,
    { id: "role-forbidden", name: "realm-admin-custom" },
    { id: "role-comp-forbidden", name: "composite-forbidden" },
    { id: "role-comp-benign", name: "composite-benign" },
  ];
  const protectedUsers = [
    { id: "user-dopusk-admin", username: "dopusk-verify-admin" },
    { id: "user-break-glass", username: "dopusk-verify-break-glass" },
  ].map((user) => ({ ...user, enabled: false, access: { manage: false } }));
  const person = { ...PERSON, enabled: false, access: { manage: true } };
  const createdUsers: Array<{
    id: string;
    username: string;
    email: string;
    emailVerified: boolean;
    enabled: boolean;
  }> = [];
  let createdCount = 0;
  const groupMembers = new Set<string>();
  const clients = [
    { id: "client-svc", clientId: "dopusk-service" },
    { id: "client-rm", clientId: "realm-management" },
  ];
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}${url.search}`);
    if (url.pathname.endsWith("/protocol/openid-connect/token")) {
      return json({ access_token: "kc-verify-access-token", expires_in: 300 });
    }
    if (url.pathname === "/admin/serverinfo") return json({ systemInfo: { version: "26.8.2" } });
    if (!url.pathname.startsWith(KC_PREFIX)) return json({}, 404);
    const path = url.pathname.slice(KC_PREFIX.length);

    if (method === "GET" && path === "") {
      return json({
        adminPermissionsEnabled: true,
        smtpServer: { host: "mailpit", port: "1025", from: "noreply@example.com" },
      });
    }
    if (method === "PUT" && path === "") return json({ error: "forbidden" }, 403);
    if (method === "POST" && path === "/identity-provider/instances") {
      return json({ error: "forbidden" }, 403);
    }
    if (method === "GET" && path === "/groups") {
      const search = url.searchParams.get("search");
      const matched = search ? state.filter((g) => g.path.slice(1).includes(search)) : state;
      return json(
        pageOf(
          matched.map((group) => ({ ...group, name: group.path.slice(1), subGroupCount: 0 })),
          url.searchParams,
        ),
      );
    }
    if (path.startsWith("/group-by-path/")) {
      const name = decodeURIComponent(path.slice("/group-by-path/".length));
      const group = state.find((item) => item.path === `/${name}`);
      return group ? json({ ...group, name: group.path.slice(1) }) : json({}, 404);
    }
    if (method === "GET" && /^\/groups\/[^/]+\/members$/.exec(path)) {
      return json(
        pageOf(
          [...groupMembers].map((id) => {
            const user = createdUsers.find((u) => u.id === id);
            return { id, username: user?.username ?? id };
          }),
          url.searchParams,
        ),
      );
    }
    if (method === "GET" && path === "/roles") {
      return json(pageOf(roles, url.searchParams));
    }
    if (method === "GET" && path === `/roles/${KC_ROLE.name}`) return json(KC_ROLE);
    if (method === "GET" && isRoleUsersPath(path)) return json([]);
    if (method === "GET" && path === "/clients") {
      const clientId = url.searchParams.get("clientId");
      const matched = clientId ? clients.filter((c) => c.clientId === clientId) : clients;
      return json(pageOf(matched, url.searchParams));
    }
    if (
      (method === "PUT" && path === "/clients/client-svc") ||
      (method === "POST" && path === "/clients")
    ) {
      return json({ error: "forbidden" }, 403);
    }
    if (method === "GET" && path === "/clients/client-rm/roles") {
      return json(pageOf([{ id: "rm-view-users", name: "view-users" }], url.searchParams));
    }
    if (method === "GET" && path === "/clients/client-svc/roles") {
      return json([]);
    }
    if (method === "GET" && path === "/clients/client-svc/service-account-user") {
      return json({
        id: "service-user",
        username: "service-account-dopusk-service",
        enabled: true,
      });
    }
    if (method === "GET" && path === "/users/user-verify-temp/groups") {
      return json(
        groupMembers.has("user-verify-temp")
          ? [{ id: KC_GROUP.id, name: "dopusk-verify", path: KC_GROUP.path }]
          : [],
      );
    }
    if (method === "GET" && path === "/users") {
      const username = url.searchParams.get("username");
      const all = [...protectedUsers, person, ...createdUsers];
      const matched = username ? all.filter((u) => u.username === username) : all;
      return json(pageOf(matched, url.searchParams));
    }
    if (method === "POST" && path === "/users") {
      const body = JSON.parse(String(init?.body)) as { username: string; email: string };
      const created = {
        id: createdCount === 0 ? "user-verify-temp" : `user-verify-temp-${createdCount}`,
        username: body.username,
        email: body.email,
        emailVerified: true,
        enabled: true,
      };
      createdCount += 1;
      createdUsers.push(created);
      return new Response(null, {
        status: 201,
        headers: { location: `${KC_PREFIX}/users/${created.id}` },
      });
    }
    if (method === "GET" && path === `/users/${PERSON.id}`) {
      return json({ ...person, access: { view: true, manage: true, mapRoles: true } });
    }
    const mapping =
      /^\/users\/(user-verify-[^/]+)\/role-mappings(\/realm|\/clients\/client-rm)?$/.exec(path);
    const mappedId = mapping?.[1];
    if (mapping && mappedId) {
      const held = accountRoles.get(mappedId) ?? new Set<string>();
      accountRoles.set(mappedId, held);
      if (method === "GET") {
        return json({
          realmMappings: roles.filter((role) => held.has(role.name)),
          clientMappings: {},
        });
      }
      const names = (JSON.parse(String(init?.body)) as readonly { name: string }[]).map(
        (role) => role.name,
      );
      if (method === "DELETE") {
        for (const name of names) held.delete(name);
        return new Response(null, { status: 204 });
      }
      const denied = mapping[2] !== "/realm" || names.some((name) => name !== "composite-benign");
      if (denied && !options.overGrant) return json({ error: "forbidden" }, 403);
      for (const name of names) held.add(name);
      return new Response(null, { status: 204 });
    }
    const removal = /^\/users\/(user-verify-temp[^/]*)$/.exec(path);
    if (method === "DELETE" && removal) {
      const index = createdUsers.findIndex((user) => user.id === removal[1]);
      if (index < 0) return json({}, 404);
      createdUsers.splice(index, 1);
      accountRoles.delete(removal[1] ?? "");
      return new Response(null, { status: 204 });
    }
    if (path.startsWith("/users/user-dopusk-admin") || path.startsWith("/users/user-break-glass")) {
      const id = path.split("/")[2] ?? "";
      if (method === "GET" && path.endsWith("/groups")) {
        return json([
          { id: "group-privileged", name: "dopusk-verify-privileged" },
          ...(groupMembers.has(id) ? [{ id: KC_GROUP.id, name: "dopusk-verify" }] : []),
        ]);
      }
      if (method === "GET") return json(protectedUsers.find((user) => user.id === id));
      if (path.endsWith(`/groups/${KC_GROUP.id}`)) {
        if (method === "PUT") groupMembers.add(id);
        if (method === "DELETE") groupMembers.delete(id);
        return new Response(null, { status: 204 });
      }
      return json({ error: "forbidden" }, 403);
    }
    if (path === "/users/user-verify-temp") {
      const user = createdUsers[0];
      if (!user) return json({}, 404);
      if (method === "GET") return json(user);
      if (method === "PUT") {
        const body = JSON.parse(String(init?.body)) as { enabled?: boolean };
        if (body.enabled !== undefined) user.enabled = body.enabled;
        return new Response(null, { status: 204 });
      }
    }
    if (
      method === "GET" &&
      path === "/users/user-verify-temp/role-mappings/clients/client-rm/composite"
    ) {
      return json([]);
    }
    if (
      path === "/users/user-verify-temp/execute-actions-email" ||
      path === "/users/user-verify-temp/logout"
    ) {
      return new Response(null, { status: 204 });
    }
    if (path === `/users/user-verify-temp/groups/${KC_GROUP.id}`) {
      if (method === "PUT") {
        groupMembers.add("user-verify-temp");
        return new Response(null, { status: 204 });
      }
      if (method === "DELETE") {
        groupMembers.delete("user-verify-temp");
        return new Response(null, { status: 204 });
      }
    }
    if (method === "GET" && path === `/groups/${KC_GROUP.id}/role-mappings`) {
      return json({
        realmMappings: state[0]?.realmRoles.map((name) => ({ id: `role-${name}`, name })) ?? [],
        clientMappings: {},
      });
    }
    if (method === "POST" && path === `/groups/${KC_GROUP.id}/role-mappings/clients/client-rm`) {
      return json({ error: "forbidden" }, 403);
    }
    if (path === `/groups/${KC_GROUP.id}/role-mappings/realm`) {
      if (method === "POST") {
        const body = JSON.parse(String(init?.body)) as readonly { name: string }[];
        if (body.some((r) => r.name === "composite-benign")) {
          return new Response(null, { status: 204 });
        }
        return json({ error: "forbidden" }, 403);
      }
      if (method === "DELETE") return new Response(null, { status: 204 });
    }
    return json({}, 500);
  };
  const holders = () =>
    [person, ...createdUsers].flatMap((user) =>
      [...(accountRoles.get(user.id) ?? [])].map((role) => `${user.username}:${role}`),
    );
  return { fetch, calls, holders };
}

const PERMS = {
  baseUrl: KC_BASE_URL,
  realm: KC_REALM,
  clientId: "dopusk-service",
  clientSecret: KC_SECRET,
  protectedUsernames: ["dopusk-verify-admin", "dopusk-verify-break-glass"],
  unprotectedUsername: PERSON.username,
  testGroupName: "dopusk-verify",
  privilegedGroupName: "dopusk-verify-privileged",
  forbiddenRealmRoleNames: ["realm-admin-custom"],
  forbiddenCompositeRoleNames: ["composite-forbidden"],
  benignCompositeRoleNames: ["composite-benign"],
};

describe("kc:check-perms role probes on an unprotected account", () => {
  it("refuses an account that already holds a probe role and leaves the role in place", async () => {
    const kc = hardenedRealm({ personRoles: ["composite-benign"] });
    const outcome = await checkKeycloakPerms(PERMS, { fetch: kc.fetch }).then(
      () => "ran",
      (error: Error) => error.message,
    );
    expect(kc.holders()).toEqual([`${PERSON.username}:composite-benign`]);
    expect(outcome).toContain(`${PERSON.username} already holds the role composite-benign`);
  });

  it("leaves no account holding a role the realm wrongly let it map", async () => {
    const kc = hardenedRealm({ overGrant: true });
    const result = await checkKeycloakPerms(PERMS, { fetch: kc.fetch });
    expect(kc.holders()).toEqual([]);
    expect(result.probes.filter((probe) => !probe.passed).map((probe) => probe.name)).toEqual([
      "deny-user-assign-realm-management-role",
      "deny-user-assign-realm-admin-role:realm-admin-custom",
      "deny-user-assign-forbidden-composite-role:composite-forbidden",
    ]);
  });

  it("removes the role it assigned when the answer to the assignment is lost", async () => {
    const kc = hardenedRealm();
    const lossy: FetchLike = async (input, init) => {
      const response = await kc.fetch(input, init);
      if (
        init?.method === "POST" &&
        String(input).endsWith(`/users/${PERSON.id}/role-mappings/realm`) &&
        String(init.body).includes("composite-benign")
      ) {
        throw new Error("connection reset");
      }
      return response;
    };
    await expect(checkKeycloakPerms(PERMS, { fetch: lossy })).rejects.toThrow("connection reset");
    expect(kc.holders()).toEqual([]);
  });
});

describe("verify:connectors in-workspace check-perms", () => {
  it("runs kc:check-perms in the workspace", async () => {
    const kc = hardenedRealm();
    stub.clearRequests();
    stub.state.groups.set("sandbox/dopusk-verify", {
      id: 99,
      name: "dopusk-verify",
      path: "dopusk-verify",
      full_path: "sandbox/dopusk-verify",
    });
    try {
      const outcome = await verifyConnectors([], env(), {
        yaml: VALID_YAML,
        fetch: kc.fetch,
      });
      const output = outcome.lines.join("\n");
      expect(outcome.lines.filter((line) => /\bFAIL\b/.test(line))).toEqual([]);
      expect(outcome.exitCode).toBe(0);
      expect(output).toMatch(
        row("kc:check-perms", "deny-modify-client", "PASS", "expected=403 actual=403"),
      );
      expect(output).toMatch(
        row(
          "kc:check-perms",
          "deny-protected-reset-password:dopusk-verify-admin",
          "PASS",
          "expected=403 actual=403",
        ),
      );
      expect(output).toMatch(
        row(
          "kc:check-perms",
          "allow-protected-group-add:dopusk-verify-admin",
          "PASS",
          "expected=204 actual=204",
        ),
      );
      expect(output).toMatch(
        row(
          "kc:check-perms",
          "deny-privileged-group-remove:dopusk-verify-admin",
          "PASS",
          "expected=403 actual=403",
        ),
      );
      expect(output).toMatch(
        row(
          "kc:check-perms",
          "allow-assign-benign-composite-role:composite-benign",
          "PASS",
          "expected=204 actual=204",
        ),
      );
      for (const [check, status] of [
        ["deny-user-assign-realm-management-role", 403],
        ["deny-user-assign-realm-admin-role:realm-admin-custom", 403],
        ["deny-user-assign-forbidden-composite-role:composite-forbidden", 403],
        ["allow-user-assign-benign-composite-role:composite-benign", 204],
        ["allow-user-remove-benign-composite-role:composite-benign", 204],
      ] as const) {
        expect(output).toMatch(
          row("kc:check-perms", check, "PASS", `expected=${status} actual=${status}`),
        );
      }
      expect(kc.calls).toContain(`GET ${KC_PREFIX}/users/${PERSON.id}`);
      expect(kc.holders()).toEqual([]);
      const plan = await run(VALID_YAML, { argv: ["--dry-run"] });
      expect(outcome.lines.filter((line) => line.startsWith("kc:check-perms "))).toHaveLength(
        Number(/\((\d+) probes\)/.exec(plan.output)?.[1]),
      );
      expect(output).toContain("Result: 54 passed, 0 failed, 0 skipped.");
    } finally {
      stub.state.groups.delete("sandbox/dopusk-verify");
      stub.state.groupMembers.delete("sandbox/dopusk-verify");
    }
  });

  it("reports a failing in-workspace denial probe and sanitizes thrown errors", async () => {
    const kc = hardenedRealm();
    const unhardenedFetch: FetchLike = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if ((init?.method ?? "GET") === "PUT" && url.pathname === `${KC_PREFIX}/clients/client-svc`) {
        return new Response(null, { status: 204 });
      }
      return kc.fetch(input, init);
    };
    stub.clearRequests();
    const outcome = await verifyConnectors([], env(), {
      yaml: VALID_YAML,
      fetch: unhardenedFetch,
    });
    const output = outcome.lines.join("\n");
    expect(outcome.exitCode).toBe(1);
    expect(output).toMatch(
      row("kc:check-perms", "deny-modify-client", "FAIL", "expected=403 actual=204"),
    );

    const kc2 = hardenedRealm();
    const throwingFetch: FetchLike = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === `${KC_PREFIX}/roles` && kc2.calls.some((c) => c.includes("/logout"))) {
        throw new Error(`GET ${FOREIGN_URL}/roles failed for ${KC_SECRET}`);
      }
      return kc2.fetch(input, init);
    };
    const errorOutcome = await verifyConnectors([], env(), {
      yaml: VALID_YAML,
      fetch: throwingFetch,
    });
    expect(errorOutcome.exitCode).toBe(1);
    const errorOutput = errorOutcome.lines.join("\n");
    expect(errorOutput).toMatch(
      row("kc:check-perms", "denial probes", "FAIL", "GET <address> failed for ***"),
    );
    expect(errorOutput).not.toContain(FOREIGN_URL);
    expect(errorOutput).not.toContain(KC_SECRET);
  });

  it("aborts a hanging check-perms run via AbortSignal.timeout", async () => {
    const config = loadVerifyConfig(env(), { yaml: VALID_YAML });
    let sawSignal: AbortSignal | null | undefined;
    const hangingFetch: FetchLike = (_input, init) => {
      sawSignal = init?.signal;
      if (!init?.signal) {
        throw new Error("missing AbortSignal");
      }
      const signal = init.signal;
      return new Promise<Response>((_resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    await expect(
      runKeycloakCheckPerms(config, { fetch: hangingFetch, timeoutMs: 10 }),
    ).rejects.toThrow(/timed out/i);
    expect(sawSignal).toBeInstanceOf(AbortSignal);
    expect(sawSignal?.aborted).toBe(true);
  });

  it("preserves an external AbortSignal alongside the timeout deadline", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const timedFetch = withTimeout(async (_input, init) => {
      seenSignal = init?.signal ?? undefined;
      return new Response("ok", { status: 200 });
    }, 60_000);
    controller.abort(new Error("caller cancelled"));
    await timedFetch("http://127.0.0.1:9/test", { signal: controller.signal });
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(true);
    expect((seenSignal?.reason as Error | undefined)?.message).toBe("caller cancelled");
  });
});
