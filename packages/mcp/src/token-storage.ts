import { AGENT_SCOPES } from "@dopusk/contract";
import type { AgentCredentialStore, AgentTokenLookup } from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";

export function createPgAgentCredentials(
  db: DopuskDatabase,
): AgentCredentialStore & { lookup: AgentTokenLookup } {
  return {
    lookup: async (digest) => {
      const row = await db
        .selectFrom("agent_token")
        .innerJoin("auth_user", (join) =>
          join
            .onRef("auth_user.id", "=", "agent_token.auth_user_id")
            .onRef("auth_user.person_id", "=", "agent_token.person_id"),
        )
        .innerJoin("person", "person.id", "agent_token.person_id")
        .select([
          "agent_token.id",
          "agent_token.person_id",
          "agent_token.expires_at",
          "agent_token.revoked_at",
          "agent_token.scopes",
          "person.login",
          "person.status",
          "auth_user.role",
          "auth_user.banned",
          "auth_user.ban_expires",
        ])
        .where("agent_token.token_hash", "=", digest)
        .executeTakeFirst();
      return row
        ? {
            id: row.id,
            personId: Number(row.person_id),
            login: row.login,
            personStatus: row.status,
            role: row.role,
            banned: row.banned,
            banExpires: row.ban_expires,
            expiresAt: row.expires_at,
            revokedAt: row.revoked_at,
            scopes: row.scopes,
          }
        : null;
    },
    insert: async (trx, credential) => {
      await trx
        .insertInto("agent_token")
        .values({
          id: credential.id,
          person_id: String(credential.personId),
          auth_user_id: credential.authUserId,
          token_hash: credential.digest,
          label: credential.label ?? null,
          scopes: [...credential.scopes],
          created_at: credential.createdAt,
          expires_at: credential.expiresAt,
        })
        .execute();
    },
    revoke: async (trx, id, now, owner) => {
      let query = trx
        .selectFrom("agent_token")
        .select(["id", "person_id", "scopes", "expires_at"])
        .where("id", "=", id)
        .where("revoked_at", "is", null);
      if (owner?.personId !== undefined) {
        query = query.where("person_id", "=", String(owner.personId));
      }
      const row = await query.forUpdate().executeTakeFirst();
      if (!row) {
        return null;
      }
      await trx.updateTable("agent_token").set({ revoked_at: now }).where("id", "=", id).execute();
      return {
        id: row.id,
        personId: Number(row.person_id),
        scopes: AGENT_SCOPES.filter((scope) => row.scopes.includes(scope)),
        expiresAt: row.expires_at,
      };
    },
  };
}
