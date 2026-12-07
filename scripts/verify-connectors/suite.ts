import {
  createGitLabConnector,
  formatGitLabExpiresAt,
  type GitLabConnector,
  type GitLabExternalRef,
} from "../../packages/connector-gitlab/src/index";
import {
  createKeycloakConnector,
  type FetchLike,
  type KeycloakConnector,
} from "../../packages/connector-keycloak/src/index";
import type {
  ConnectionCheck,
  ConnectorAccount,
  ExternalObject,
} from "../../packages/connector-kit/src/index";
import type { ProbeResult } from "./check-perms";
import type { VerifyConfig } from "./config";
import type { Row, Status } from "./report";

export interface VerifyDeps {
  // Keycloak only: the GitLab checks always go through the real fetch to the stub or the instance.
  readonly fetch?: FetchLike;
  readonly runCheckPerms: (config: VerifyConfig) => Promise<readonly ProbeResult[]>;
}

interface StepResult {
  readonly status: Status;
  readonly detail: string;
  // A probe reports under its own name.
  readonly check?: string;
}

interface RunState {
  readonly config: VerifyConfig;
  readonly runId: string;
  readonly deps: VerifyDeps;
  readonly now: number;
  keycloak?: KeycloakConnector;
  gitlab?: GitLabConnector;
  kcAccount?: ConnectorAccount;
  glAccount?: ConnectorAccount;
  kcCheckPassed: boolean;
  kcGroupReady: boolean;
  glCheckPassed: boolean;
}

interface Step {
  readonly system: "keycloak" | "kc:check-perms" | "gitlab";
  readonly check: string;
  readonly plan: (config: VerifyConfig, runId: string) => string;
  readonly run: (state: RunState) => Promise<StepResult | readonly StepResult[]>;
}

const DAY_MS = 86_400_000;
const GRANT_DAYS = 7;
const EXTENDED_DAYS = 14;
const ACCESS_LEVEL = "guest";

const pass = (detail: string): StepResult => ({ status: "PASS", detail });
const fail = (detail: string): StepResult => ({ status: "FAIL", detail });
const skipped = (detail: string): StepResult => ({ status: "SKIPPED", detail });

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function checkResult(check: ConnectionCheck, extra: readonly string[] = []): StepResult {
  const version = check.version === undefined ? "version unknown" : `version ${check.version}`;
  const facts = [`reachable; ${version}`, ...extra].join("; ");
  const warnings = check.warnings.join("; ");
  if (!check.reachable) return fail(`unreachable; ${version}; ${warnings}`);
  if (check.missingPermissions.length > 0) {
    return fail(`missing permissions: ${check.missingPermissions.join(", ")}; ${warnings}`);
  }
  return pass(warnings ? `${facts}; warnings: ${warnings}` : facts);
}

function count(objects: readonly ExternalObject[], kind: ExternalObject["kind"]): number {
  return objects.filter((object) => object.kind === kind).length;
}

function keycloakConnector(state: RunState): KeycloakConnector {
  const kc = state.config.keycloak;
  state.keycloak ??= createKeycloakConnector(
    {
      connection: { baseUrl: kc.baseUrl, realm: kc.realm, clientId: kc.clientId },
      secrets: { clientSecretEnv: kc.clientSecret },
    },
    { fetch: state.deps.fetch },
  );
  return state.keycloak;
}

// Forced on: the suite never widens the scope the connector has in worker.
export function createVerifyGitLabConnector(gl: VerifyConfig["gitlab"]): GitLabConnector {
  return createGitLabConnector({
    connection: {
      baseUrl: gl.baseUrl,
      oidcProvider: gl.oidcProvider,
      scope: { groups: [gl.testGroup], usernamePrefix: gl.usernamePrefix },
    },
    secrets: { tokenEnv: gl.token },
  });
}

function gitlabConnector(state: RunState): GitLabConnector {
  state.gitlab ??= createVerifyGitLabConnector(state.config.gitlab);
  return state.gitlab;
}

function kcLogin(config: VerifyConfig, runId: string): string {
  return `${config.gitlab.usernamePrefix}kc-${runId}`;
}

function glLogin(config: VerifyConfig, runId: string): string {
  return `${config.gitlab.usernamePrefix}gl-${runId}`;
}

function kcGroup(config: VerifyConfig): string {
  return `/${config.keycloak.group}`;
}

function glGroup(config: VerifyConfig): GitLabExternalRef {
  return { object: `group:${config.gitlab.testGroup}`, level: ACCESS_LEVEL };
}

function expiry(state: RunState, days: number): Date {
  return new Date(state.now + days * DAY_MS);
}

async function kcMembers(state: RunState): Promise<readonly string[]> {
  const members = await keycloakConnector(state).listMembers(kcGroup(state.config));
  return members.map((member) => member.account.externalId);
}

function textList(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

// `ensureEntitlement` leaves the group with exactly one role: a group that anything depends
// on is refused before the first change.
async function notDedicatedDetail(state: RunState): Promise<string | undefined> {
  const path = kcGroup(state.config);
  const kc = keycloakConnector(state);
  const groups = (await kc.listObjects()).filter((object) => object.kind === "group");
  const group = groups.find((object) => object.externalId === path);
  if (!group) return undefined;
  const members = (await kc.listMembers(path)).length;
  const subgroups = groups.filter((object) => object.externalId.startsWith(`${path}/`)).length;
  const realmRoles = textList(group.attrs.realmRoles);
  const clientRoles = Array.isArray(group.attrs.clientRoles) ? group.attrs.clientRoles.length : 0;
  if (
    members === 0 &&
    subgroups === 0 &&
    clientRoles === 0 &&
    realmRoles.every((role) => role === state.config.keycloak.role)
  ) {
    return undefined;
  }
  return `${path} exists and is not a dedicated test group: members=${members}, subgroups=${subgroups}, realm roles=${JSON.stringify(realmRoles)}, client roles=${clientRoles}`;
}

// A mutating step runs only behind a passed check of its system.
const KC_NEEDS_CHECK = "needs a passed Keycloak check";
const KC_WITHOUT_ACCOUNT = "no test account";
const GL_NEEDS_CHECK = "needs a passed GitLab check";
const GL_WITHOUT_USER = "no test user";

const STEPS: readonly Step[] = [
  {
    system: "keycloak",
    check: "check",
    plan: () =>
      "GET /admin/serverinfo, realm metadata, group, role, client and user probes (read-only)",
    async run(state) {
      const result = checkResult(await keycloakConnector(state).check());
      state.kcCheckPassed = result.status === "PASS";
      return result;
    },
  },
  {
    system: "keycloak",
    check: "read objects",
    plan: () => "GET groups, roles, clients and users (read-only)",
    async run(state) {
      const { role } = state.config.keycloak;
      const objects = await keycloakConnector(state).listObjects();
      const counts = `groups=${count(objects, "group")} roles=${count(objects, "role")} accounts=${count(objects, "account")}`;
      const wanted = objects.find(
        (object) => object.kind === "role" && object.externalId === `realm:${role}`,
      );
      if (!wanted) return fail(`${counts}; realm role ${role} not found`);
      if (wanted.attrs.forbidden === true) {
        return fail(`${counts}; realm role ${role} is forbidden for the connector`);
      }
      return pass(`${counts}; realm role ${role} present`);
    },
  },
  {
    system: "keycloak",
    check: "create test group and assign role",
    plan: (config) =>
      `GET groups, roles, clients, users and /groups/{id}/members (an existing group is refused when it has members, subgroups or another role); POST /groups (only when ${kcGroup(config)} is missing); POST /groups/{id}/role-mappings/realm [${config.keycloak.role}]`,
    async run(state) {
      if (!state.kcCheckPassed) return skipped(KC_NEEDS_CHECK);
      const notDedicated = await notDedicatedDetail(state);
      if (notDedicated) return fail(notDedicated);
      const ref = { object: kcGroup(state.config), realmRoles: [state.config.keycloak.role] };
      const kc = keycloakConnector(state);
      const first = await kc.ensureEntitlement(ref);
      const repeat = await kc.ensureEntitlement(ref);
      state.kcGroupReady = repeat.result === "already";
      if (!state.kcGroupReady) return fail(`the repeated call gave ${repeat.result}`);
      if (first.result === "already") return pass("already");
      return pass(
        first.details?.groupCreated === true
          ? "changed (group created); repeat already"
          : "changed; repeat already",
      );
    },
  },
  {
    system: "keycloak",
    check: "create test account (set-password email)",
    plan: (config, runId) =>
      `POST /users {${kcLogin(config, runId)}}; PUT /users/{id}/execute-actions-email UPDATE_PASSWORD`,
    async run(state) {
      if (!state.kcCheckPassed) return skipped(KC_NEEDS_CHECK);
      const login = kcLogin(state.config, state.runId);
      const result = await keycloakConnector(state).ensureAccount({
        login,
        email: `${login}@${state.config.emailDomain}`,
        fullName: "Verify Dopusk",
      });
      if (result.result !== "changed") {
        return fail(`${result.result}: no account was created and no email was sent`);
      }
      state.kcAccount = result.account;
      return pass(`changed; login ${login}`);
    },
  },
  {
    system: "keycloak",
    check: "grant membership",
    plan: () => "PUT /users/{id}/groups/{groupId}",
    async run(state) {
      const account = state.kcAccount;
      if (!state.kcCheckPassed) return skipped(KC_NEEDS_CHECK);
      if (!account) return skipped(KC_WITHOUT_ACCOUNT);
      const result = await keycloakConnector(state).grant(account, {
        object: kcGroup(state.config),
      });
      return result.result === "changed" ? pass("changed") : fail(result.result);
    },
  },
  {
    system: "keycloak",
    check: "read members",
    plan: () => "GET /groups/{id}/members",
    async run(state) {
      const account = state.kcAccount;
      if (!state.kcCheckPassed) return skipped(KC_NEEDS_CHECK);
      if (!account) return skipped(KC_WITHOUT_ACCOUNT);
      const members = await kcMembers(state);
      return members.includes(account.externalId)
        ? pass(`members=${members.length}; the test account is a member`)
        : fail(`the test account is not a member (members=${members.length})`);
    },
  },
  {
    system: "keycloak",
    check: "revoke membership",
    plan: () => "DELETE /users/{id}/groups/{groupId}",
    async run(state) {
      const account = state.kcAccount;
      if (!state.kcCheckPassed) return skipped(KC_NEEDS_CHECK);
      if (!account) return skipped(KC_WITHOUT_ACCOUNT);
      const result = await keycloakConnector(state).revoke(account, {
        object: kcGroup(state.config),
      });
      return result.result === "changed" ? pass("changed") : fail(result.result);
    },
  },
  {
    system: "keycloak",
    check: "read members",
    plan: () => "GET /groups/{id}/members",
    async run(state) {
      const account = state.kcAccount;
      if (!state.kcCheckPassed) return skipped(KC_NEEDS_CHECK);
      if (!account) return skipped(KC_WITHOUT_ACCOUNT);
      const members = await kcMembers(state);
      return members.includes(account.externalId)
        ? fail(`the test account is still a member (members=${members.length})`)
        : pass(`members=${members.length}; the test account is not a member`);
    },
  },
  {
    system: "keycloak",
    check: "disable test account",
    plan: () => "PUT /users/{id} {enabled:false}; POST /users/{id}/logout",
    async run(state) {
      const account = state.kcAccount;
      if (!state.kcCheckPassed) return skipped(KC_NEEDS_CHECK);
      if (!account) return skipped(KC_WITHOUT_ACCOUNT);
      const result = await keycloakConnector(state).disableAccount(account);
      return result.result === "changed" ? pass("changed; sessions ended") : fail(result.result);
    },
  },
  {
    system: "kc:check-perms",
    check: "denial probes",
    plan(config) {
      const { group, checkPerms } = config.keycloak;
      const forbidden =
        checkPerms.forbiddenRealmRoles.length + checkPerms.forbiddenCompositeRoles.length;
      const benign = checkPerms.benignCompositeRoles.length;
      const onGroup = forbidden + benign;
      // The disposable account is created and deleted, and also refused a realm-management role.
      const onAccounts = 3 + forbidden + 2 * benign;
      const total = 5 + 10 * checkPerms.protectedUsers.length + onGroup + onAccounts;
      return `kc:check-perms: client, realm and IdP denials; ${checkPerms.protectedUsers.length} protected accounts; role mappings on /${group}, on ${checkPerms.unprotectedUser} and on a disposable account (${total} probes)`;
    },
    async run(state) {
      if (!state.kcCheckPassed || !state.kcGroupReady) {
        return skipped("needs a passed Keycloak check and the test group");
      }
      const probes = await state.deps.runCheckPerms(state.config);
      if (probes.length === 0) return fail("kc:check-perms printed no probes");
      return probes.map((probe) => ({
        status: probe.passed ? "PASS" : "FAIL",
        detail: probe.detail,
        check: probe.name,
      }));
    },
  },
  {
    system: "gitlab",
    check: "check",
    plan: () =>
      "GET /api/v4/version, /personal_access_tokens/self and /application/settings (read-only)",
    async run(state) {
      const check = await gitlabConnector(state).check();
      const result = checkResult(
        check,
        check.credentialExpiresAt === undefined
          ? []
          : [`token expires ${formatDate(check.credentialExpiresAt)}`],
      );
      state.glCheckPassed = result.status === "PASS";
      return result;
    },
  },
  {
    system: "gitlab",
    check: "read objects",
    plan: (config) => `GET /groups/${config.gitlab.testGroup} and /users (read-only)`,
    async run(state) {
      const objects = await gitlabConnector(state).listObjects();
      const counts = `groups=${count(objects, "group")} projects=${objects.filter((object) => object.attrs.gitlabKind === "project").length} accounts=${count(objects, "account")}`;
      return objects.some((object) => object.externalId === glGroup(state.config).object)
        ? pass(`${counts}; the test group is in scope`)
        : fail(`${counts}; the test group was not found`);
    },
  },
  {
    system: "gitlab",
    check: "create test user",
    plan: (config, runId) =>
      `GET /users; POST /users {${glLogin(config, runId)}, identity ${config.gitlab.oidcProvider}}`,
    async run(state) {
      if (!state.glCheckPassed) return skipped(GL_NEEDS_CHECK);
      const login = glLogin(state.config, state.runId);
      const result = await gitlabConnector(state).ensureAccount({
        login,
        email: `${login}@${state.config.emailDomain}`,
        fullName: "Verify Dopusk",
        externUid: `dopusk-verify-${state.runId}`,
      });
      if (result.result !== "changed") return fail(`${result.result}: no user was created`);
      state.glAccount = result.account;
      return pass(`changed; login ${login}`);
    },
  },
  {
    system: "gitlab",
    check: "grant membership with expiry",
    plan: (config) =>
      `GET and POST /groups/${config.gitlab.testGroup}/members (${ACCESS_LEVEL}, expires in ${GRANT_DAYS} days)`,
    run: (state) => grantMembership(state, GRANT_DAYS),
  },
  {
    system: "gitlab",
    check: "read members",
    plan: () => "GET /groups/{group}/members",
    run: (state) => readMembers(state, GRANT_DAYS),
  },
  {
    system: "gitlab",
    check: "extend expiry",
    plan: (config) =>
      `GET and PUT /groups/${config.gitlab.testGroup}/members/{id} (expires in ${EXTENDED_DAYS} days)`,
    run: (state) => grantMembership(state, EXTENDED_DAYS),
  },
  {
    system: "gitlab",
    check: "read members",
    plan: () => "GET /groups/{group}/members",
    run: (state) => readMembers(state, EXTENDED_DAYS),
  },
  {
    system: "gitlab",
    check: "revoke membership",
    plan: (config) => `DELETE /groups/${config.gitlab.testGroup}/members/{id}`,
    async run(state) {
      const account = state.glAccount;
      if (!state.glCheckPassed) return skipped(GL_NEEDS_CHECK);
      if (!account) return skipped(GL_WITHOUT_USER);
      const result = await gitlabConnector(state).revoke(account, glGroup(state.config));
      return result.result === "changed" ? pass("changed") : fail(result.result);
    },
  },
  {
    system: "gitlab",
    check: "read members",
    plan: () => "GET /groups/{group}/members",
    async run(state) {
      const account = state.glAccount;
      if (!state.glCheckPassed) return skipped(GL_NEEDS_CHECK);
      if (!account) return skipped(GL_WITHOUT_USER);
      const members = await gitlabConnector(state).listMembers(glGroup(state.config).object);
      return members.some((member) => member.account.externalId === account.externalId)
        ? fail(`the test user is still a member (members=${members.length})`)
        : pass(`members=${members.length}; the test user is not a member`);
    },
  },
  {
    system: "gitlab",
    check: "block test user",
    plan: () => "GET /users/{id}; POST /users/{id}/block",
    async run(state) {
      const account = state.glAccount;
      if (!state.glCheckPassed) return skipped(GL_NEEDS_CHECK);
      if (!account) return skipped(GL_WITHOUT_USER);
      const gl = gitlabConnector(state);
      const first = await gl.disableAccount(account);
      const repeat = await gl.disableAccount(account);
      return first.result === "changed" && repeat.result === "already"
        ? pass("changed; repeat already")
        : fail(`first ${first.result}, repeat ${repeat.result}`);
    },
  },
];

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

async function grantMembership(state: RunState, days: number): Promise<StepResult> {
  const account = state.glAccount;
  if (!state.glCheckPassed) return skipped(GL_NEEDS_CHECK);
  if (!account) return skipped(GL_WITHOUT_USER);
  const expiresAt = expiry(state, days);
  const result = await gitlabConnector(state).grant(account, glGroup(state.config), { expiresAt });
  return result.result === "changed"
    ? pass(`changed; expires_at ${formatGitLabExpiresAt(expiresAt) ?? ""}`)
    : fail(result.result);
}

async function readMembers(state: RunState, days: number): Promise<StepResult> {
  const account = state.glAccount;
  if (!state.glCheckPassed) return skipped(GL_NEEDS_CHECK);
  if (!account) return skipped(GL_WITHOUT_USER);
  const expected = formatGitLabExpiresAt(expiry(state, days));
  const members = await gitlabConnector(state).listMembers(glGroup(state.config).object);
  const member = members.find((item) => item.account.externalId === account.externalId);
  if (!member) return fail(`the test user is not a member (members=${members.length})`);
  return member.attrs.expiresAt === expected
    ? pass(`members=${members.length}; test user expires_at ${expected}`)
    : fail(`expected expires_at ${expected}, got ${String(member.attrs.expiresAt)}`);
}

function newState(config: VerifyConfig, runId: string, deps: VerifyDeps): RunState {
  return {
    config,
    runId,
    deps,
    now: Date.now(),
    kcCheckPassed: false,
    kcGroupReady: false,
    glCheckPassed: false,
  };
}

export function describeTargets(config: VerifyConfig, runId: string): string[] {
  return [
    `Keycloak: realm ${config.keycloak.realm}, client ${config.keycloak.clientId}, test group ${kcGroup(config)}, role ${config.keycloak.role}`,
    `GitLab: test group ${config.gitlab.testGroup}, login prefix ${config.gitlab.usernamePrefix}, identity provider ${config.gitlab.oidcProvider}`,
    `Test accounts of this run: ${kcLogin(config, runId)}, ${glLogin(config, runId)} (email domain ${config.emailDomain})`,
  ];
}

export function planRows(config: VerifyConfig, runId: string): Row[] {
  return STEPS.map((step) => ({
    system: step.system,
    check: step.check,
    status: "PLAN",
    detail: step.plan(config, runId),
  }));
}

export interface RunOutcome {
  readonly rows: readonly Row[];
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

export async function runVerify(
  config: VerifyConfig,
  runId: string,
  deps: VerifyDeps,
): Promise<RunOutcome> {
  const state = newState(config, runId, deps);
  const rows: Row[] = [];
  for (const step of STEPS) {
    let results: readonly StepResult[];
    try {
      const result = await step.run(state);
      results = Array.isArray(result) ? result : [result];
    } catch (error) {
      results = [fail(describeError(error))];
    }
    rows.push(
      ...results.map((item) => ({
        system: step.system,
        check: item.check ?? step.check,
        status: item.status,
        detail: item.detail,
      })),
    );
  }
  const tally = (status: Status): number => rows.filter((row) => row.status === status).length;
  return {
    rows,
    passed: tally("PASS"),
    failed: tally("FAIL"),
    skipped: tally("SKIPPED"),
  };
}
