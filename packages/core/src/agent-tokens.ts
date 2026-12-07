import { systemClock } from "@dopusk/config";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { Actor } from "./actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, auditedTransaction } from "./audit";
import { isUserBanned, requireAdmin } from "./auth";
import type { Clock } from "./clock";
import { AppError } from "./errors";
import { type RequestPrincipal, requireUser } from "./requests/common";

export const AGENT_SCOPES = ["mcp:read", "mcp:request", "mcp:approve", "mcp:drift"] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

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

export interface AgentCredentialStore {
  insert: (
    trx: Transaction<DB>,
    credential: AgentCredential & { authUserId: string; digest: string; createdAt: Date },
  ) => Promise<void>;
  revoke: (
    trx: Transaction<DB>,
    credentialId: string,
    now: Date,
  ) => Promise<AgentCredential | null>;
}

interface CredentialOptions {
  store: AgentCredentialStore;
  clock?: Clock;
}

const DAY_MS = 86_400_000;
const MAX_TTL_DAYS = 90;

const TOKEN_PATTERN = "dpsk_ag_[A-Za-z0-9_-]{43}";
const TOKEN = new RegExp(`^${TOKEN_PATTERN}$`);
const TOKEN_IN_TEXT = new RegExp(TOKEN_PATTERN, "g");

export function redactAgentTokens(text: string): string {
  return text.replace(TOKEN_IN_TEXT, "***");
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

export async function registerAgentCredential(
  db: DopuskDatabase,
  actor: Actor | null,
  input: { personId: number; token: string; scopes: readonly AgentScope[]; ttlDays: number },
  options: CredentialOptions,
): Promise<{ id: string; expiresAt: Date }> {
  const issuer = requireUser(actor);
  if (issuer.personId !== input.personId) {
    throw new AppError("forbidden", "You can only register credentials for yourself", {
      reason: "owner_required",
    });
  }
  const digest = await digestAgentToken(input.token);
  const scopes = [...new Set(input.scopes)];
  if (
    !digest ||
    !Number.isSafeInteger(input.personId) ||
    input.personId <= 0 ||
    !Number.isInteger(input.ttlDays) ||
    input.ttlDays < 1 ||
    input.ttlDays > MAX_TTL_DAYS ||
    scopes.length === 0 ||
    scopes.some((scope) => !AGENT_SCOPES.includes(scope))
  ) {
    throw new AppError("validation", "Invalid agent credential");
  }

  return auditedTransaction(db, { actor: issuer, clock: options.clock }, async (ctx) => {
    const personId = String(input.personId);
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

    const id = crypto.randomUUID();
    const expiresAt = new Date(now.getTime() + input.ttlDays * DAY_MS);
    await options.store.insert(ctx.trx, {
      id,
      personId: input.personId,
      authUserId: user.id,
      digest,
      scopes,
      createdAt: now,
      expiresAt,
    });
    const audit = await ctx.audit({
      action: AUDIT_ACTION.CLI_COMMAND_EXECUTED,
      objectType: AUDIT_OBJECT_TYPE.CLI,
      details: {
        command: "mcp register-token",
        credentialId: id,
        personId: input.personId,
        scopes,
        expiresAt: expiresAt.toISOString(),
      },
    });
    return { result: { id, expiresAt }, audit };
  });
}

export async function revokeAgentCredential(
  db: DopuskDatabase,
  actor: Actor | null,
  id: string,
  options: CredentialOptions,
): Promise<void> {
  const operator = requireAdmin(actor);
  await auditedTransaction(db, { actor: operator, clock: options.clock }, async (ctx) => {
    const credential = await options.store.revoke(ctx.trx, id, ctx.clock.now());
    if (!credential) {
      throw new AppError("not_found", "Credential not found");
    }
    const audit = await ctx.audit({
      action: AUDIT_ACTION.CLI_COMMAND_EXECUTED,
      objectType: AUDIT_OBJECT_TYPE.CLI,
      details: {
        command: "mcp revoke-token",
        credentialId: credential.id,
        personId: credential.personId,
        scopes: credential.scopes,
        expiresAt: credential.expiresAt.toISOString(),
      },
    });
    return { result: undefined, audit };
  });
}
