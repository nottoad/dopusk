import type { Server } from "bun";

interface GitLabStubIdentity {
  readonly provider: string;
  readonly extern_uid: string;
}

interface GitLabStubUser {
  id: number;
  username: string;
  name: string;
  state: "active" | "blocked" | "deactivated" | "ldap_blocked" | "banned";
  email: string | null;
  identities: GitLabStubIdentity[];
  bot?: boolean;
}

interface GitLabStubGroup {
  id: number;
  name: string;
  path: string;
  full_path: string;
  web_url?: string;
}

interface GitLabStubProject {
  id: number;
  name: string;
  path: string;
  path_with_namespace: string;
  web_url?: string;
}

interface GitLabStubMemberEntry {
  userId: number;
  level: number;
  expiresAt: string | null;
}

export interface GitLabStubAccessToken {
  id: number;
  userId: number;
  resourceKind: "group" | "project";
  resourceKey: string;
  name: string;
  description?: string;
  scopes: string[];
  accessLevel: number;
  expiresAt: string;
  active: boolean;
  revoked: boolean;
  createdAt: string;
  token: string;
}

interface GitLabStubFault {
  readonly method?: string;
  readonly pathPrefix?: string;
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

interface GitLabStubRequestRecord {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly body: unknown;
  // Wall-clock time the stub received the request.
  readonly receivedAt: number;
}

export interface GitLabStubOptions {
  readonly port?: number;
  readonly hostname?: string;
  readonly token?: string;
  readonly version?: string;
  readonly tokenScopes?: readonly string[];
  readonly tokenExpiresAt?: string | null;
  readonly tokenActive?: boolean;
  readonly tokenRevoked?: boolean;
  readonly adminModeEnabled?: boolean;
  readonly isAdmin?: boolean;
  readonly failOnPage?: number;
  readonly tokenUser?: GitLabStubUser;
  readonly users?: readonly GitLabStubUser[];
  readonly groups?: readonly GitLabStubGroup[];
  readonly projects?: readonly GitLabStubProject[];
  readonly groupMembers?: Readonly<Record<string, readonly GitLabStubMemberEntry[]>>;
  readonly inheritedGroupMembers?: Readonly<Record<string, readonly GitLabStubMemberEntry[]>>;
  readonly projectMembers?: Readonly<Record<string, readonly GitLabStubMemberEntry[]>>;
  readonly inheritedProjectMembers?: Readonly<Record<string, readonly GitLabStubMemberEntry[]>>;
  readonly accessTokens?: readonly GitLabStubAccessToken[];
}

interface GitLabStubState {
  token: string;
  version: string;
  tokenScopes: string[];
  tokenExpiresAt: string | null;
  tokenActive: boolean;
  tokenRevoked: boolean;
  adminModeEnabled: boolean;
  isAdmin: boolean;
  failOnPage?: number;
  tokenUser: GitLabStubUser;
  readonly users: Map<number, GitLabStubUser>;
  readonly groups: Map<string, GitLabStubGroup>;
  readonly projects: Map<string, GitLabStubProject>;
  readonly groupMembers: Map<string, Map<number, GitLabStubMemberEntry>>;
  readonly inheritedGroupMembers: Map<string, Map<number, GitLabStubMemberEntry>>;
  readonly projectMembers: Map<string, Map<number, GitLabStubMemberEntry>>;
  readonly inheritedProjectMembers: Map<string, Map<number, GitLabStubMemberEntry>>;
  readonly accessTokens: Map<number, GitLabStubAccessToken>;
}

export interface GitLabStub {
  readonly url: string;
  readonly port: number;
  readonly state: GitLabStubState;
  readonly requests: GitLabStubRequestRecord[];
  queueFault(fault: GitLabStubFault): void;
  clearRequests(): void;
  stop(): void;
}

const VALID_ACCESS_LEVELS = new Set([10, 20, 30, 40, 50]);
const RESOURCE_TOKEN_BOT_RE = /^(?:project|group)_\d+_bot_[a-z0-9]+$/i;

function formatAccessToken(token: GitLabStubAccessToken, includeSecret: boolean) {
  return {
    id: token.id,
    user_id: token.userId,
    name: token.name,
    ...(token.description !== undefined ? { description: token.description } : {}),
    scopes: token.scopes,
    access_level: token.accessLevel,
    expires_at: token.expiresAt,
    active: token.active,
    revoked: token.revoked,
    state: token.active && !token.revoked ? "active" : "revoked",
    created_at: token.createdAt,
    ...(includeSecret ? { token: token.token } : {}),
  };
}

function generateStubTokenSecret(tokenId: number): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `glpat-stub-${tokenId}-${Buffer.from(bytes).toString("hex")}`;
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Readonly<Record<string, string>> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...extraHeaders,
    },
  });
}

function paginate<T>(
  items: readonly T[],
  pageParam: string | null,
  perPageParam: string | null,
): { slice: T[]; headers: Record<string, string>; page: number } {
  const page = Math.max(1, Number.parseInt(pageParam ?? "1", 10) || 1);
  const perPage = Math.max(1, Math.min(100, Number.parseInt(perPageParam ?? "20", 10) || 20));
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const start = (page - 1) * perPage;
  const slice = items.slice(start, start + perPage);
  const nextPage = page < totalPages ? String(page + 1) : "";
  const prevPage = page > 1 ? String(page - 1) : "";

  return {
    page,
    slice,
    headers: {
      "x-page": String(page),
      "x-per-page": String(perPage),
      "x-total": String(total),
      "x-total-pages": String(totalPages),
      "x-next-page": nextPage,
      "x-prev-page": prevPage,
    },
  };
}

function formatMember(user: GitLabStubUser, entry: GitLabStubMemberEntry) {
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    state: user.state,
    access_level: entry.level,
    expires_at: entry.expiresAt,
  };
}

function findGroup(state: GitLabStubState, idOrPath: string): GitLabStubGroup | undefined {
  if (/^\d+$/.test(idOrPath)) {
    const idNum = Number(idOrPath);
    for (const group of state.groups.values()) {
      if (group.id === idNum) {
        return group;
      }
    }
    return undefined;
  }
  return state.groups.get(idOrPath);
}

function findProject(state: GitLabStubState, idOrPath: string): GitLabStubProject | undefined {
  if (/^\d+$/.test(idOrPath)) {
    const idNum = Number(idOrPath);
    for (const project of state.projects.values()) {
      if (project.id === idNum) {
        return project;
      }
    }
    return undefined;
  }
  return state.projects.get(idOrPath);
}

function seedMemberMap(
  source: Readonly<Record<string, readonly GitLabStubMemberEntry[]>> | undefined,
): Map<string, Map<number, GitLabStubMemberEntry>> {
  const result = new Map<string, Map<number, GitLabStubMemberEntry>>();
  for (const [key, entries] of Object.entries(source ?? {})) {
    const byUser = new Map<number, GitLabStubMemberEntry>();
    for (const entry of entries) {
      byUser.set(entry.userId, { ...entry });
    }
    result.set(key, byUser);
  }
  return result;
}

function createDefaultGitLabStubData(): Required<
  Pick<
    GitLabStubOptions,
    "users" | "groups" | "projects" | "groupMembers" | "inheritedGroupMembers" | "projectMembers"
  >
> {
  return {
    users: [
      {
        id: 101,
        username: "alice",
        name: "Alice Example",
        state: "active",
        email: "alice@example.com",
        identities: [{ provider: "openid_connect", extern_uid: "kc-sub-alice" }],
      },
      {
        id: 102,
        username: "bob",
        name: "Bob Example",
        state: "active",
        email: "bob@example.com",
        identities: [{ provider: "openid_connect", extern_uid: "kc-sub-bob" }],
      },
      {
        id: 103,
        username: "carol",
        name: "Carol Example",
        state: "active",
        email: "carol@example.com",
        identities: [{ provider: "openid_connect", extern_uid: "kc-sub-carol" }],
      },
    ],
    groups: [
      {
        id: 10,
        name: "Platform",
        path: "platform",
        full_path: "platform",
        web_url: "https://git.example.com/groups/platform",
      },
      {
        id: 11,
        name: "Platform Core",
        path: "core",
        full_path: "platform/core",
        web_url: "https://git.example.com/groups/platform/core",
      },
    ],
    projects: [
      {
        id: 20,
        name: "Service API",
        path: "api",
        path_with_namespace: "platform/api",
        web_url: "https://git.example.com/platform/api",
      },
    ],
    groupMembers: {
      "platform/core": [{ userId: 102, level: 30, expiresAt: null }],
    },
    inheritedGroupMembers: {
      "platform/core": [{ userId: 103, level: 40, expiresAt: null }],
    },
    projectMembers: {},
  };
}

const DEFAULT_STUB_TOKEN_USER: GitLabStubUser = {
  id: 9001,
  username: "dopusk-token-stub",
  name: "Dopusk Token Stub",
  state: "active",
  email: "dopusk-token-stub@example.com",
  identities: [],
};

export function createGitLabStub(options: GitLabStubOptions = {}): GitLabStub {
  const defaults = createDefaultGitLabStubData();
  const state: GitLabStubState = {
    token: options.token ?? "glpat-stub-token",
    version: options.version ?? "17.6.1-ee",
    tokenScopes: [...(options.tokenScopes ?? ["api", "admin_mode"])],
    tokenExpiresAt: options.tokenExpiresAt !== undefined ? options.tokenExpiresAt : "2027-06-01",
    tokenActive: options.tokenActive ?? true,
    tokenRevoked: options.tokenRevoked ?? false,
    adminModeEnabled: options.adminModeEnabled ?? false,
    isAdmin: options.isAdmin ?? true,
    failOnPage: options.failOnPage,
    tokenUser: options.tokenUser ? { ...options.tokenUser } : { ...DEFAULT_STUB_TOKEN_USER },
    users: new Map((options.users ?? defaults.users).map((u) => [u.id, { ...u }])),
    groups: new Map((options.groups ?? defaults.groups).map((g) => [g.full_path, { ...g }])),
    projects: new Map(
      (options.projects ?? defaults.projects).map((p) => [p.path_with_namespace, { ...p }]),
    ),
    groupMembers: seedMemberMap(options.groupMembers ?? defaults.groupMembers),
    inheritedGroupMembers: seedMemberMap(
      options.inheritedGroupMembers ?? defaults.inheritedGroupMembers,
    ),
    projectMembers: seedMemberMap(options.projectMembers ?? defaults.projectMembers),
    inheritedProjectMembers: seedMemberMap(options.inheritedProjectMembers),
    accessTokens: new Map(
      (options.accessTokens ?? []).map((token) => [
        token.id,
        { ...token, scopes: [...token.scopes] },
      ]),
    ),
  };

  const requests: GitLabStubRequestRecord[] = [];
  const faults: GitLabStubFault[] = [];

  const handleRequest = async (req: Request): Promise<Response> => {
    const parsedUrl = new URL(req.url);
    const pathname = parsedUrl.pathname;

    if (pathname === "/healthz") {
      return jsonResponse({ ok: true });
    }

    let parsedBody: unknown;
    if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
      const text = await req.text();
      if (text.length > 0) {
        try {
          parsedBody = JSON.parse(text);
        } catch {
          parsedBody = text;
        }
      }
    }

    requests.push({
      method: req.method,
      path: pathname,
      query: parsedUrl.search,
      body: parsedBody,
      receivedAt: Date.now(),
    });

    const faultIndex = faults.findIndex((fault) => {
      if (fault.method && fault.method !== req.method) {
        return false;
      }
      if (fault.pathPrefix && !pathname.startsWith(fault.pathPrefix)) {
        return false;
      }
      return true;
    });
    if (faultIndex !== -1) {
      const [fault] = faults.splice(faultIndex, 1);
      if (fault) {
        return jsonResponse(
          fault.body ?? { message: `Injected HTTP ${fault.status}` },
          fault.status,
          fault.headers,
        );
      }
    }

    const privateToken = req.headers.get("private-token");
    const authHeader = req.headers.get("authorization");
    const bearerToken = authHeader?.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length)
      : null;
    const providedToken = privateToken ?? bearerToken;

    if (
      !providedToken ||
      providedToken !== state.token ||
      !state.tokenActive ||
      state.tokenRevoked
    ) {
      return jsonResponse({ message: "401 Unauthorized" }, 401);
    }

    if (!pathname.startsWith("/api/v4")) {
      return jsonResponse({ message: "404 Not Found" }, 404);
    }

    const apiPath = pathname.slice("/api/v4".length);
    const segments = apiPath
      .split("/")
      .filter((seg) => seg.length > 0)
      .map(decodeURIComponent);

    const hasApiScope = state.tokenScopes.includes("api");
    const hasReadApi = hasApiScope || state.tokenScopes.includes("read_api");

    if (segments.length === 1 && segments[0] === "version" && req.method === "GET") {
      if (!hasReadApi) {
        return jsonResponse({ error: "insufficient_scope", message: "403 Forbidden" }, 403);
      }
      return jsonResponse({ version: state.version, revision: "stub" });
    }

    if (segments.length === 1 && segments[0] === "user" && req.method === "GET") {
      if (!hasReadApi) {
        return jsonResponse({ error: "insufficient_scope", message: "403 Forbidden" }, 403);
      }
      return jsonResponse(state.tokenUser);
    }

    if (
      segments.length === 2 &&
      segments[0] === "personal_access_tokens" &&
      segments[1] === "self" &&
      req.method === "GET"
    ) {
      if (!hasReadApi) {
        return jsonResponse({ error: "insufficient_scope", message: "403 Forbidden" }, 403);
      }
      return jsonResponse({
        id: 1,
        name: "dopusk-admin",
        revoked: state.tokenRevoked,
        created_at: "2026-01-01T00:00:00.000Z",
        scopes: state.tokenScopes,
        user_id: state.tokenUser.id,
        active: state.tokenActive,
        expires_at: state.tokenExpiresAt,
      });
    }

    if (
      segments.length === 2 &&
      segments[0] === "application" &&
      segments[1] === "settings" &&
      req.method === "GET"
    ) {
      if (!hasApiScope || !state.isAdmin) {
        return jsonResponse({ message: "403 Forbidden" }, 403);
      }
      if (state.adminModeEnabled && !state.tokenScopes.includes("admin_mode")) {
        return jsonResponse(
          { message: "403 Forbidden - Admin Mode is enabled and token lacks admin_mode scope" },
          403,
        );
      }
      return jsonResponse({ id: 1, admin_mode: state.adminModeEnabled });
    }

    const pageParam = parsedUrl.searchParams.get("page");
    const perPageParam = parsedUrl.searchParams.get("per_page");

    if (segments.length === 1 && segments[0] === "users" && req.method === "GET") {
      const usernameFilter = parsedUrl.searchParams.get("username")?.trim().toLowerCase();
      const externUidFilter = parsedUrl.searchParams.get("extern_uid")?.trim();
      const providerFilter = parsedUrl.searchParams.get("provider")?.trim();

      let filtered = [...state.users.values()].sort((a, b) => a.id - b.id);
      if (parsedUrl.searchParams.get("exclude_humans") === "true") {
        filtered = filtered.filter((user) => user.bot === true);
      }
      if (usernameFilter) {
        filtered = filtered.filter((user) => user.username.toLowerCase() === usernameFilter);
      }
      if (externUidFilter) {
        filtered = filtered.filter((user) =>
          user.identities.some(
            (identity) =>
              identity.extern_uid === externUidFilter &&
              (!providerFilter || identity.provider === providerFilter),
          ),
        );
      }
      const paged = paginate(filtered, pageParam, perPageParam);
      if (state.failOnPage === paged.page) {
        return jsonResponse({ message: "500 Internal Server Error" }, 500);
      }
      return jsonResponse(
        paged.slice.map(({ bot: _bot, ...user }) => user),
        200,
        paged.headers,
      );
    }

    if (segments.length === 1 && segments[0] === "users" && req.method === "POST") {
      if (!hasApiScope || !state.isAdmin) {
        return jsonResponse({ message: "403 Forbidden" }, 403);
      }
      if (state.adminModeEnabled && !state.tokenScopes.includes("admin_mode")) {
        return jsonResponse(
          { message: "403 Forbidden - Admin Mode is enabled and token lacks admin_mode scope" },
          403,
        );
      }

      const payload = (parsedBody && typeof parsedBody === "object" ? parsedBody : {}) as Record<
        string,
        unknown
      >;
      const username = typeof payload.username === "string" ? payload.username.trim() : "";
      const name = typeof payload.name === "string" ? payload.name.trim() : "";
      const email = typeof payload.email === "string" ? payload.email.trim() : "";
      const password = typeof payload.password === "string" ? payload.password : "";
      const forceRandomPassword = payload.force_random_password === true;
      const provider = typeof payload.provider === "string" ? payload.provider.trim() : "";
      const externUid = typeof payload.extern_uid === "string" ? payload.extern_uid.trim() : "";

      if (!username || !name || !email || (!password && !forceRandomPassword)) {
        return jsonResponse(
          { message: { base: ["username, name, email, and password are required"] } },
          400,
        );
      }
      if ((provider && !externUid) || (!provider && externUid)) {
        return jsonResponse(
          { message: { identities: ["provider and extern_uid must be provided together"] } },
          400,
        );
      }

      const lowerUsername = username.toLowerCase();
      const lowerEmail = email.toLowerCase();
      for (const existing of state.users.values()) {
        if (existing.username.toLowerCase() === lowerUsername) {
          return jsonResponse({ message: "Username has already been taken" }, 409);
        }
        if (existing.email && existing.email.toLowerCase() === lowerEmail) {
          return jsonResponse({ message: "Email has already been taken" }, 409);
        }
        if (
          provider &&
          externUid &&
          existing.identities.some(
            (identity) => identity.provider === provider && identity.extern_uid === externUid,
          )
        ) {
          return jsonResponse({ message: "Extern uid has already been taken" }, 409);
        }
      }

      const nextId = Math.max(100, ...state.users.keys()) + 1;
      const created: GitLabStubUser = {
        id: nextId,
        username,
        name,
        state: "active",
        email,
        identities: provider && externUid ? [{ provider, extern_uid: externUid }] : [],
      };
      state.users.set(created.id, created);
      return jsonResponse(created, 201);
    }

    if (
      segments.length === 3 &&
      segments[0] === "users" &&
      segments[2] === "block" &&
      req.method === "POST"
    ) {
      if (!hasApiScope || !state.isAdmin) {
        return jsonResponse({ message: "403 Forbidden" }, 403);
      }
      if (state.adminModeEnabled && !state.tokenScopes.includes("admin_mode")) {
        return jsonResponse(
          { message: "403 Forbidden - Admin Mode is enabled and token lacks admin_mode scope" },
          403,
        );
      }
      const userId = Number(segments[1]);
      const user = Number.isInteger(userId) ? state.users.get(userId) : undefined;
      if (!user) {
        return jsonResponse({ message: "404 User Not Found" }, 404);
      }
      user.state = "blocked";
      return jsonResponse(true, 201);
    }

    if (
      segments.length === 3 &&
      segments[0] === "users" &&
      segments[2] === "unblock" &&
      req.method === "POST"
    ) {
      if (!hasApiScope || !state.isAdmin) {
        return jsonResponse({ message: "403 Forbidden" }, 403);
      }
      if (state.adminModeEnabled && !state.tokenScopes.includes("admin_mode")) {
        return jsonResponse(
          { message: "403 Forbidden - Admin Mode is enabled and token lacks admin_mode scope" },
          403,
        );
      }
      const userId = Number(segments[1]);
      const user = Number.isInteger(userId) ? state.users.get(userId) : undefined;
      if (!user) {
        return jsonResponse({ message: "404 User Not Found" }, 404);
      }
      if (user.state !== "blocked") {
        return jsonResponse({ message: "403 Forbidden - The user cannot be unblocked" }, 403);
      }
      user.state = "active";
      return jsonResponse(true, 201);
    }

    if (segments.length === 2 && segments[0] === "users" && req.method === "GET") {
      const userId = Number(segments[1]);
      const user = Number.isInteger(userId) ? state.users.get(userId) : undefined;
      if (!user) {
        return jsonResponse({ message: "404 User Not Found" }, 404);
      }
      return jsonResponse(user);
    }

    if (segments.length === 1 && segments[0] === "groups" && req.method === "GET") {
      const sorted = [...state.groups.values()].sort((a, b) => a.id - b.id);
      const paged = paginate(sorted, pageParam, perPageParam);
      if (state.failOnPage === paged.page) {
        return jsonResponse({ message: "500 Internal Server Error" }, 500);
      }
      return jsonResponse(paged.slice, 200, paged.headers);
    }

    if (segments.length === 2 && segments[0] === "groups" && req.method === "GET") {
      const group = findGroup(state, segments[1] ?? "");
      if (!group) {
        return jsonResponse({ message: "404 Group Not Found" }, 404);
      }
      return jsonResponse(group);
    }

    if (segments[0] === "groups" && segments.length === 3 && req.method === "GET") {
      const group = findGroup(state, segments[1] ?? "");
      const collection = segments[2];
      if (group && collection === "descendant_groups") {
        const descendants = [...state.groups.values()].filter((candidate) =>
          candidate.full_path.startsWith(`${group.full_path}/`),
        );
        const paged = paginate(descendants, pageParam, perPageParam);
        return jsonResponse(paged.slice, 200, paged.headers);
      }
      if (group && collection === "projects") {
        const includeSubgroups = parsedUrl.searchParams.get("include_subgroups") === "true";
        const projects = [...state.projects.values()].filter((project) => {
          const namespace = project.path_with_namespace.slice(
            0,
            project.path_with_namespace.lastIndexOf("/"),
          );
          return (
            namespace === group.full_path ||
            (includeSubgroups && namespace.startsWith(`${group.full_path}/`))
          );
        });
        const paged = paginate(projects, pageParam, perPageParam);
        return jsonResponse(paged.slice, 200, paged.headers);
      }
    }

    if (segments.length === 1 && segments[0] === "projects" && req.method === "GET") {
      const sorted = [...state.projects.values()].sort((a, b) => a.id - b.id);
      const paged = paginate(sorted, pageParam, perPageParam);
      if (state.failOnPage === paged.page) {
        return jsonResponse({ message: "500 Internal Server Error" }, 500);
      }
      return jsonResponse(paged.slice, 200, paged.headers);
    }

    if (segments.length === 2 && segments[0] === "projects" && req.method === "GET") {
      const project = findProject(state, segments[1] ?? "");
      if (!project) {
        return jsonResponse({ message: "404 Project Not Found" }, 404);
      }
      return jsonResponse(project);
    }

    // Members endpoints: /groups/:id/members[/all|/:user_id] or /projects/:id/members[/all|/:user_id]
    if (
      (segments[0] === "groups" || segments[0] === "projects") &&
      segments[2] === "members" &&
      (segments.length === 3 || segments.length === 4)
    ) {
      const isGroup = segments[0] === "groups";
      const targetKey = isGroup
        ? findGroup(state, segments[1] ?? "")?.full_path
        : findProject(state, segments[1] ?? "")?.path_with_namespace;
      if (!targetKey) {
        return jsonResponse({ message: "404 Not found" }, 404);
      }

      const directMap = isGroup
        ? (state.groupMembers.get(targetKey) ?? new Map<number, GitLabStubMemberEntry>())
        : (state.projectMembers.get(targetKey) ?? new Map<number, GitLabStubMemberEntry>());
      const inheritedMap = isGroup
        ? (state.inheritedGroupMembers.get(targetKey) ?? new Map<number, GitLabStubMemberEntry>())
        : (state.inheritedProjectMembers.get(targetKey) ??
          new Map<number, GitLabStubMemberEntry>());

      if (segments.length === 3 && req.method === "GET") {
        const list = [...directMap.values()]
          .sort((a, b) => a.userId - b.userId)
          .flatMap((entry) => {
            const user = state.users.get(entry.userId);
            return user ? [formatMember(user, entry)] : [];
          });
        const paged = paginate(list, pageParam, perPageParam);
        if (state.failOnPage === paged.page) {
          return jsonResponse({ message: "500 Internal Server Error" }, 500);
        }
        return jsonResponse(paged.slice, 200, paged.headers);
      }

      if (segments.length === 4 && segments[3] === "all" && req.method === "GET") {
        const merged = new Map<number, GitLabStubMemberEntry>(inheritedMap);
        for (const [uid, entry] of directMap.entries()) {
          merged.set(uid, entry);
        }
        const list = [...merged.values()]
          .sort((a, b) => a.userId - b.userId)
          .flatMap((entry) => {
            const user = state.users.get(entry.userId);
            return user ? [formatMember(user, entry)] : [];
          });
        const paged = paginate(list, pageParam, perPageParam);
        if (state.failOnPage === paged.page) {
          return jsonResponse({ message: "500 Internal Server Error" }, 500);
        }
        return jsonResponse(paged.slice, 200, paged.headers);
      }

      if (segments.length === 3 && req.method === "POST") {
        if (!hasApiScope) {
          return jsonResponse({ error: "insufficient_scope", message: "403 Forbidden" }, 403);
        }
        const payload = (parsedBody && typeof parsedBody === "object" ? parsedBody : {}) as Record<
          string,
          unknown
        >;
        const userId = Number(payload.user_id);
        const level = Number(payload.access_level);
        const expiresAt = typeof payload.expires_at === "string" ? payload.expires_at : null;

        if (!Number.isInteger(userId) || !state.users.has(userId)) {
          return jsonResponse({ message: "404 User Not Found" }, 404);
        }
        if (!VALID_ACCESS_LEVELS.has(level)) {
          return jsonResponse({ message: { access_level: ["is invalid"] } }, 400);
        }
        if (directMap.has(userId)) {
          return jsonResponse({ message: "Member already exists" }, 409);
        }

        const entry: GitLabStubMemberEntry = { userId, level, expiresAt };
        directMap.set(userId, entry);
        if (isGroup) {
          state.groupMembers.set(targetKey, directMap);
        } else {
          state.projectMembers.set(targetKey, directMap);
        }
        const user = state.users.get(userId);
        return jsonResponse(user ? formatMember(user, entry) : entry, 201);
      }

      if (segments.length === 4) {
        const userId = Number(segments[3]);
        if (!Number.isInteger(userId)) {
          return jsonResponse({ message: "404 Not found" }, 404);
        }

        if (req.method === "GET") {
          const entry = directMap.get(userId);
          const user = state.users.get(userId);
          if (!entry || !user) {
            return jsonResponse({ message: "404 Not found" }, 404);
          }
          return jsonResponse(formatMember(user, entry));
        }

        if (req.method === "PUT") {
          if (!hasApiScope) {
            return jsonResponse({ error: "insufficient_scope", message: "403 Forbidden" }, 403);
          }
          const existing = directMap.get(userId);
          const user = state.users.get(userId);
          if (!existing || !user) {
            return jsonResponse({ message: "404 Not found" }, 404);
          }
          const payload = (
            parsedBody && typeof parsedBody === "object" ? parsedBody : {}
          ) as Record<string, unknown>;
          const level = Number(payload.access_level);
          if (!VALID_ACCESS_LEVELS.has(level)) {
            return jsonResponse({ message: { access_level: ["is invalid"] } }, 400);
          }
          const expiresAt =
            payload.expires_at === null || payload.expires_at === ""
              ? null
              : typeof payload.expires_at === "string"
                ? payload.expires_at
                : existing.expiresAt;

          const updated: GitLabStubMemberEntry = { userId, level, expiresAt };
          directMap.set(userId, updated);
          return jsonResponse(formatMember(user, updated));
        }

        if (req.method === "DELETE") {
          if (!hasApiScope) {
            return jsonResponse({ error: "insufficient_scope", message: "403 Forbidden" }, 403);
          }
          const targetUser = state.users.get(userId);
          if (targetUser?.bot === true && RESOURCE_TOKEN_BOT_RE.test(targetUser.username)) {
            return jsonResponse(
              { message: "403 Forbidden - Cannot remove project or group access token bot member" },
              403,
            );
          }
          if (!directMap.delete(userId)) {
            return jsonResponse({ message: "404 Not found" }, 404);
          }
          return new Response(null, { status: 204 });
        }
      }
    }

    // Resource access token endpoints:
    // /(groups|projects)/:id/access_tokens[/:token_id[/rotate]]
    if (
      (segments[0] === "groups" || segments[0] === "projects") &&
      segments[2] === "access_tokens" &&
      (segments.length === 3 || segments.length === 4 || segments.length === 5)
    ) {
      const isGroup = segments[0] === "groups";
      const resourceKind: "group" | "project" = isGroup ? "group" : "project";
      const targetGroup = isGroup ? findGroup(state, segments[1] ?? "") : undefined;
      const targetProject = !isGroup ? findProject(state, segments[1] ?? "") : undefined;
      const targetId = isGroup ? targetGroup?.id : targetProject?.id;
      const targetKey = isGroup ? targetGroup?.full_path : targetProject?.path_with_namespace;
      if (targetId === undefined || !targetKey) {
        return jsonResponse({ message: "404 Not found" }, 404);
      }

      if (segments.length === 3 && req.method === "GET") {
        if (!hasReadApi) {
          return jsonResponse({ error: "insufficient_scope", message: "403 Forbidden" }, 403);
        }
        const list = [...state.accessTokens.values()]
          .filter((token) => token.resourceKind === resourceKind && token.resourceKey === targetKey)
          .sort((a, b) => a.id - b.id)
          .map((token) => formatAccessToken(token, false));
        const paged = paginate(list, pageParam, perPageParam);
        if (state.failOnPage === paged.page) {
          return jsonResponse({ message: "500 Internal Server Error" }, 500);
        }
        return jsonResponse(paged.slice, 200, paged.headers);
      }

      if (segments.length === 3 && req.method === "POST") {
        if (!hasApiScope) {
          return jsonResponse({ error: "insufficient_scope", message: "403 Forbidden" }, 403);
        }
        const payload = (parsedBody && typeof parsedBody === "object" ? parsedBody : {}) as Record<
          string,
          unknown
        >;
        const name = typeof payload.name === "string" ? payload.name.trim() : "";
        const scopes = Array.isArray(payload.scopes)
          ? payload.scopes.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          : [];
        const accessLevel = Number(payload.access_level ?? 40);
        const expiresAt = typeof payload.expires_at === "string" ? payload.expires_at.trim() : "";
        const description =
          typeof payload.description === "string" ? payload.description.trim() : undefined;

        if (!name || scopes.length === 0 || !/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) {
          return jsonResponse(
            { message: "name, scopes, and YYYY-MM-DD expires_at are required" },
            400,
          );
        }
        if (!VALID_ACCESS_LEVELS.has(accessLevel)) {
          return jsonResponse({ message: { access_level: ["is invalid"] } }, 400);
        }

        const nextTokenId = Math.max(0, ...state.accessTokens.keys()) + 1;
        const nextUserId = Math.max(100, ...state.users.keys()) + 1;
        const botUsername = `${resourceKind}_${targetId}_bot_${nextTokenId.toString(16).padStart(8, "0")}`;
        const botUser: GitLabStubUser = {
          id: nextUserId,
          username: botUsername,
          name,
          state: "active",
          email: `${botUsername}@noreply.example.com`,
          identities: [],
          bot: true,
        };
        state.users.set(botUser.id, botUser);

        const directMap = isGroup
          ? (state.groupMembers.get(targetKey) ?? new Map<number, GitLabStubMemberEntry>())
          : (state.projectMembers.get(targetKey) ?? new Map<number, GitLabStubMemberEntry>());
        directMap.set(botUser.id, { userId: botUser.id, level: accessLevel, expiresAt });
        if (isGroup) {
          state.groupMembers.set(targetKey, directMap);
        } else {
          state.projectMembers.set(targetKey, directMap);
        }

        const created: GitLabStubAccessToken = {
          id: nextTokenId,
          userId: botUser.id,
          resourceKind,
          resourceKey: targetKey,
          name,
          ...(description ? { description } : {}),
          scopes,
          accessLevel,
          expiresAt,
          active: true,
          revoked: false,
          createdAt: new Date().toISOString(),
          token: generateStubTokenSecret(nextTokenId),
        };
        state.accessTokens.set(created.id, created);
        return jsonResponse(formatAccessToken(created, true), 201);
      }

      if (segments.length === 4 && req.method === "DELETE") {
        if (!hasApiScope) {
          return jsonResponse({ error: "insufficient_scope", message: "403 Forbidden" }, 403);
        }
        const tokenId = Number(segments[3]);
        const existing = Number.isInteger(tokenId) ? state.accessTokens.get(tokenId) : undefined;
        if (
          !existing ||
          existing.resourceKind !== resourceKind ||
          existing.resourceKey !== targetKey
        ) {
          return jsonResponse({ message: "404 Not found" }, 404);
        }
        // Real GitLab revokes the token while leaving the bot in members for up to 30 days.
        existing.active = false;
        existing.revoked = true;
        return new Response(null, { status: 204 });
      }

      if (segments.length === 5 && segments[4] === "rotate" && req.method === "POST") {
        if (!hasApiScope) {
          return jsonResponse({ error: "insufficient_scope", message: "403 Forbidden" }, 403);
        }
        const tokenId = Number(segments[3]);
        const existing = Number.isInteger(tokenId) ? state.accessTokens.get(tokenId) : undefined;
        if (
          !existing ||
          existing.resourceKind !== resourceKind ||
          existing.resourceKey !== targetKey
        ) {
          return jsonResponse({ message: "404 Not found" }, 404);
        }
        if (!existing.active || existing.revoked) {
          return jsonResponse({ message: "Token has already been revoked" }, 400);
        }
        const payload = (parsedBody && typeof parsedBody === "object" ? parsedBody : {}) as Record<
          string,
          unknown
        >;
        const requestedExpiry =
          typeof payload.expires_at === "string" ? payload.expires_at.trim() : "";
        const nextExpiresAt = /^\d{4}-\d{2}-\d{2}$/.test(requestedExpiry)
          ? requestedExpiry
          : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

        existing.active = false;
        existing.revoked = true;

        const nextTokenId = Math.max(0, ...state.accessTokens.keys()) + 1;
        const rotated: GitLabStubAccessToken = {
          id: nextTokenId,
          userId: existing.userId,
          resourceKind,
          resourceKey: targetKey,
          name: existing.name,
          ...(existing.description !== undefined ? { description: existing.description } : {}),
          scopes: [...existing.scopes],
          accessLevel: existing.accessLevel,
          expiresAt: nextExpiresAt,
          active: true,
          revoked: false,
          createdAt: new Date().toISOString(),
          token: generateStubTokenSecret(nextTokenId),
        };
        state.accessTokens.set(rotated.id, rotated);

        const directMap = isGroup
          ? state.groupMembers.get(targetKey)
          : state.projectMembers.get(targetKey);
        const memberEntry = directMap?.get(existing.userId);
        if (memberEntry) {
          memberEntry.expiresAt = nextExpiresAt;
        }
        return jsonResponse(formatAccessToken(rotated, true), 200);
      }
    }

    return jsonResponse({ message: "404 Not Found" }, 404);
  };

  const server: Server<unknown> = Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 0,
    fetch: handleRequest,
  });

  const port = server.port ?? 0;
  const host = server.hostname ?? "127.0.0.1";

  return {
    url: `http://${host}:${port}`,
    port,
    state,
    requests,
    queueFault(fault: GitLabStubFault): void {
      faults.push(fault);
    },
    clearRequests(): void {
      requests.length = 0;
    },
    stop(): void {
      void server.stop(true);
    },
  };
}
