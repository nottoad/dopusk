import { systemClock } from "@dopusk/config";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import type { Actor } from "./actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditLogger,
  audit,
  auditedTransaction,
  discardTransactionAuditLogs,
  flushTransactionAuditLogs,
} from "./audit";
import { isUserBanned, normalizeEmail } from "./auth";
import type { Clock } from "./clock";
import { AppError } from "./errors";
import { supportedLocale } from "./locale";

export const ADMIN_LOGIN_LINK_DEFAULT_TTL_MINUTES = 10;
export const ADMIN_LOGIN_LINK_MIN_TTL_MINUTES = 1;
export const ADMIN_LOGIN_LINK_MAX_TTL_MINUTES = 60;

const MINUTE_MS = 60_000;
const TOKEN_BYTES = 32;
const TOKEN_PREFIX = "dpsk_ll_";
const TOKEN_PATTERN = "dpsk_ll_[A-Za-z0-9_-]{43}";
const TOKEN_RE = new RegExp(`^${TOKEN_PATTERN}$`);
const TOKEN_IN_TEXT_RE = new RegExp(TOKEN_PATTERN, "g");
const IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const IPV6_GROUP_RE = /^[0-9a-fA-F]{1,4}$/;
const IPV6_ZONE_RE = /^[A-Za-z0-9._-]+$/;
const MAX_USER_AGENT_LENGTH = 512;
const MAX_RELINK_RETRIES = 2;

class PersonRelinkRetryError extends Error {}

const CLI_SYSTEM_ACTOR: Actor = { kind: "system", login: "cli" };
const AUTH_SYSTEM_ACTOR: Actor = { kind: "system", login: "auth" };

export interface IssueAdminLoginLinkParams {
  target: string;
  ttlMinutes?: number;
  createdBy?: string;
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

export interface IssueAdminLoginLinkResult {
  id: string;
  token: string;
  userId: string;
  personId: number;
  email: string;
  login: string;
  expiresAt: Date;
  ttlMinutes: number;
}

export interface RedeemAdminLoginLinkParams {
  token: string;
  sessionLifetimeMs: number;
  ipAddress?: string | null;
  userAgent?: string | null;
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

export interface RedeemAdminLoginLinkResult {
  linkId: string;
  sessionId: string;
  sessionToken: string;
  expiresAt: Date;
  userId: string;
  personId: number;
  email: string;
  login: string;
}

function generateRandomBase64Url(byteLength = TOKEN_BYTES): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}

export function redactAdminLoginTokens(text: string): string {
  return text.replace(TOKEN_IN_TEXT_RE, "***");
}

export async function digestAdminLoginToken(token: string): Promise<string | null> {
  if (!TOKEN_RE.test(token)) {
    return null;
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Buffer.from(digest).toString("hex");
}

function parseIpv4Octets(input: string): [number, number, number, number] | null {
  const parts = input.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET_RE.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  const [a, b, c, d] = octets;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

function parseIpv6Groups(input: string): number[] | null {
  if (!input.includes(":")) return null;
  const zoneIdx = input.indexOf("%");
  const raw = zoneIdx === -1 ? input : input.slice(0, zoneIdx);
  if (zoneIdx !== -1 && !IPV6_ZONE_RE.test(input.slice(zoneIdx + 1))) {
    return null;
  }

  const doubleColonParts = raw.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? "";
      if (allowIpv4Tail && i === tokens.length - 1 && token.includes(".")) {
        const octets = parseIpv4Octets(token);
        if (!octets) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
        continue;
      }
      if (!IPV6_GROUP_RE.test(token)) return null;
      groups.push(Number.parseInt(token, 16));
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0] ?? "", true);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0] ?? "", false);
  const right = parseSide(doubleColonParts[1] ?? "", true);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function formatCanonicalIpv6(groups: readonly number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < groups.length; i += 1) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(":");
  }
  const head = groups
    .slice(0, bestStart)
    .map((g) => g.toString(16))
    .join(":");
  const tail = groups
    .slice(bestStart + bestLen)
    .map((g) => g.toString(16))
    .join(":");
  return `${head}::${tail}`;
}

function sanitizeIpAddress(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return undefined;

  const v4 = parseIpv4Octets(trimmed);
  if (v4) {
    return `${v4[0]}.${v4[1]}.${v4[2]}.${v4[3]}`;
  }

  const v6 = parseIpv6Groups(trimmed);
  if (!v6) return undefined;

  // Normalize IPv4-mapped IPv6 (::ffff:a.b.c.d) to canonical IPv4.
  if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff) {
    const g6 = v6[6] ?? 0;
    const g7 = v6[7] ?? 0;
    return `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
  }

  return formatCanonicalIpv6(v6);
}

function sanitizeUserAgent(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = redactAdminLoginTokens(value)
    .replace(/[\r\n\0]+/g, " ")
    .trim()
    .slice(0, MAX_USER_AGENT_LENGTH);
  return cleaned.length > 0 ? cleaned : undefined;
}

async function lockTargetUserAndPerson(
  trx: Transaction<DB>,
  rawTarget: string,
): Promise<{
  user: {
    id: string;
    email: string;
    role: string;
    banned: boolean;
    ban_expires: Date | null;
    person_id: string | null;
    locale: string;
  } | null;
  person: {
    id: string;
    login: string;
    status: string;
    merged_into: string | null;
  } | null;
}> {
  const normalizedEmail = normalizeEmail(rawTarget);
  let candidateUserId: string | undefined;
  let candidatePersonId: string | null = null;

  if (normalizedEmail.length > 0) {
    const byEmail = await trx
      .selectFrom("auth_user")
      .select(["id", "person_id"])
      .where("email", "=", normalizedEmail)
      .executeTakeFirst();
    if (byEmail) {
      candidateUserId = byEmail.id;
      candidatePersonId = byEmail.person_id;
    }
  }

  if (!candidateUserId) {
    const byLogin = await trx
      .selectFrom("person")
      .innerJoin("auth_user", "auth_user.person_id", "person.id")
      .select(["auth_user.id as user_id", "person.id as person_id"])
      .where("person.login", "=", rawTarget)
      .executeTakeFirst();
    if (byLogin) {
      candidateUserId = byLogin.user_id;
      candidatePersonId = byLogin.person_id;
    }
  }

  if (!candidateUserId) {
    return { user: null, person: null };
  }

  // Acquire locks in canonical order: person (FOR NO KEY UPDATE) -> auth_user (FOR UPDATE).
  let lockedPerson =
    candidatePersonId !== null
      ? await trx
          .selectFrom("person")
          .select(["id", "login", "status", "merged_into"])
          .where("id", "=", candidatePersonId)
          .forNoKeyUpdate()
          .executeTakeFirst()
      : undefined;

  const lockedUser = await trx
    .selectFrom("auth_user")
    .select(["id", "email", "role", "banned", "ban_expires", "person_id", "locale"])
    .where("id", "=", candidateUserId)
    .forUpdate()
    .executeTakeFirst();

  if (!lockedUser) {
    return { user: null, person: null };
  }

  if (lockedUser.person_id !== candidatePersonId) {
    lockedPerson =
      lockedUser.person_id !== null
        ? await trx
            .selectFrom("person")
            .select(["id", "login", "status", "merged_into"])
            .where("id", "=", lockedUser.person_id)
            .forNoKeyUpdate()
            .executeTakeFirst()
        : undefined;
  }

  return {
    user: lockedUser,
    person: lockedPerson ?? null,
  };
}

export async function issueAdminLoginLink(
  db: DopuskDatabase,
  params: IssueAdminLoginLinkParams,
): Promise<IssueAdminLoginLinkResult> {
  const target = params.target.trim();
  if (target.length === 0 || target.includes("\0")) {
    throw new AppError("validation", "Administrator email or login is required", {
      issues: [{ path: "target", message: "Administrator email or login is required" }],
    });
  }

  const ttlMinutes = params.ttlMinutes ?? ADMIN_LOGIN_LINK_DEFAULT_TTL_MINUTES;
  if (
    !Number.isInteger(ttlMinutes) ||
    ttlMinutes < ADMIN_LOGIN_LINK_MIN_TTL_MINUTES ||
    ttlMinutes > ADMIN_LOGIN_LINK_MAX_TTL_MINUTES
  ) {
    throw new AppError(
      "validation",
      `TTL must be an integer between ${ADMIN_LOGIN_LINK_MIN_TTL_MINUTES} and ${ADMIN_LOGIN_LINK_MAX_TTL_MINUTES} minutes`,
      {
        issues: [
          {
            path: "ttlMinutes",
            message: `Must be an integer between ${ADMIN_LOGIN_LINK_MIN_TTL_MINUTES} and ${ADMIN_LOGIN_LINK_MAX_TTL_MINUTES}`,
          },
        ],
      },
    );
  }

  const createdBy = (params.createdBy ?? "cli").trim();
  if (createdBy.length === 0 || createdBy.includes("\0")) {
    throw new AppError("validation", "createdBy must not be empty", {
      issues: [{ path: "createdBy", message: "Issuer identifier is required" }],
    });
  }

  const clock = params.clock ?? systemClock;
  const now = clock.now();
  const token = `${TOKEN_PREFIX}${generateRandomBase64Url()}`;
  const tokenHash = await digestAdminLoginToken(token);
  if (!tokenHash) {
    throw new AppError("internal", "Failed to hash generated login link token");
  }
  const secretValues = [...(params.secretValues ?? []), token];

  return auditedTransaction(
    db,
    {
      actor: CLI_SYSTEM_ACTOR,
      clock,
      correlationId: params.correlationId,
      logger: params.logger,
      secretValues,
    },
    async ({ trx, audit: record }) => {
      const { user, person } = await lockTargetUserAndPerson(trx, target);
      if (!user) {
        throw new AppError("not_found", `Administrator "${target}" not found`);
      }
      if (user.role !== "admin") {
        throw new AppError("forbidden", "Target user is not an administrator", {
          reason: "admin_required",
        });
      }
      if (isUserBanned(user.banned, user.ban_expires, now)) {
        throw new AppError("forbidden", "Target administrator sign-in is blocked", {
          reason: "sign_in_blocked",
        });
      }
      if (person?.status !== "active" || person.merged_into !== null) {
        throw new AppError("forbidden", "Target administrator account is disabled", {
          reason: "person_disabled",
        });
      }

      // Invalidate any prior unused links for this administrator so stale URLs cannot linger.
      await trx
        .updateTable("admin_login_token")
        .set({ used_at: sql`GREATEST(created_at, ${now})` })
        .where("user_id", "=", user.id)
        .where("used_at", "is", null)
        .execute();

      const id = crypto.randomUUID();
      const expiresAt = new Date(now.getTime() + ttlMinutes * MINUTE_MS);
      const personId = Number(person.id);

      await trx
        .insertInto("admin_login_token")
        .values({
          id,
          user_id: user.id,
          token_hash: tokenHash,
          created_at: now,
          expires_at: expiresAt,
          used_at: null,
          created_by: createdBy,
        })
        .execute();

      const issuedReceipt = await record({
        action: AUDIT_ACTION.ADMIN_LOGIN_LINK_ISSUED,
        objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
        details: {
          linkId: id,
          userId: user.id,
          personId,
          targetLogin: person.login,
          userEmail: user.email,
          expiresAt: expiresAt.toISOString(),
          ttlMinutes,
          createdBy,
        },
      });

      const cliReceipt = await record({
        action: AUDIT_ACTION.CLI_COMMAND_EXECUTED,
        objectType: AUDIT_OBJECT_TYPE.CLI,
        details: {
          command: "admin login-link",
          linkId: id,
          userId: user.id,
          personId,
          targetLogin: person.login,
          expiresAt: expiresAt.toISOString(),
          ttlMinutes,
        },
      });

      return {
        result: {
          id,
          token,
          userId: user.id,
          personId,
          email: user.email,
          login: person.login,
          expiresAt,
          ttlMinutes,
        },
        audits: [issuedReceipt, cliReceipt] as const,
      };
    },
  );
}

type RedeemOutcome =
  | { ok: true; value: RedeemAdminLoginLinkResult }
  | { ok: false; error: AppError };

export async function redeemAdminLoginLink(
  db: DopuskDatabase,
  params: RedeemAdminLoginLinkParams,
): Promise<RedeemAdminLoginLinkResult> {
  if (!Number.isFinite(params.sessionLifetimeMs) || params.sessionLifetimeMs <= 0) {
    throw new AppError("internal", "Session lifetime must be a positive duration");
  }

  const clock = params.clock ?? systemClock;
  const now = clock.now();
  const correlationId = params.correlationId ?? crypto.randomUUID();
  const safeIp = sanitizeIpAddress(params.ipAddress);
  const safeUa = sanitizeUserAgent(params.userAgent);
  const submittedToken = params.token;
  const tokenHash = await digestAdminLoginToken(submittedToken);
  const baseSecretValues = [
    ...(params.secretValues ?? []),
    ...(submittedToken.trim().length > 0 ? [submittedToken] : []),
  ];

  const invalidLinkError = () =>
    new AppError("unauthenticated", "Sign-in link is invalid or expired", {
      reason: "login_link_invalid",
    });

  let capturedTrx: Transaction<DB> | undefined;
  let outcome: RedeemOutcome | undefined;

  for (let attempt = 0; attempt <= MAX_RELINK_RETRIES; attempt += 1) {
    capturedTrx = undefined;
    try {
      outcome = await db.transaction().execute(async (trx): Promise<RedeemOutcome> => {
        capturedTrx = trx;

        const recordFailure = async (
          error: AppError,
          failure: string,
          extra: Record<string, unknown> = {},
        ): Promise<RedeemOutcome> => {
          await audit(
            trx,
            AUTH_SYSTEM_ACTOR,
            {
              action: AUDIT_ACTION.ADMIN_LOGIN_LINK_FAILED,
              objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
              details: {
                failure,
                ...extra,
                ...(safeIp ? { ipAddress: safeIp } : {}),
              },
            },
            { clock, correlationId, secretValues: baseSecretValues },
          );
          return { ok: false, error };
        };

        if (!tokenHash) {
          return recordFailure(invalidLinkError(), "malformed");
        }

        // Unlocked pre-read to resolve target user/person without inverting lock order.
        const preToken = await trx
          .selectFrom("admin_login_token")
          .select(["id", "user_id", "expires_at", "used_at"])
          .where("token_hash", "=", tokenHash)
          .executeTakeFirst();

        if (!preToken) {
          return recordFailure(invalidLinkError(), "unknown");
        }

        if (preToken.used_at !== null) {
          return recordFailure(invalidLinkError(), "already_used", {
            linkId: preToken.id,
            userId: preToken.user_id,
          });
        }

        if (
          !(preToken.expires_at instanceof Date) ||
          preToken.expires_at.getTime() <= now.getTime()
        ) {
          return recordFailure(invalidLinkError(), "expired", {
            linkId: preToken.id,
            userId: preToken.user_id,
          });
        }

        const userRef = await trx
          .selectFrom("auth_user")
          .select(["person_id"])
          .where("id", "=", preToken.user_id)
          .executeTakeFirst();
        const prePersonId = userRef?.person_id ?? null;

        // Acquire locks strictly in canonical order: person (FOR NO KEY UPDATE) -> auth_user (FOR UPDATE) -> admin_login_token (FOR UPDATE).
        const person =
          prePersonId !== null
            ? await trx
                .selectFrom("person")
                .select(["id", "login", "status", "merged_into"])
                .where("id", "=", prePersonId)
                .forNoKeyUpdate()
                .executeTakeFirst()
            : undefined;

        const user = await trx
          .selectFrom("auth_user")
          .select(["id", "email", "role", "banned", "ban_expires", "person_id", "locale"])
          .where("id", "=", preToken.user_id)
          .forUpdate()
          .executeTakeFirst();

        if (user && user.person_id !== prePersonId) {
          if (attempt < MAX_RELINK_RETRIES) {
            throw new PersonRelinkRetryError();
          }
          return recordFailure(
            new AppError("conflict", "Account state changed concurrently"),
            "concurrent_relink",
            { linkId: preToken.id, userId: user.id },
          );
        }

        const tokenRow = await trx
          .selectFrom("admin_login_token")
          .select(["id", "user_id", "expires_at", "used_at"])
          .where("id", "=", preToken.id)
          .forUpdate()
          .executeTakeFirst();

        if (!tokenRow) {
          return recordFailure(invalidLinkError(), "unknown");
        }

        if (tokenRow.used_at !== null) {
          return recordFailure(invalidLinkError(), "already_used", {
            linkId: tokenRow.id,
            userId: tokenRow.user_id,
          });
        }

        if (
          !(tokenRow.expires_at instanceof Date) ||
          tokenRow.expires_at.getTime() <= now.getTime()
        ) {
          return recordFailure(invalidLinkError(), "expired", {
            linkId: tokenRow.id,
            userId: tokenRow.user_id,
          });
        }

        if (user?.role !== "admin") {
          return recordFailure(
            new AppError("forbidden", "Administrator role is required", {
              reason: "admin_required",
            }),
            "not_admin",
            {
              linkId: tokenRow.id,
              userId: tokenRow.user_id,
            },
          );
        }

        if (isUserBanned(user.banned, user.ban_expires, now)) {
          return recordFailure(
            new AppError("forbidden", "Sign-in is blocked", {
              reason: "sign_in_blocked",
            }),
            "sign_in_blocked",
            {
              linkId: tokenRow.id,
              userId: user.id,
            },
          );
        }

        if (person?.status !== "active" || person.merged_into !== null) {
          return recordFailure(
            new AppError("forbidden", "Account is disabled", {
              reason: "person_disabled",
            }),
            "person_disabled",
            {
              linkId: tokenRow.id,
              userId: user.id,
              ...(person ? { personId: Number(person.id) } : {}),
            },
          );
        }

        const consumed = await trx
          .updateTable("admin_login_token")
          .set({ used_at: sql`GREATEST(created_at, ${now})` })
          .where("id", "=", tokenRow.id)
          .where("used_at", "is", null)
          .returning("id")
          .executeTakeFirst();

        if (!consumed) {
          return recordFailure(invalidLinkError(), "already_used", {
            linkId: tokenRow.id,
            userId: user.id,
          });
        }

        const sessionId = crypto.randomUUID();
        const sessionToken = generateRandomBase64Url();
        const sessionExpiresAt = new Date(now.getTime() + params.sessionLifetimeMs);

        await trx
          .insertInto("auth_session")
          .values({
            id: sessionId,
            user_id: user.id,
            token: sessionToken,
            expires_at: sessionExpiresAt,
            ip_address: safeIp ?? null,
            user_agent: safeUa ?? null,
            impersonated_by: null,
            created_at: now,
            updated_at: now,
          })
          .execute();

        const personId = Number(person.id);
        const userActor: Actor = {
          kind: "user",
          userId: user.id,
          personId,
          login: person.login,
          role: "admin",
          locale: supportedLocale(user.locale) ?? "en",
        };
        const successSecrets = [...baseSecretValues, sessionToken];

        await audit(
          trx,
          userActor,
          {
            action: AUDIT_ACTION.ADMIN_LOGIN_LINK_USED,
            objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
            details: {
              linkId: tokenRow.id,
              userId: user.id,
              personId,
              targetLogin: person.login,
              ...(safeIp ? { ipAddress: safeIp } : {}),
            },
          },
          { clock, correlationId, secretValues: successSecrets },
        );

        await audit(
          trx,
          userActor,
          {
            action: AUDIT_ACTION.ADMIN_SIGNED_IN,
            objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
            details: {
              userId: user.id,
              method: "login_link",
              linkId: tokenRow.id,
              ...(safeIp ? { ipAddress: safeIp } : {}),
            },
          },
          { clock, correlationId, secretValues: successSecrets },
        );

        return {
          ok: true,
          value: {
            linkId: tokenRow.id,
            sessionId,
            sessionToken,
            expiresAt: sessionExpiresAt,
            userId: user.id,
            personId,
            email: user.email,
            login: person.login,
          },
        };
      });
      break;
    } catch (error) {
      if (capturedTrx) {
        discardTransactionAuditLogs(capturedTrx);
        capturedTrx = undefined;
      }
      if (error instanceof PersonRelinkRetryError) {
        continue;
      }
      throw error;
    }
  }

  if (capturedTrx) {
    flushTransactionAuditLogs(capturedTrx, params.logger);
  }

  if (!outcome) {
    throw new AppError("internal", "Sign-in link redemption did not complete");
  }

  if (!outcome.ok) {
    throw outcome.error;
  }

  return outcome.value;
}
