import { systemClock } from "@dopusk/config";
import {
  type AdminAgentCredentialsListQuery,
  type AdminAgentCredentialsListResponse,
  AGENT_SCOPES,
  type AgentScope,
  type CreateAgentCredentialBody,
  type CreateAgentCredentialResponse,
  createAgentCredentialBodySchema,
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  type MyAgentCredentialsResponse,
  type RevokeAgentCredentialResponse,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import type { Actor } from "./actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, auditedTransaction } from "./audit";
import { isUserBanned, requireAdmin, type UserActor } from "./auth";
import type { Clock } from "./clock";
import { AppError } from "./errors";
import { type RequestPrincipal, requireUser, toPersonSummary } from "./requests/common";
import { readAgentsEnabled } from "./settings/read-key";

// Only an administrator may use drift tools, so only an administrator may hold the drift scope.
export function agentScopeAllowedForRole(scope: AgentScope, role: string): boolean {
  return scope !== "mcp:drift" || role === "admin";
}

export interface AgentIdentity {
  actor: Extract<RequestPrincipal, { kind: "agent" }>;
  scopes: readonly AgentScope[];
}

export interface AgentTokenRecord {
  id: string;
  personId: number;
  login: string;
  personStatus: string;
  role: string;
  banned: boolean;
  banExpires: Date | null;
  expiresAt: Date | number; // PostgreSQL represents infinite timestamps as numbers.
  revokedAt: Date | null;
  scopes: readonly string[];
}

export type AgentTokenLookup = (digest: string) => Promise<AgentTokenRecord | null>;

interface AgentCredential {
  id: string;
  personId: number;
  scopes: readonly AgentScope[];
  expiresAt: Date;
}

interface CredentialOwnerFilter {
  personId?: number;
}

export interface AgentCredentialStore {
  insert: (
    trx: Transaction<DB>,
    credential: AgentCredential & {
      authUserId: string;
      digest: string;
      createdAt: Date;
      label?: string | null;
    },
  ) => Promise<void>;
  // Resolves to null when no active credential matches, including one that is already revoked.
  revoke: (
    trx: Transaction<DB>,
    credentialId: string,
    now: Date,
    owner?: CredentialOwnerFilter,
  ) => Promise<AgentCredential | null>;
}

interface CredentialOptions {
  store: AgentCredentialStore;
  clock?: Clock;
  correlationId?: string;
  secretValues?: readonly string[];
}

const DAY_MS = 86_400_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_PATTERN = "dpsk_ag_[A-Za-z0-9_-]{43}";
const TOKEN = new RegExp(`^${TOKEN_PATTERN}$`);
const TOKEN_IN_TEXT = new RegExp(TOKEN_PATTERN, "g");

export function redactAgentTokens(text: string): string {
  return text.replace(TOKEN_IN_TEXT, "***");
}

function generateAgentToken(): string {
  const entropy = crypto.getRandomValues(new Uint8Array(32));
  return `dpsk_ag_${Buffer.from(entropy).toString("base64url")}`;
}

export async function digestAgentToken(token: string): Promise<string | null> {
  if (!TOKEN.test(token)) {
    return null;
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Buffer.from(digest).toString("hex");
}

export function createAgentAuthenticator(lookup: AgentTokenLookup, clock: Clock = systemClock) {
  return async (token: string): Promise<AgentIdentity | null> => {
    const digest = await digestAgentToken(token);
    if (digest === null) {
      return null;
    }

    const record = await lookup(digest);
    const now = clock.now();
    if (
      !record ||
      record.revokedAt !== null ||
      !(record.expiresAt instanceof Date && record.expiresAt.getTime() > now.getTime()) ||
      record.personStatus !== "active" ||
      !Number.isSafeInteger(record.personId) ||
      record.personId <= 0 ||
      (record.role !== "user" && record.role !== "admin") ||
      isUserBanned(record.banned, record.banExpires, now)
    ) {
      return null;
    }

    return {
      actor: {
        kind: "agent",
        agentId: record.id,
        login: record.login,
        personId: record.personId,
        role: record.role,
      },
      scopes: AGENT_SCOPES.filter((scope) => record.scopes.includes(scope)),
    };
  };
}

export async function issueAgentCredential(
  db: DopuskDatabase,
  actor: Actor | null,
  input: CreateAgentCredentialBody,
  options: CredentialOptions,
): Promise<CreateAgentCredentialResponse> {
  const issuer = requireUser(actor);
  const parsed = createAgentCredentialBodySchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError("validation", "Invalid agent credential", {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }
  const scopes = AGENT_SCOPES.filter((scope) => parsed.data.scopes.includes(scope));
  const token = generateAgentToken();
  const digest = await digestAgentToken(token);
  if (!digest) {
    throw new AppError("internal", "Agent token generation failed");
  }

  return auditedTransaction(
    db,
    {
      actor: issuer,
      clock: options.clock,
      correlationId: options.correlationId,
      secretValues: options.secretValues,
    },
    async (ctx) => {
      if (!(await readAgentsEnabled(ctx.trx))) {
        throw new AppError("forbidden", "Agent access is turned off in the settings", {
          reason: "agents_disabled",
        });
      }
      const personId = String(issuer.personId);
      const person = await ctx.trx
        .selectFrom("person")
        .select(["kind", "status"])
        .where("id", "=", personId)
        .forUpdate()
        .executeTakeFirst();
      const user = await ctx.trx
        .selectFrom("auth_user")
        .select(["id", "role", "banned", "ban_expires"])
        .where("id", "=", issuer.userId)
        .where("person_id", "=", personId)
        .forUpdate()
        .executeTakeFirst();
      const now = ctx.clock.now();
      if (
        person?.status !== "active" ||
        person.kind === "service" ||
        !user ||
        (user.role !== "user" && user.role !== "admin") ||
        isUserBanned(user.banned, user.ban_expires, now)
      ) {
        throw new AppError("forbidden", "The person must have an active user identity");
      }
      if (scopes.some((scope) => !agentScopeAllowedForRole(scope, user.role))) {
        throw new AppError("forbidden", "A scope goes beyond the role of the person", {
          reason: "scope_beyond_role",
        });
      }

      const id = crypto.randomUUID();
      const label = parsed.data.label;
      const expiresAt = new Date(now.getTime() + parsed.data.ttlDays * DAY_MS);
      await options.store.insert(ctx.trx, {
        id,
        personId: issuer.personId,
        authUserId: user.id,
        digest,
        scopes,
        createdAt: now,
        expiresAt,
        label: label ?? null,
      });
      const audit = await ctx.audit({
        action: AUDIT_ACTION.AGENT_CREDENTIAL_ISSUED,
        objectType: AUDIT_OBJECT_TYPE.AGENT_CREDENTIAL,
        details: {
          credentialId: id,
          personId: issuer.personId,
          ...(label !== undefined ? { label } : {}),
          scopes,
          expiresAt: expiresAt.toISOString(),
        },
      });
      return {
        result: {
          credential: {
            id,
            ...(label !== undefined ? { label } : {}),
            scopes,
            createdAt: now.toISOString(),
            expiresAt: expiresAt.toISOString(),
          },
          token,
        },
        audit,
      };
    },
  );
}

interface CredentialRow {
  id: string;
  label: string | null;
  scopes: string[];
  created_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
}

function toAgentCredential(row: CredentialRow) {
  return {
    id: row.id,
    ...(row.label !== null ? { label: row.label } : {}),
    scopes: AGENT_SCOPES.filter((scope) => row.scopes.includes(scope)),
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    ...(row.revoked_at !== null ? { revokedAt: row.revoked_at.toISOString() } : {}),
  };
}

export async function listMyAgentCredentials(
  db: DopuskDatabase,
  actor: Actor | null,
): Promise<MyAgentCredentialsResponse> {
  const owner = requireUser(actor);
  const rows = await db
    .selectFrom("agent_token")
    .select(["id", "label", "scopes", "created_at", "expires_at", "revoked_at"])
    .where("person_id", "=", String(owner.personId))
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .execute();
  return { items: rows.map(toAgentCredential) };
}

interface CredentialCursor {
  createdAt: string;
  id: string;
}

function invalidCursor(): AppError {
  return new AppError("validation", "Invalid pagination cursor", {
    issues: [{ path: "cursor", message: "Invalid pagination cursor" }],
  });
}

function decodeCursor(raw: string): CredentialCursor & { createdAtDate: Date } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("createdAt" in parsed) ||
    !("id" in parsed) ||
    typeof parsed.createdAt !== "string" ||
    typeof parsed.id !== "string" ||
    !UUID.test(parsed.id)
  ) {
    throw invalidCursor();
  }
  const createdAtDate = new Date(parsed.createdAt);
  if (Number.isNaN(createdAtDate.getTime())) {
    throw invalidCursor();
  }
  return { createdAt: parsed.createdAt, id: parsed.id, createdAtDate };
}

export async function listAdminAgentCredentials(
  db: DopuskDatabase,
  actor: Actor | null,
  query: AdminAgentCredentialsListQuery,
): Promise<AdminAgentCredentialsListResponse> {
  requireAdmin(actor);
  const limit = Math.min(Math.max(1, query.limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT);
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

  let builder = db
    .selectFrom("agent_token")
    .innerJoin("person", "person.id", "agent_token.person_id")
    .select([
      "agent_token.id",
      "agent_token.label",
      "agent_token.scopes",
      "agent_token.created_at",
      "agent_token.expires_at",
      "agent_token.revoked_at",
      "person.id as person_id",
      "person.login",
      "person.full_name",
      "person.kind",
      "person.status",
      "person.title",
      "person.team",
    ]);
  if (cursor) {
    builder = builder.where(
      sql<boolean>`(agent_token.created_at, agent_token.id) < (${cursor.createdAtDate}::timestamptz, ${cursor.id}::uuid)`,
    );
  }
  const rows = await builder
    .orderBy("agent_token.created_at", "desc")
    .orderBy("agent_token.id", "desc")
    .limit(limit + 1)
    .execute();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page.at(-1);
  return {
    items: page.map((row) => ({
      ...toAgentCredential(row),
      person: toPersonSummary({
        id: row.person_id,
        login: row.login,
        full_name: row.full_name,
        kind: row.kind,
        status: row.status,
        title: row.title,
        team: row.team,
      }),
    })),
    nextCursor:
      hasMore && last
        ? Buffer.from(
            JSON.stringify({ createdAt: last.created_at.toISOString(), id: last.id }),
            "utf8",
          ).toString("base64url")
        : null,
  };
}

async function revokeCredential(
  db: DopuskDatabase,
  operator: UserActor,
  id: string,
  owner: CredentialOwnerFilter,
  options: CredentialOptions,
): Promise<RevokeAgentCredentialResponse> {
  return auditedTransaction(
    db,
    {
      actor: operator,
      clock: options.clock,
      correlationId: options.correlationId,
      secretValues: options.secretValues,
    },
    async (ctx) => {
      const credential = await options.store.revoke(ctx.trx, id, ctx.clock.now(), owner);
      if (!credential) {
        throw new AppError("not_found", "Credential not found");
      }
      const audit = await ctx.audit({
        action: AUDIT_ACTION.AGENT_CREDENTIAL_REVOKED,
        objectType: AUDIT_OBJECT_TYPE.AGENT_CREDENTIAL,
        details: {
          credentialId: credential.id,
          personId: credential.personId,
          scopes: credential.scopes,
          expiresAt: credential.expiresAt.toISOString(),
        },
      });
      return { result: { revoked: true as const }, audit };
    },
  );
}

// A credential of another person is reported as missing so its existence stays hidden.
export async function revokeMyAgentCredential(
  db: DopuskDatabase,
  actor: Actor | null,
  id: string,
  options: CredentialOptions,
): Promise<RevokeAgentCredentialResponse> {
  const owner = requireUser(actor);
  return revokeCredential(db, owner, id, { personId: owner.personId }, options);
}

export async function revokeAgentCredentialAsAdmin(
  db: DopuskDatabase,
  actor: Actor | null,
  id: string,
  options: CredentialOptions,
): Promise<RevokeAgentCredentialResponse> {
  return revokeCredential(db, requireAdmin(actor), id, {}, options);
}
