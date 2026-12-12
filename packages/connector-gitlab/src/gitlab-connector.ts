import { redactSecrets } from "@dopusk/config";
import type {
  AccountResult,
  ConnectionCheck,
  ConnectionCheckPermission,
  ConnectionCheckWarning,
  Connector,
  ConnectorAccount,
  ConnectorContext,
  ConnectorErrorReason,
  ConnectorPerson,
  ConnectorSchema,
  CreateServiceAccountOptions,
  ExternalMember,
  ExternalObject,
  GrantOptions,
  MutationResult,
  RotateCredentialOptions,
  RotatedCredentialResult,
  ServiceAccountResult,
} from "@dopusk/connector-kit";
import {
  ConnectorCredentialInactiveError,
  ConnectorError,
  ConnectorSecretRejectedError,
} from "@dopusk/connector-kit";
import { z } from "zod";
import {
  createGitLabConnectorSchema,
  formatGitLabAccessLevel,
  type GitLabAllowedScope,
  type GitLabConnectionConfig,
  type GitLabExternalRef,
  type GitLabObjectKind,
  type GitLabServiceCredentialsConfig,
  gitlabAccessLevelToNumber,
  gitlabConnectionSchema,
  gitlabExternalRefSchema,
  isLoginAllowedByScope,
  isObjectAllowedByScope,
  parseGitLabObject,
  resolveGitLabAllowedScope,
  resolveGitLabProtectedAccounts,
} from "./schema";

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_PER_PAGE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const RESOURCE_TOKEN_BOT_USERNAME_RE = /^(?:project|group)_\d+_bot_[a-z0-9]+$/i;

export class GitLabRetryableError extends ConnectorError {
  constructor(reason: ConnectorErrorReason, technical: string, retryAfterMs?: number) {
    super(
      "retryable",
      reason,
      technical,
      retryAfterMs !== undefined ? { retryAfterMs } : undefined,
    );
    this.name = "GitLabRetryableError";
  }
}

export class GitLabSecretRejectedError extends ConnectorSecretRejectedError {
  constructor(technical: string) {
    super(technical);
    this.name = "GitLabSecretRejectedError";
  }
}

export interface GitLabConnectorOptions {
  readonly requestTimeoutMs?: number;
  readonly perPage?: number;
  readonly now?: () => number;
  readonly fetch?: typeof globalThis.fetch;
}

const gitlabVersionSchema = z.object({
  version: z.string().min(1),
});

const gitlabTokenSelfSchema = z.object({
  scopes: z.array(z.string()).default([]),
  expires_at: z.string().nullable().optional(),
  active: z.boolean().optional(),
  revoked: z.boolean().optional(),
});

const gitlabGroupSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  full_path: z.string().min(1),
  web_url: z.string().optional(),
});

const gitlabProjectSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  path_with_namespace: z.string().min(1),
  web_url: z.string().optional(),
});

const gitlabIdentitySchema = z.object({
  provider: z.string(),
  extern_uid: z.string(),
});

const gitlabUserSchema = z.object({
  id: z.number().int(),
  username: z.string().min(1),
  name: z.string(),
  state: z.string(),
  email: z.string().nullable().optional(),
  identities: z.array(gitlabIdentitySchema).optional(),
  bot: z.boolean().optional(),
});

const gitlabMemberSchema = z.object({
  id: z.number().int(),
  username: z.string().min(1),
  name: z.string().optional(),
  state: z.string().optional(),
  access_level: z.number().int(),
  expires_at: z.string().nullable().optional(),
});

const gitlabResourceAccessTokenSchema = z.object({
  id: z.number().int(),
  user_id: z.number().int(),
  name: z.string(),
  scopes: z.array(z.string()).default([]),
  access_level: z.number().int().optional(),
  expires_at: z.string().nullable().optional(),
  active: z.boolean().optional(),
  revoked: z.boolean().optional(),
  state: z.string().optional(),
});

const gitlabCreatedAccessTokenSchema = gitlabResourceAccessTokenSchema.extend({
  token: z.string().min(1).optional(),
});

type GitLabUser = z.output<typeof gitlabUserSchema>;
type GitLabGroup = z.output<typeof gitlabGroupSchema>;
type GitLabProject = z.output<typeof gitlabProjectSchema>;
type GitLabResourceAccessToken = z.output<typeof gitlabResourceAccessTokenSchema>;

function isResourceTokenBotUsername(username?: string | null): boolean {
  return typeof username === "string" && RESOURCE_TOKEN_BOT_USERNAME_RE.test(username.trim());
}

function isActiveAccessToken(token: GitLabResourceAccessToken): boolean {
  return (
    token.revoked !== true &&
    token.active !== false &&
    (token.state === undefined || token.state === "active")
  );
}

function extractResponseTokenSecret(bodyText: string): string[] {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (typeof parsed.token === "string" && parsed.token.length > 0) {
      return [parsed.token];
    }
  } catch {
    // Ignore non-JSON bodies; callers still validate JSON separately.
  }
  return [];
}

function sanitizeText(text: string, token: string, extraSecrets: readonly string[] = []): string {
  const candidates = [token, ...extraSecrets];
  const encoded = encodeURIComponent(token);
  if (encoded !== token) {
    candidates.push(encoded);
  }
  return redactSecrets(text, candidates);
}

function isCanonicalSinglePage(
  headers: Headers,
  members: z.output<typeof gitlabMemberSchema>[],
  requestUrl: URL,
  groupId: string,
): boolean {
  const allowedHeaders = new Set([
    "x-page",
    "x-per-page",
    "x-total",
    "x-total-pages",
    "x-next-page",
    "x-prev-page",
    "link",
  ]);
  for (const name of headers.keys()) {
    if (/page|cursor|link|pagination|total/.test(name) && !allowedHeaders.has(name)) return false;
  }
  const total = headers.get("x-total");
  if (
    headers.get("x-page") !== "1" ||
    headers.get("x-per-page") !== "100" ||
    headers.get("x-total-pages") !== "1" ||
    total === null ||
    !/^\d+$/.test(total) ||
    !Number.isSafeInteger(Number(total)) ||
    Number(total) !== members.length ||
    members.length > 100 ||
    ![null, ""].includes(headers.get("x-next-page")) ||
    ![null, ""].includes(headers.get("x-prev-page")) ||
    new Set(members.map((member) => member.id)).size !== members.length
  ) {
    return false;
  }
  const link = headers.get("link");
  if (link === null) return true;
  const seen = new Set<string>();
  return link.split(",").every((entry) => {
    const match = /^\s*<([^<>]+)>\s*;\s*rel\s*=\s*(?:"(first|last)"|(first|last))\s*$/i.exec(entry);
    if (!match?.[1]) return false;
    const relation = (match[2] ?? match[3])?.toLowerCase();
    if (!relation || seen.has(relation)) return false;
    seen.add(relation);
    try {
      const url = new URL(match[1]);
      const pages = url.searchParams.getAll("page");
      const perPages = url.searchParams.getAll("per_page");
      const ids = url.searchParams.getAll("id");
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        url.origin === requestUrl.origin &&
        url.pathname === requestUrl.pathname &&
        [...url.searchParams].length === 2 + ids.length &&
        ids.length <= 1 &&
        (ids.length === 0 || ids[0] === groupId) &&
        pages.length === 1 &&
        pages[0] === "1" &&
        perPages.length === 1 &&
        perPages[0] === "100"
      );
    } catch {
      return false;
    }
  });
}

function generateRandomPassword(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return `${Buffer.from(bytes).toString("base64url")}!A1a`;
}

function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
    return undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return undefined;
}

// GitLab `expires_at` is an exclusive UTC date; setting expiry day + 1 keeps access valid through expiry day while acting as a safeguard.
export function formatGitLabExpiresAt(expiresAt?: Date): string | undefined {
  if (!expiresAt) {
    return undefined;
  }
  if (Number.isNaN(expiresAt.getTime())) {
    throw new ConnectorError("permanent", "unknown", "GitLab grant expiresAt is not a valid Date");
  }
  const nextDay = new Date(
    Date.UTC(expiresAt.getUTCFullYear(), expiresAt.getUTCMonth(), expiresAt.getUTCDate() + 1),
  );
  return nextDay.toISOString().slice(0, 10);
}

function parseGitLabDate(raw: string | null | undefined): Date | undefined {
  if (!raw) {
    return undefined;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
  if (!match) {
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month, day));
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function resolveToken(secrets: Readonly<Record<string, string>>): string {
  const token = secrets.tokenEnv ?? secrets.token;
  if (!token || token.trim() === "") {
    throw new ConnectorError(
      "permanent",
      "system_denied",
      "GitLab connector token secret is missing",
    );
  }
  return token;
}

function assertNumericUserId(externalId: string): void {
  if (!/^\d+$/.test(externalId)) {
    throw new ConnectorError(
      "permanent",
      "account_missing",
      `GitLab account "${externalId}" is not a valid numeric user ID`,
    );
  }
}

function resourceCollection(kind: GitLabObjectKind): "groups" | "projects" {
  return kind === "group" ? "groups" : "projects";
}

function extractExternUid(
  identities: readonly z.output<typeof gitlabIdentitySchema>[],
  oidcProvider?: string,
): string | undefined {
  if (oidcProvider) {
    return identities.find((item) => item.provider === oidcProvider && item.extern_uid.length > 0)
      ?.extern_uid;
  }
  const oidcMatch = identities.find(
    (item) => item.provider === "openid_connect" && item.extern_uid.length > 0,
  );
  if (oidcMatch) {
    return oidcMatch.extern_uid;
  }
  return identities.find((item) => item.extern_uid.length > 0)?.extern_uid;
}

interface HttpResult {
  readonly status: number;
  readonly headers: Headers;
  readonly bodyText: string;
}

export class GitLabConnector implements Connector<GitLabExternalRef> {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly connection: GitLabConnectionConfig;
  private readonly allowedScope: GitLabAllowedScope;
  private readonly protectedAccounts: ReadonlySet<string>;
  private readonly requestTimeoutMs: number;
  private readonly perPage: number;
  private readonly now: () => number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private tokenUserPromise: Promise<GitLabUser> | undefined;

  constructor(context: ConnectorContext, options: GitLabConnectorOptions = {}) {
    const parsedConn = gitlabConnectionSchema.safeParse(context.connection);
    if (!parsedConn.success) {
      const issues = parsedConn.error.issues
        .map((issue) => `${issue.path.join(".") || "connection"}: ${issue.message}`)
        .join("; ");
      throw new ConnectorError(
        "permanent",
        "unknown",
        `Invalid GitLab connection configuration: ${issues}`,
      );
    }

    this.connection = parsedConn.data;
    this.baseUrl = parsedConn.data.baseUrl;
    this.token = resolveToken(context.secrets);
    this.allowedScope = resolveGitLabAllowedScope(parsedConn.data.scope);
    this.protectedAccounts = resolveGitLabProtectedAccounts(parsedConn.data.protectedAccounts);
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.perPage = options.perPage ?? DEFAULT_PER_PAGE;
    this.now = options.now ?? (() => Date.now());
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  describe(): ConnectorSchema<GitLabExternalRef> {
    return createGitLabConnectorSchema(this.connection);
  }

  async check(): Promise<ConnectionCheck> {
    const missingPermissions: ConnectionCheckPermission[] = [];
    const warnings: ConnectionCheckWarning[] = [];

    let version: string | undefined;
    try {
      const versionResp = await this.rawRequest("GET", "/version", { allowStatuses: [401, 403] });
      if (versionResp.status === 401) {
        return {
          reachable: true,
          error: { code: "system_denied" },
          missingPermissions: ["authentication"],
          warnings: [],
        };
      }
      if (versionResp.status === 403) {
        missingPermissions.push("api");
      } else {
        const parsed = this.parseJson(versionResp.bodyText, gitlabVersionSchema, "GET /version");
        version = parsed.version;
      }
    } catch (error) {
      if (error instanceof ConnectorError && error.kind === "retryable") {
        return {
          reachable: false,
          error: { code: "system_unavailable" },
          missingPermissions: [],
          warnings: ["no_response"],
        };
      }
      throw error;
    }

    let scopes: string[] = [];
    let credentialExpiresAt: Date | undefined;
    try {
      const tokenResp = await this.rawRequest("GET", "/personal_access_tokens/self", {
        allowStatuses: [401, 403, 404],
      });
      if (tokenResp.status === 401) {
        missingPermissions.push("authentication");
      } else if (tokenResp.status === 403) {
        missingPermissions.push("api");
      } else if (tokenResp.status === 404) {
        warnings.push("token_details_unavailable");
      } else {
        const tokenInfo = this.parseJson(
          tokenResp.bodyText,
          gitlabTokenSelfSchema,
          "GET /personal_access_tokens/self",
        );
        scopes = tokenInfo.scopes;
        credentialExpiresAt = parseGitLabDate(tokenInfo.expires_at);
        if (tokenInfo.revoked === true || tokenInfo.active === false) {
          missingPermissions.push("authentication");
        }
        if (!scopes.includes("api")) {
          missingPermissions.push("api");
        }
      }
    } catch (error) {
      if (error instanceof ConnectorError && error.kind === "retryable") {
        return {
          reachable: false,
          error: { code: "system_unavailable" },
          version,
          missingPermissions,
          warnings: [...warnings, "no_response"],
        };
      }
      throw error;
    }

    try {
      const adminResp = await this.rawRequest("GET", "/application/settings", {
        allowStatuses: [401, 403],
      });
      if (adminResp.status === 401) {
        if (!missingPermissions.includes("authentication")) {
          missingPermissions.push("authentication");
        }
      } else if (adminResp.status === 403) {
        if (!scopes.includes("admin_mode")) {
          missingPermissions.push("admin_mode");
        } else {
          missingPermissions.push("admin");
        }
      }
    } catch (error) {
      if (error instanceof ConnectorError && error.kind === "retryable") {
        return {
          reachable: false,
          error: { code: "system_unavailable" },
          version,
          missingPermissions,
          warnings: [...warnings, "no_response"],
          ...(credentialExpiresAt ? { credentialExpiresAt } : {}),
        };
      }
      throw error;
    }

    const details = {
      ...(version !== undefined ? { version } : {}),
      warnings,
      ...(credentialExpiresAt ? { credentialExpiresAt } : {}),
    };
    if (missingPermissions.length > 0) {
      return { ...details, reachable: true, missingPermissions, error: { code: "system_denied" } };
    }
    return { ...details, reachable: true, missingPermissions: [] };
  }

  async getTokenAccount(): Promise<ConnectorAccount & { readonly email?: string }> {
    const tokenUser = await this.getTokenUser();
    const email = tokenUser.email?.trim();
    return {
      externalId: String(tokenUser.id),
      login: tokenUser.username,
      ...(email ? { email } : {}),
    };
  }

  async listObjects(): Promise<readonly ExternalObject[]> {
    const tokenUser = await this.getTokenUser();

    const scope = this.allowedScope;
    const groups = scope.restricted
      ? await this.fetchScopedGroups([...new Set([...scope.groups, ...scope.groupTrees])])
      : await this.fetchAllPages("/groups?order_by=id&sort=asc", gitlabGroupSchema);

    const projects = scope.restricted
      ? await this.fetchScopedProjects(scope.projects)
      : await this.fetchAllPages("/projects?simple=true&order_by=id&sort=asc", gitlabProjectSchema);

    for (const root of scope.groupTrees) {
      const group = groups.find((candidate) => candidate.full_path === root);
      if (!group) continue;

      const descendants = await this.fetchAllPages(
        `/groups/${group.id}/descendant_groups?order_by=id&sort=asc`,
        gitlabGroupSchema,
      );
      for (const descendant of descendants) groups.push(descendant);

      if (scope.treeProjects) {
        const treeProjects = await this.fetchAllPages(
          `/groups/${group.id}/projects?simple=true&include_subgroups=true&with_shared=false&order_by=id&sort=asc`,
          gitlabProjectSchema,
        );
        for (const project of treeProjects) projects.push(project);
      }
    }

    const resources = new Map<string, ExternalObject>();
    for (const object of [
      ...groups.map((group) => this.mapGroupObject(group)),
      ...projects.map((project) => this.mapProjectObject(project)),
    ]) {
      if (isObjectAllowedByScope(object.externalId, scope)) {
        resources.set(object.externalId, object);
      }
    }

    const users = await this.fetchAllPages("/users?order_by=id&sort=asc", gitlabUserSchema);
    const bots = await this.fetchAllPages(
      "/users?exclude_humans=true&order_by=id&sort=asc",
      gitlabUserSchema,
    );
    const accounts = new Map(users.map((user) => [user.id, user]));
    for (const bot of bots) {
      accounts.set(bot.id, { ...(accounts.get(bot.id) ?? bot), bot: true });
    }

    return [
      ...resources.values(),
      ...Array.from(accounts.values(), (user) => this.mapUserObject(user, tokenUser.id)),
    ];
  }

  async listMembers(object: string): Promise<readonly ExternalMember[]> {
    const parsed = parseGitLabObject(object);
    if (!parsed) {
      throw new ConnectorError(
        "permanent",
        "group_missing",
        `Invalid GitLab object identifier "${object}"`,
      );
    }

    this.assertScopeAllowed(parsed.canonical);

    const resource = resourceCollection(parsed.kind);
    const encodedPath = encodeURIComponent(parsed.path);
    const members = await this.fetchAllPages(
      `/${resource}/${encodedPath}/members`,
      gitlabMemberSchema,
      { notFoundReason: "group_missing", objectLabel: parsed.canonical },
    );

    let visibleMembers = members;
    if (members.some((member) => isResourceTokenBotUsername(member.username))) {
      const tokens = await this.fetchAllPages(
        `/${resource}/${encodedPath}/access_tokens`,
        gitlabResourceAccessTokenSchema,
        { notFoundReason: "group_missing", objectLabel: parsed.canonical },
      );
      const activeBotUserIds = new Set(
        tokens.filter(isActiveAccessToken).map((token) => token.user_id),
      );
      visibleMembers = members.filter(
        (member) => !isResourceTokenBotUsername(member.username) || activeBotUserIds.has(member.id),
      );
    }

    return visibleMembers.map((member) => ({
      account: {
        externalId: String(member.id),
        login: member.username,
      },
      attrs: {
        level: formatGitLabAccessLevel(member.access_level),
        accessLevelCode: member.access_level,
        ...(member.expires_at ? { expiresAt: member.expires_at } : {}),
      },
    }));
  }

  async grant(
    account: ConnectorAccount,
    ref: GitLabExternalRef,
    options?: GrantOptions,
  ): Promise<MutationResult> {
    const parsedRef = this.parseRef(ref);
    const parsedObj = parseGitLabObject(parsedRef.object);
    if (!parsedObj) {
      throw new ConnectorError(
        "permanent",
        "group_missing",
        `Invalid GitLab object identifier "${parsedRef.object}"`,
      );
    }

    // Scope check runs before any network call so out-of-scope targets cause zero requests.
    this.assertScopeAllowed(parsedObj.canonical);
    assertNumericUserId(account.externalId);
    const selected = gitlabExternalRefSchema.shape.level.safeParse(
      options?.level ?? parsedRef.level,
    );
    if (!selected.success) {
      throw new ConnectorError("permanent", "unknown", "Invalid GitLab grant level");
    }
    const level = selected.data;
    const target = await this.assertAccountNotProtected(account);
    const targetBot = target.bot;

    const resource = resourceCollection(parsedObj.kind);
    const encodedPath = encodeURIComponent(parsedObj.path);
    const targetLevel = gitlabAccessLevelToNumber(level);
    const targetExpiresAt = formatGitLabExpiresAt(options?.expiresAt);

    const existingResp = await this.rawRequest(
      "GET",
      `/${resource}/${encodedPath}/members/${account.externalId}`,
      { allowStatuses: [404] },
    );

    if (existingResp.status === 200) {
      const existing = this.parseJson(
        existingResp.bodyText,
        gitlabMemberSchema,
        `GET /${resource}/.../members/${account.externalId}`,
      );
      const currentExpires = existing.expires_at ?? null;
      const desiredExpires = targetExpiresAt ?? null;
      if (existing.access_level === targetLevel && currentExpires === desiredExpires) {
        return { result: "already" };
      }

      const updateResp = await this.rawRequest(
        "PUT",
        `/${resource}/${encodedPath}/members/${account.externalId}`,
        {
          body: {
            access_level: targetLevel,
            expires_at: desiredExpires,
          },
          allowStatuses: [404],
          diagnoseOwner: { targetBot },
        },
      );
      if (updateResp.status === 404) {
        await this.throwMissingResourceOrAccount(resource, encodedPath, account.externalId);
      }
      return {
        result: "changed",
        details: {
          level,
          expiresAt: desiredExpires,
        },
      };
    }

    const createResp = await this.rawRequest("POST", `/${resource}/${encodedPath}/members`, {
      body: {
        user_id: Number(account.externalId),
        access_level: targetLevel,
        ...(targetExpiresAt !== undefined ? { expires_at: targetExpiresAt } : {}),
      },
      allowStatuses: [400, 404, 409],
    });

    if (createResp.status === 409) {
      const retryGet = await this.rawRequest(
        "GET",
        `/${resource}/${encodedPath}/members/${account.externalId}`,
      );
      const existing = this.parseJson(
        retryGet.bodyText,
        gitlabMemberSchema,
        `GET /${resource}/.../members/${account.externalId}`,
      );
      const currentExpires = existing.expires_at ?? null;
      const desiredExpires = targetExpiresAt ?? null;
      if (existing.access_level === targetLevel && currentExpires === desiredExpires) {
        return { result: "already" };
      }
      await this.rawRequest("PUT", `/${resource}/${encodedPath}/members/${account.externalId}`, {
        body: {
          access_level: targetLevel,
          expires_at: desiredExpires,
        },
        diagnoseOwner: { targetBot },
      });
      return {
        result: "changed",
        details: {
          level,
          expiresAt: desiredExpires,
        },
      };
    }

    if (createResp.status === 404 || createResp.status === 400) {
      await this.throwMissingResourceOrAccount(resource, encodedPath, account.externalId);
    }

    return {
      result: "changed",
      details: {
        level,
        expiresAt: targetExpiresAt ?? null,
      },
    };
  }

  async revoke(account: ConnectorAccount, ref: GitLabExternalRef): Promise<MutationResult> {
    const parsedRef = this.parseRef(ref);
    const parsedObj = parseGitLabObject(parsedRef.object);
    if (!parsedObj) {
      throw new ConnectorError(
        "permanent",
        "group_missing",
        `Invalid GitLab object identifier "${parsedRef.object}"`,
      );
    }

    this.assertScopeAllowed(parsedObj.canonical);
    assertNumericUserId(account.externalId);
    const target = await this.assertAccountNotProtected(account);

    const resource = resourceCollection(parsedObj.kind);
    const encodedPath = encodeURIComponent(parsedObj.path);
    const resolvedUsername = target.username ?? account.login;
    const tokenBotByName = isResourceTokenBotUsername(resolvedUsername);

    if (
      target.bot === true &&
      (tokenBotByName || this.connection.serviceCredentials?.enabled === true)
    ) {
      const tokens = await this.fetchResourceAccessTokensOrEmpty(resource, encodedPath);
      if (tokens === null) {
        return { result: "already" };
      }
      const botUserId = Number(account.externalId);
      const botTokens = tokens.filter((token) => token.user_id === botUserId);
      if (botTokens.length > 0 || tokenBotByName) {
        const activeTokens = botTokens.filter(isActiveAccessToken);
        if (activeTokens.length === 0) {
          return { result: "already" };
        }
        let revokedAny = false;
        for (const token of activeTokens) {
          const deleteResp = await this.rawRequest(
            "DELETE",
            `/${resource}/${encodedPath}/access_tokens/${token.id}`,
            { allowStatuses: [404] },
          );
          if (deleteResp.status !== 404) {
            revokedAny = true;
          }
        }
        return { result: revokedAny ? "changed" : "already" };
      }
    }

    const resp = await this.rawRequest(
      "DELETE",
      `/${resource}/${encodedPath}/members/${account.externalId}`,
      { allowStatuses: [404], diagnoseOwner: { targetBot: target.bot } },
    );

    if (resp.status === 404) {
      return { result: "already" };
    }
    return { result: "changed" };
  }

  async createServiceAccount(
    ref: GitLabExternalRef,
    options: CreateServiceAccountOptions,
  ): Promise<ServiceAccountResult> {
    const serviceCredentials = this.requireServiceCredentialsConfig();
    const parsedRef = this.parseRef(ref);
    const parsedObj = parseGitLabObject(parsedRef.object);
    if (!parsedObj) {
      throw new ConnectorError(
        "permanent",
        "group_missing",
        `Invalid GitLab object identifier "${parsedRef.object}"`,
      );
    }

    // All policy checks run before any network call so rejected targets cause zero requests.
    this.assertScopeAllowed(parsedObj.canonical);

    const name = options.name.trim();
    if (name.length === 0 || name.length > 255) {
      throw new ConnectorError(
        "permanent",
        "unknown",
        "GitLab service token name must be between 1 and 255 characters",
      );
    }

    const selected = gitlabExternalRefSchema.shape.level.safeParse(
      options.level ?? parsedRef.level,
    );
    if (!selected.success) {
      throw new ConnectorError("permanent", "unknown", "Invalid GitLab service token level");
    }
    const level = selected.data;
    if (gitlabAccessLevelToNumber(level) > gitlabAccessLevelToNumber(serviceCredentials.maxLevel)) {
      throw new ConnectorError(
        "permanent",
        "level_not_allowed",
        `GitLab service token level "${level}" exceeds configured maxLevel "${serviceCredentials.maxLevel}"`,
      );
    }

    const scopes = this.resolveServiceCredentialScopes(options.scopes, serviceCredentials);
    const targetExpiresAt = this.resolveServiceTokenExpiresAt(
      options.expiresAt,
      serviceCredentials.maxDays,
    );
    const description = options.description?.trim().slice(0, 255) || undefined;

    const resource = resourceCollection(parsedObj.kind);
    const encodedPath = encodeURIComponent(parsedObj.path);
    const existingTokens = await this.fetchAllPages(
      `/${resource}/${encodedPath}/access_tokens`,
      gitlabResourceAccessTokenSchema,
      { notFoundReason: "group_missing", objectLabel: parsedObj.canonical },
    );
    const existing = existingTokens.find(
      (token) => token.name === name && isActiveAccessToken(token),
    );
    if (existing) {
      const expiresAt = parseGitLabDate(existing.expires_at);
      if (!expiresAt) {
        throw new ConnectorError(
          "permanent",
          "unknown",
          `GitLab access token "${existing.id}" is missing a valid expires_at date`,
        );
      }
      const botUser = await this.fetchUserById(existing.user_id);
      return {
        result: "already",
        account: {
          externalId: String(existing.user_id),
          ...(botUser ? { login: botUser.username } : {}),
        },
        credentialId: String(existing.id),
        expiresAt,
      };
    }

    const createResp = await this.rawRequest("POST", `/${resource}/${encodedPath}/access_tokens`, {
      body: {
        name,
        scopes,
        access_level: gitlabAccessLevelToNumber(level),
        expires_at: targetExpiresAt,
        ...(description !== undefined ? { description } : {}),
      },
      allowStatuses: [404],
    });
    if (createResp.status === 404) {
      throw new ConnectorError(
        "permanent",
        "group_missing",
        `GitLab ${resource.slice(0, -1)} "${parsedObj.canonical}" not found`,
      );
    }

    // Never return the raw token from createServiceAccount; keep it only for redaction if parsing fails.
    const responseSecrets = extractResponseTokenSecret(createResp.bodyText);
    const created = this.parseJson(
      createResp.bodyText,
      gitlabCreatedAccessTokenSchema,
      `POST /${resource}/.../access_tokens`,
      responseSecrets,
    );
    const expiresAt = parseGitLabDate(created.expires_at);
    if (!expiresAt) {
      throw new ConnectorError(
        "permanent",
        "unknown",
        sanitizeText(
          `GitLab access token "${created.id}" response is missing a valid expires_at date`,
          this.token,
          responseSecrets,
        ),
      );
    }
    const botUser = await this.fetchUserById(created.user_id, responseSecrets);
    return {
      result: "changed",
      account: {
        externalId: String(created.user_id),
        ...(botUser ? { login: botUser.username } : {}),
      },
      credentialId: String(created.id),
      expiresAt,
    };
  }

  async rotateCredential(
    ref: GitLabExternalRef,
    account: ConnectorAccount,
    options?: RotateCredentialOptions,
  ): Promise<RotatedCredentialResult> {
    const serviceCredentials = this.requireServiceCredentialsConfig();
    const parsedRef = this.parseRef(ref);
    const parsedObj = parseGitLabObject(parsedRef.object);
    if (!parsedObj) {
      throw new ConnectorError(
        "permanent",
        "group_missing",
        `Invalid GitLab object identifier "${parsedRef.object}"`,
      );
    }

    this.assertScopeAllowed(parsedObj.canonical);
    assertNumericUserId(account.externalId);
    const targetExpiresAt = this.resolveServiceTokenExpiresAt(
      options?.expiresAt,
      serviceCredentials.maxDays,
    );

    const resource = resourceCollection(parsedObj.kind);
    const encodedPath = encodeURIComponent(parsedObj.path);
    const tokens = await this.fetchAllPages(
      `/${resource}/${encodedPath}/access_tokens`,
      gitlabResourceAccessTokenSchema,
      { notFoundReason: "group_missing", objectLabel: parsedObj.canonical },
    );
    const botUserId = Number(account.externalId);
    const active = tokens.find(
      (token) =>
        token.user_id === botUserId &&
        isActiveAccessToken(token) &&
        (options?.credentialId === undefined || String(token.id) === options.credentialId),
    );
    if (!active) {
      throw new ConnectorCredentialInactiveError(
        `No active GitLab access token for bot "${account.externalId}" on "${parsedObj.canonical}"`,
      );
    }

    const rotateResp = await this.rawRequest(
      "POST",
      `/${resource}/${encodedPath}/access_tokens/${active.id}/rotate`,
      {
        body: { expires_at: targetExpiresAt },
        allowStatuses: [404],
      },
    );
    if (rotateResp.status === 404) {
      throw new ConnectorCredentialInactiveError(
        `GitLab access token "${active.id}" on "${parsedObj.canonical}" is no longer active`,
      );
    }

    const responseSecrets = extractResponseTokenSecret(rotateResp.bodyText);
    const rotated = this.parseJson(
      rotateResp.bodyText,
      gitlabCreatedAccessTokenSchema,
      `POST /${resource}/.../access_tokens/${active.id}/rotate`,
      responseSecrets,
    );
    const expiresAt = parseGitLabDate(rotated.expires_at);
    if (!expiresAt || typeof rotated.token !== "string" || rotated.token.length === 0) {
      throw new ConnectorError(
        "permanent",
        "unknown",
        sanitizeText(
          `GitLab rotated access token "${rotated.id}" response is incomplete`,
          this.token,
          responseSecrets,
        ),
      );
    }
    return {
      credentialId: String(rotated.id),
      expiresAt,
      secret: rotated.token,
    };
  }

  async ensureAccount(person: ConnectorPerson): Promise<AccountResult> {
    if (this.connection.createAccounts === false) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "GitLab account creation is disabled in connection configuration",
      );
    }

    const oidcProvider = this.connection.oidcProvider;
    if (!oidcProvider) {
      throw new ConnectorError(
        "permanent",
        "unknown",
        "GitLab connection.oidcProvider is required for account creation",
      );
    }

    const login = person.login.trim();
    if (login.length === 0) {
      throw new ConnectorError("permanent", "unknown", "Person login is required");
    }

    // Check username prefix before any HTTP call so out-of-scope logins make zero requests.
    this.assertUsernameAllowed(login);

    const email = person.email?.trim();
    if (!email) {
      throw new ConnectorError(
        "permanent",
        "email_missing",
        `Person "${login}" has no email address`,
      );
    }

    const externUid = person.externUid?.trim();
    if (!externUid) {
      throw new ConnectorError(
        "retryable",
        "account_missing",
        `Person "${login}" has no active identity account yet`,
      );
    }

    const byIdentity = await this.findUserByIdentity(oidcProvider, externUid);
    if (byIdentity) {
      return {
        result: "already",
        account: { externalId: String(byIdentity.id), login: byIdentity.username },
      };
    }

    const byLogin = await this.findUserByLogin(login);
    if (byLogin) {
      return this.resolveExistingUserByLogin(byLogin, oidcProvider, externUid, email);
    }

    const randomPassword = generateRandomPassword();
    const createResp = await this.rawRequest("POST", "/users", {
      body: {
        username: login,
        name: person.fullName.trim() || login,
        email,
        password: randomPassword,
        skip_confirmation: true,
        provider: oidcProvider,
        extern_uid: externUid,
      },
      allowStatuses: [400, 409],
      extraSecrets: [randomPassword],
    });

    if (createResp.status === 409 || createResp.status === 400) {
      const concurrentByIdentity = await this.findUserByIdentity(oidcProvider, externUid);
      if (concurrentByIdentity) {
        return {
          result: "already",
          account: {
            externalId: String(concurrentByIdentity.id),
            login: concurrentByIdentity.username,
          },
        };
      }
      const concurrentByLogin = await this.findUserByLogin(login);
      if (concurrentByLogin) {
        return this.resolveExistingUserByLogin(concurrentByLogin, oidcProvider, externUid, email);
      }
      const detail = extractGitLabErrorDetail(createResp.bodyText, this.token, [randomPassword]);
      const reason: ConnectorErrorReason = createResp.status === 409 ? "email_mismatch" : "unknown";
      throw new ConnectorError(
        "permanent",
        reason,
        sanitizeText(
          `GitLab rejected user creation for "${login}"${detail ? `: ${detail}` : ""}`,
          this.token,
          [randomPassword],
        ),
      );
    }

    const created = this.parseJson(createResp.bodyText, gitlabUserSchema, "POST /users");
    return {
      result: "changed",
      account: { externalId: String(created.id), login: created.username },
    };
  }

  async disableAccount(account: ConnectorAccount): Promise<MutationResult> {
    assertNumericUserId(account.externalId);
    if (this.isProtectedAccount([account.externalId, account.login])) {
      this.throwProtectedAccount(account.login ?? account.externalId);
    }
    if (account.login !== undefined && !isResourceTokenBotUsername(account.login)) {
      this.assertUsernameAllowed(account.login.trim());
    }

    const userResp = await this.rawRequest("GET", `/users/${account.externalId}`, {
      allowStatuses: [404],
    });
    if (userResp.status === 404) {
      throw new ConnectorError(
        "permanent",
        "account_missing",
        `GitLab user "${account.externalId}" not found`,
      );
    }

    const user = this.parseJson(
      userResp.bodyText,
      gitlabUserSchema,
      `GET /users/${account.externalId}`,
    );
    await this.assertResolvedUserNotProtected(user);
    // Resource access token bots cannot sign in; revoking their tokens disables them.
    if (user.bot === true && isResourceTokenBotUsername(user.username)) {
      return { result: "already" };
    }
    this.assertUsernameAllowed(user.username);

    // Determine `already` before calling /block because GitLab's repeat-block response is undocumented.
    if (user.state === "blocked" || user.state === "ldap_blocked") {
      return { result: "already" };
    }

    const blockResp = await this.rawRequest("POST", `/users/${user.id}/block`, {
      allowStatuses: [404],
    });
    if (blockResp.status === 404) {
      throw new ConnectorError(
        "permanent",
        "account_missing",
        `GitLab user "${user.id}" not found`,
      );
    }
    return { result: "changed" };
  }

  async enableAccount(account: ConnectorAccount): Promise<MutationResult> {
    assertNumericUserId(account.externalId);
    if (this.isProtectedAccount([account.externalId, account.login])) {
      this.throwProtectedAccount(account.login ?? account.externalId);
    }
    if (account.login !== undefined && !isResourceTokenBotUsername(account.login)) {
      this.assertUsernameAllowed(account.login.trim());
    }

    const userResp = await this.rawRequest("GET", `/users/${account.externalId}`, {
      allowStatuses: [404],
    });
    if (userResp.status === 404) {
      throw new ConnectorError(
        "permanent",
        "account_missing",
        `GitLab user "${account.externalId}" not found`,
      );
    }

    const user = this.parseJson(
      userResp.bodyText,
      gitlabUserSchema,
      `GET /users/${account.externalId}`,
    );
    await this.assertResolvedUserNotProtected(user);
    // Resource access token bots cannot sign in; revoking their tokens disables them.
    if (user.bot === true && isResourceTokenBotUsername(user.username)) {
      return { result: "already" };
    }
    this.assertUsernameAllowed(user.username);

    if (user.state === "active") {
      return { result: "already" };
    }
    // Only a block made through the API is undone here; other states have their own owners.
    if (user.state === "ldap_blocked") {
      throw new ConnectorError(
        "permanent",
        "account_ldap_blocked",
        `GitLab user "${user.id}" is blocked by LDAP`,
      );
    }
    if (user.state === "banned") {
      throw new ConnectorError("permanent", "account_banned", `GitLab user "${user.id}" is banned`);
    }
    if (user.state !== "blocked") {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        `GitLab user "${user.id}" is in state "${user.state}" and cannot be unblocked`,
      );
    }

    const unblockResp = await this.rawRequest("POST", `/users/${user.id}/unblock`, {
      allowStatuses: [404],
    });
    if (unblockResp.status === 404) {
      throw new ConnectorError(
        "permanent",
        "account_missing",
        `GitLab user "${user.id}" not found`,
      );
    }
    return { result: "changed" };
  }

  private requireServiceCredentialsConfig(): GitLabServiceCredentialsConfig {
    const config = this.connection.serviceCredentials;
    if (config?.enabled !== true) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "GitLab service credentials are disabled in connection configuration",
      );
    }
    return config;
  }

  private resolveServiceCredentialScopes(
    requested: readonly string[] | undefined,
    config: GitLabServiceCredentialsConfig,
  ): string[] {
    const allowed = new Set<string>(config.scopes);
    const source = requested !== undefined ? requested : config.scopes;
    if (source.length === 0) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "GitLab service token requires at least one allowed scope",
      );
    }
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const rawScope of source) {
      const scope = rawScope.trim();
      if (!allowed.has(scope)) {
        throw new ConnectorError(
          "permanent",
          "system_denied",
          `GitLab service token scope "${scope}" is outside configured serviceCredentials.scopes`,
        );
      }
      if (!seen.has(scope)) {
        seen.add(scope);
        normalized.push(scope);
      }
    }
    return normalized;
  }

  private resolveServiceTokenExpiresAt(expiresAt: Date | undefined, maxDays: number): string {
    const nowMs = this.now();
    const now = new Date(nowMs);
    const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const minDateMs = todayUtcMs + DAY_MS;
    const maxDateMs = todayUtcMs + maxDays * DAY_MS;
    if (expiresAt === undefined) {
      return new Date(maxDateMs).toISOString().slice(0, 10);
    }
    if (Number.isNaN(expiresAt.getTime())) {
      throw new ConnectorError(
        "permanent",
        "unknown",
        "GitLab service token expiresAt is not a valid Date",
      );
    }
    if (expiresAt.getTime() <= nowMs) {
      throw new ConnectorError(
        "permanent",
        "unknown",
        "GitLab service token expiresAt must be in the future",
      );
    }
    const candidateMs = Date.UTC(
      expiresAt.getUTCFullYear(),
      expiresAt.getUTCMonth(),
      expiresAt.getUTCDate() + 1,
    );
    const clampedMs = Math.max(minDateMs, Math.min(candidateMs, maxDateMs));
    return new Date(clampedMs).toISOString().slice(0, 10);
  }

  private async fetchResourceAccessTokensOrEmpty(
    resource: "groups" | "projects",
    encodedPath: string,
  ): Promise<GitLabResourceAccessToken[] | null> {
    const items: GitLabResourceAccessToken[] = [];
    const listSchema = z.array(gitlabResourceAccessTokenSchema);
    let page = 1;
    while (true) {
      const resp = await this.rawRequest(
        "GET",
        `/${resource}/${encodedPath}/access_tokens?per_page=${this.perPage}&page=${page}`,
        { allowStatuses: [404] },
      );
      if (resp.status === 404) {
        return null;
      }
      const pageItems = this.parseJson(
        resp.bodyText,
        listSchema,
        `GET /${resource}/.../access_tokens`,
      );
      items.push(...pageItems);
      const hasNextHeader = resp.headers.has("x-next-page");
      if (hasNextHeader) {
        const nextRaw = resp.headers.get("x-next-page")?.trim() ?? "";
        if (nextRaw === "") {
          break;
        }
        const nextPage = Number(nextRaw);
        if (!Number.isInteger(nextPage) || nextPage <= page) {
          break;
        }
        page = nextPage;
      } else {
        if (pageItems.length < this.perPage) {
          break;
        }
        page += 1;
      }
    }
    return items;
  }

  private async fetchUserById(
    userId: number,
    extraSecrets: readonly string[] = [],
  ): Promise<GitLabUser | undefined> {
    const resp = await this.rawRequest("GET", `/users/${userId}`, {
      allowStatuses: [404],
      extraSecrets,
    });
    if (resp.status === 404) {
      return undefined;
    }
    return this.parseJson(resp.bodyText, gitlabUserSchema, `GET /users/${userId}`, extraSecrets);
  }

  private assertScopeAllowed(canonicalObject: string): void {
    if (!isObjectAllowedByScope(canonicalObject, this.allowedScope)) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        `GitLab target "${canonicalObject}" is outside configured connection scope`,
      );
    }
  }

  private assertUsernameAllowed(login: string): void {
    if (!isLoginAllowedByScope(login, this.connection.scope)) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        `GitLab username "${login}" is outside configured scope.usernamePrefix`,
      );
    }
  }

  private throwProtectedAccount(label: string): never {
    throw new ConnectorError(
      "permanent",
      "protected_account",
      `GitLab account "${label}" is protected`,
    );
  }

  private async assertAccountNotProtected(
    account: ConnectorAccount,
  ): Promise<{ readonly bot: boolean | undefined; readonly username?: string }> {
    const isRoot = (identifiers: readonly (string | undefined)[]) =>
      identifiers.some((id) => id?.trim().toLowerCase() === "root");
    if (isRoot([account.externalId, account.login])) {
      this.throwProtectedAccount(account.login ?? account.externalId);
    }
    const tokenUser = await this.getTokenUser();
    if (this.isTokenUserMatch(tokenUser, [account.externalId, account.login])) {
      this.throwProtectedAccount(account.login ?? account.externalId);
    }
    const userResp = await this.rawRequest("GET", `/users/${account.externalId}`, {
      allowStatuses: [404],
    });
    if (userResp.status === 200) {
      const user = this.parseJson(
        userResp.bodyText,
        gitlabUserSchema,
        `GET /users/${account.externalId}`,
      );
      const identifiers = [String(user.id), user.username, user.email ?? undefined];
      if (isRoot(identifiers) || this.isTokenUserMatch(tokenUser, identifiers)) {
        this.throwProtectedAccount(user.username);
      }
      return {
        bot: user.id === Number(account.externalId) ? user.bot : undefined,
        username: user.username,
      };
    }
    return { bot: undefined };
  }

  private async assertResolvedUserNotProtected(user: GitLabUser): Promise<void> {
    const identifiers = [String(user.id), user.username, user.email ?? undefined];
    if (this.isProtectedAccount(identifiers)) {
      this.throwProtectedAccount(user.username);
    }
    const tokenUser = await this.getTokenUser();
    if (this.isTokenUserMatch(tokenUser, identifiers)) {
      this.throwProtectedAccount(user.username);
    }
  }

  private isProtectedAccount(identifiers: readonly (string | undefined)[]): boolean {
    return identifiers.some((id) => {
      const normalized = id?.trim().toLowerCase();
      return normalized ? this.protectedAccounts.has(normalized) : false;
    });
  }

  private isTokenUserMatch(
    tokenUser: GitLabUser,
    identifiers: readonly (string | undefined)[],
  ): boolean {
    const tokenIdentifiers = new Set<string>();
    for (const candidate of [
      String(tokenUser.id),
      tokenUser.username,
      tokenUser.email ?? undefined,
    ]) {
      const normalized = candidate?.trim().toLowerCase();
      if (normalized) {
        tokenIdentifiers.add(normalized);
      }
    }
    return identifiers.some((id) => {
      const normalized = id?.trim().toLowerCase();
      return normalized ? tokenIdentifiers.has(normalized) : false;
    });
  }

  private getTokenUser(): Promise<GitLabUser> {
    if (this.tokenUserPromise) {
      return this.tokenUserPromise;
    }
    const promise = (async () => {
      const resp = await this.rawRequest("GET", "/user");
      return this.parseJson(resp.bodyText, gitlabUserSchema, "GET /user");
    })().catch((error) => {
      if (this.tokenUserPromise === promise) {
        this.tokenUserPromise = undefined;
      }
      throw error;
    });
    this.tokenUserPromise = promise;
    return promise;
  }

  private async findUserByIdentity(
    oidcProvider: string,
    externUid: string,
  ): Promise<GitLabUser | undefined> {
    const query = `extern_uid=${encodeURIComponent(externUid)}&provider=${encodeURIComponent(oidcProvider)}`;
    const resp = await this.rawRequest("GET", `/users?${query}`);
    const users = this.parseJson(resp.bodyText, z.array(gitlabUserSchema), "GET /users?extern_uid");
    return users.find((user) =>
      (user.identities ?? []).some(
        (identity) => identity.provider === oidcProvider && identity.extern_uid === externUid,
      ),
    );
  }

  private async findUserByLogin(login: string): Promise<GitLabUser | undefined> {
    const resp = await this.rawRequest("GET", `/users?username=${encodeURIComponent(login)}`);
    const users = this.parseJson(resp.bodyText, z.array(gitlabUserSchema), "GET /users?username");
    const lowerLogin = login.toLowerCase();
    return users.find((user) => user.username.toLowerCase() === lowerLogin);
  }

  private resolveExistingUserByLogin(
    user: GitLabUser,
    oidcProvider: string,
    externUid: string,
    email: string,
  ): AccountResult {
    const existingIdentity = (user.identities ?? []).find(
      (identity) => identity.provider === oidcProvider,
    );
    if (existingIdentity) {
      if (existingIdentity.extern_uid !== externUid) {
        throw new ConnectorError(
          "permanent",
          "unknown",
          `GitLab user "${user.username}" is already linked to a different "${oidcProvider}" identity`,
        );
      }
      return {
        result: "already",
        account: { externalId: String(user.id), login: user.username },
      };
    }

    const existingEmail = user.email?.trim().toLowerCase();
    if (!existingEmail || existingEmail !== email.toLowerCase()) {
      throw new ConnectorError(
        "permanent",
        "email_mismatch",
        `GitLab user "${user.username}" already exists with a different email`,
      );
    }

    return {
      result: "already",
      account: { externalId: String(user.id), login: user.username },
    };
  }

  private parseRef(ref: GitLabExternalRef): GitLabExternalRef {
    const parsed = gitlabExternalRefSchema.safeParse(ref);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "externalRef"}: ${issue.message}`)
        .join("; ");
      throw new ConnectorError("permanent", "unknown", `Invalid GitLab external_ref: ${issues}`);
    }
    return parsed.data;
  }

  private async throwMissingResourceOrAccount(
    resource: "groups" | "projects",
    encodedPath: string,
    userId: string,
  ): Promise<never> {
    const targetResp = await this.rawRequest("GET", `/${resource}/${encodedPath}`, {
      allowStatuses: [404],
    });
    if (targetResp.status === 404) {
      throw new ConnectorError(
        "permanent",
        "group_missing",
        `GitLab ${resource.slice(0, -1)} not found`,
      );
    }

    const userResp = await this.rawRequest("GET", `/users/${userId}`, {
      allowStatuses: [404],
    });
    if (userResp.status === 404) {
      throw new ConnectorError("permanent", "account_missing", `GitLab user "${userId}" not found`);
    }

    throw new ConnectorError(
      "permanent",
      "unknown",
      `GitLab rejected membership mutation for ${resource.slice(0, -1)} and user "${userId}"`,
    );
  }

  private async fetchScopedGroups(paths: readonly string[]): Promise<GitLabGroup[]> {
    const groups: GitLabGroup[] = [];
    for (const path of paths) {
      const resp = await this.rawRequest("GET", `/groups/${encodeURIComponent(path)}`, {
        allowStatuses: [404],
      });
      if (resp.status === 404) {
        continue;
      }
      groups.push(this.parseJson(resp.bodyText, gitlabGroupSchema, `GET /groups/${path}`));
    }
    return groups;
  }

  private async fetchScopedProjects(paths: readonly string[]): Promise<GitLabProject[]> {
    const projects: GitLabProject[] = [];
    for (const path of paths) {
      const resp = await this.rawRequest(
        "GET",
        `/projects/${encodeURIComponent(path)}?simple=true`,
        { allowStatuses: [404] },
      );
      if (resp.status === 404) {
        continue;
      }
      projects.push(this.parseJson(resp.bodyText, gitlabProjectSchema, `GET /projects/${path}`));
    }
    return projects;
  }

  private mapGroupObject(group: GitLabGroup): ExternalObject {
    return {
      kind: "group",
      externalId: `group:${group.full_path}`,
      name: group.name,
      attrs: {
        gitlabKind: "group",
        id: group.id,
        fullPath: group.full_path,
        ...(group.web_url ? { webUrl: group.web_url } : {}),
      },
    };
  }

  private mapProjectObject(project: GitLabProject): ExternalObject {
    return {
      kind: "group",
      externalId: `project:${project.path_with_namespace}`,
      name: project.name,
      attrs: {
        gitlabKind: "project",
        id: project.id,
        fullPath: project.path_with_namespace,
        ...(project.web_url ? { webUrl: project.web_url } : {}),
      },
    };
  }

  private mapUserObject(user: GitLabUser, tokenUserId: number): ExternalObject {
    const identities = user.identities ?? [];
    const externUid = extractExternUid(identities, this.connection.oidcProvider);
    return {
      kind: "account",
      externalId: String(user.id),
      name: user.username,
      attrs: {
        login: user.username,
        fullName: user.name,
        email: user.email ?? null,
        state: user.state,
        enabled: user.state === "active",
        identities,
        ...(user.bot === true ? { bot: true } : {}),
        ...(externUid !== undefined ? { externUid } : {}),
        ...(user.id === tokenUserId ? { tokenAccount: true } : {}),
      },
    };
  }

  private async fetchAllPages<TSchema extends z.ZodType>(
    basePath: string,
    itemSchema: TSchema,
    options: { notFoundReason?: ConnectorErrorReason; objectLabel?: string } = {},
  ): Promise<z.output<TSchema>[]> {
    const items: z.output<TSchema>[] = [];
    const listSchema = z.array(itemSchema);
    const sep = basePath.includes("?") ? "&" : "?";

    let page = 1;
    while (true) {
      const path = `${basePath}${sep}per_page=${this.perPage}&page=${page}`;
      const resp = await this.rawRequest("GET", path, {
        allowStatuses: options.notFoundReason ? [404] : [],
      });
      if (resp.status === 404 && options.notFoundReason) {
        throw new ConnectorError(
          "permanent",
          options.notFoundReason,
          `GitLab object "${options.objectLabel ?? basePath}" not found`,
        );
      }

      const pageItems = this.parseJson(resp.bodyText, listSchema, `GET ${basePath}`);
      items.push(...pageItems);

      const hasNextHeader = resp.headers.has("x-next-page");
      if (hasNextHeader) {
        const nextRaw = resp.headers.get("x-next-page")?.trim() ?? "";
        if (nextRaw === "") {
          break;
        }
        const nextPage = Number(nextRaw);
        if (!Number.isInteger(nextPage) || nextPage <= page) {
          break;
        }
        page = nextPage;
      } else {
        if (pageItems.length < this.perPage) {
          break;
        }
        page += 1;
      }
    }

    return items;
  }

  private parseJson<TSchema extends z.ZodType>(
    bodyText: string,
    schema: TSchema,
    label: string,
    extraSecrets: readonly string[] = [],
  ): z.output<TSchema> {
    let raw: unknown;
    try {
      raw = JSON.parse(bodyText);
    } catch {
      throw new ConnectorError(
        "permanent",
        "unknown",
        sanitizeText(`GitLab returned invalid JSON for ${label}`, this.token, extraSecrets),
      );
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new ConnectorError(
        "permanent",
        "unknown",
        sanitizeText(`GitLab response shape mismatch for ${label}`, this.token, extraSecrets),
      );
    }
    return parsed.data;
  }

  private async fetchCompleteGroupMembers(
    group: string,
  ): Promise<z.output<typeof gitlabMemberSchema>[]> {
    const path = `/groups/${group}/members?per_page=100&page=1`;
    const response = await this.rawRequest("GET", path);
    if (response.status !== 200) throw new Error("Invalid member list status");
    const members = this.parseJson(
      response.bodyText,
      z.array(gitlabMemberSchema),
      "GET group members",
    );
    if (
      !isCanonicalSinglePage(
        response.headers,
        members,
        new URL(`${this.baseUrl}/api/v4${path}`),
        group,
      )
    )
      throw new Error("Unverifiable member list");
    return members;
  }

  private async isLastRootGroupOwner(group: string, userId: string): Promise<boolean> {
    try {
      if (/^\d+$/.test(group)) {
        const response = await this.rawRequest("GET", `/groups/${group}`);
        const resolved = this.parseJson(
          response.bodyText,
          gitlabGroupSchema,
          `GET /groups/${group}`,
        );
        if (String(resolved.id) !== group || resolved.full_path.includes("/")) return false;
      }
      const members = await this.fetchCompleteGroupMembers(group);
      if (!members.some((member) => String(member.id) === userId && member.access_level === 50)) {
        return false;
      }
      for (const member of members) {
        if (String(member.id) === userId || member.access_level !== 50) continue;
        const response = await this.rawRequest("GET", `/users/${member.id}`);
        const user = this.parseJson(response.bodyText, gitlabUserSchema, `GET /users/${member.id}`);
        if (user.id !== member.id || user.bot !== true) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private async rawRequest(
    method: string,
    path: string,
    options: {
      body?: Record<string, unknown>;
      allowStatuses?: readonly number[];
      extraSecrets?: readonly string[];
      diagnoseOwner?: { targetBot: boolean | undefined };
    } = {},
  ): Promise<HttpResult> {
    const url = `${this.baseUrl}/api/v4${path}`;
    const headers: Record<string, string> = {
      "PRIVATE-TOKEN": this.token,
      Accept: "application/json",
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }

    const extraSecrets = options.extraSecrets ?? [];
    let response: Response;
    let bodyText: string;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel().catch(() => {});
        throw new ConnectorError(
          "permanent",
          "unknown",
          sanitizeText(
            `GitLab returned unexpected redirect (HTTP ${response.status} on ${method} ${path})`,
            this.token,
            extraSecrets,
          ),
        );
      }
      bodyText = await response.text();
    } catch (error) {
      if (error instanceof ConnectorError) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : "network error";
      throw new GitLabRetryableError(
        "system_unavailable",
        sanitizeText(
          `GitLab request failed (${method} ${path}): ${detail}`,
          this.token,
          extraSecrets,
        ),
      );
    }

    const allow = options.allowStatuses ?? [];
    if (response.ok || allow.includes(response.status)) {
      return {
        status: response.status,
        headers: response.headers,
        bodyText,
      };
    }

    if (response.status === 429) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), this.now());
      const suffix = retryAfterMs !== undefined ? `; retry after ${retryAfterMs}ms` : "";
      throw new GitLabRetryableError(
        "system_unavailable",
        sanitizeText(
          `GitLab rate limit exceeded (HTTP 429 on ${method} ${path}${suffix})`,
          this.token,
          extraSecrets,
        ),
        retryAfterMs,
      );
    }

    if (response.status >= 500) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), this.now());
      throw new GitLabRetryableError(
        "system_unavailable",
        sanitizeText(
          `GitLab server error (HTTP ${response.status} on ${method} ${path})`,
          this.token,
          extraSecrets,
        ),
        retryAfterMs,
      );
    }

    if (response.status === 401) {
      throw new GitLabSecretRejectedError("GitLab authentication failed (HTTP 401)");
    }

    if (response.status === 403) {
      const detail = extractGitLabErrorDetail(bodyText, this.token, extraSecrets);
      const groupMember = /^\/groups\/([\w.-]+)\/members\/(\d+)$/.exec(path);
      const lastOwner =
        (method === "PUT" || method === "DELETE") &&
        options.diagnoseOwner?.targetBot === false &&
        groupMember !== null &&
        (await this.isLastRootGroupOwner(groupMember[1] ?? "", groupMember[2] ?? ""));
      throw new ConnectorError(
        "permanent",
        lastOwner ? "last_group_owner" : "system_denied",
        sanitizeText(
          `GitLab denied operation (HTTP 403 on ${method} ${path})${detail ? `: ${detail}` : ""}`,
          this.token,
          extraSecrets,
        ),
      );
    }

    const detail = extractGitLabErrorDetail(bodyText, this.token, extraSecrets);
    throw new ConnectorError(
      "permanent",
      "unknown",
      sanitizeText(
        `GitLab API error (HTTP ${response.status} on ${method} ${path})${detail ? `: ${detail}` : ""}`,
        this.token,
        extraSecrets,
      ),
    );
  }
}

function extractGitLabErrorDetail(
  bodyText: string,
  token: string,
  extraSecrets: readonly string[],
): string | undefined {
  if (!bodyText) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (typeof parsed.message === "string") {
      return parsed.message;
    }
    if (typeof parsed.error === "string") {
      return parsed.error;
    }
    if (parsed.message !== undefined) {
      return JSON.stringify(parsed.message);
    }
  } catch {
    return sanitizeText(bodyText, token, extraSecrets).slice(0, 200);
  }
  return undefined;
}

export function createGitLabConnector(
  context: ConnectorContext,
  options?: GitLabConnectorOptions,
): GitLabConnector {
  return new GitLabConnector(context, options);
}
