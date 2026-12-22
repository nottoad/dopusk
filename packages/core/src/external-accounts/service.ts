import { type SystemConfig, systemClock } from "@dopusk/config";
import type { ExternalAccountLookupQuery, ExternalAccountLookupResponse } from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, auditedTransaction } from "../audit";
import { requireAdmin } from "../auth";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { hasManualAccountLink } from "./manual-link";
import { setExternalAccountPerson, unlinkExternalAccount } from "./set-person";
import {
  accountInSnapshot,
  hasAccountDirectory,
  hasSelfUnlinkBlockerInSystem,
  hasVerifiedExternalAccountDirectory,
  isAccountMissingInSnapshot,
  lockPersonSystemAdvisory,
  snapshotHasMembership,
  systemHasAccountSnapshot,
} from "./snapshot-presence";
import { hasActiveTargetClaim, lockExternalAccountTarget } from "./target-claim";

interface ManualAccountLinkOptions {
  identitySystem: string;
  systems?: readonly SystemConfig[];
  clock?: Clock;
  correlationId?: string;
  secretValues?: readonly string[];
}

function requireLinkableSystem(system: string, identitySystem: string): void {
  if (system === identitySystem) {
    throw new AppError(
      "forbidden",
      "Manual account linking is unavailable for the sign-in system",
      {
        reason: "identity_system_manual_link",
      },
    );
  }
}

export async function lookupExternalAccounts(
  db: DopuskDatabase,
  actor: Actor | null,
  query: ExternalAccountLookupQuery,
  identitySystem: string,
): Promise<ExternalAccountLookupResponse> {
  requireAdmin(actor);
  requireLinkableSystem(query.system, identitySystem);
  const items = await db
    .selectFrom("external_account")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .select(["external_account.id", "external_account.login", "external_account.external_id"])
    .where("target_system.code", "=", query.system)
    .where(sql<boolean>`lower(external_account.login) = lower(${query.login})`)
    .where("external_account.disabled_at", "is", null)
    .where(accountInSnapshot)
    .select("external_account.person_id")
    .orderBy("external_account.id")
    .limit(2)
    .execute();
  if (items.length > 1) {
    throw new AppError("conflict", "Multiple external accounts match the login", {
      reason: "account_login_ambiguous",
    });
  }
  const account = items[0];
  if (account?.person_id != null) {
    throw new AppError("conflict", "External account is already linked to a person", {
      reason: "account_linked",
    });
  }
  return {
    account:
      account?.login == null
        ? null
        : { id: Number(account.id), login: account.login, externalId: account.external_id },
  };
}

async function currentAccount(trx: Transaction<DB>, id: number, ownerPersonId?: string) {
  let query = trx
    .selectFrom("external_account")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .select([
      "external_account.id",
      "external_account.system_id",
      "external_account.person_id",
      "external_account.external_id",
      "external_account.login",
      "external_account.disabled_at",
      "target_system.code as system_code",
      "target_system.name as system_name",
      "target_system.connector_type as connector_type",
    ])
    .select((eb) => [
      accountInSnapshot(eb).as("in_snapshot"),
      systemHasAccountSnapshot(eb).as("system_has_account_snapshot"),
      snapshotHasMembership(eb).as("snapshot_has_membership"),
    ])
    .where("external_account.id", "=", String(id));
  if (ownerPersonId !== undefined) {
    query = query.where("external_account.person_id", "=", ownerPersonId);
  }
  return query.forUpdate("external_account").executeTakeFirst();
}

function ownAccountError(): AppError {
  return new AppError("forbidden", "Cannot change your own account link", {
    reason: "own_account",
  });
}

export async function changeManualAccountLink(
  db: DopuskDatabase,
  actor: Actor | null,
  accountId: number,
  personId: number,
  change: "link" | "unlink",
  options: ManualAccountLinkOptions,
): Promise<{ id: number }> {
  const admin = requireAdmin(actor);
  const isSelf = admin.personId === personId;
  if (isSelf && change === "link") {
    throw ownAccountError();
  }
  return auditedTransaction(
    db,
    { ...options, actor: admin, clock: options.clock ?? systemClock },
    async ({ trx, audit, clock }) => {
      // Lock order: person (FOR SHARE) -> drift_event (FOR UPDATE) -> external_account
      // (FOR UPDATE) -> advisory(person, system), exclusive -> the rows the change writes ->
      // advisory(account target). person FOR SHARE conflicts with person updates and merges but not
      // with foreign key checks. Whatever creates a blocking grant or task takes the person lock
      // shared, so self-unlink and that writer wait for each other.
      const person = await trx
        .selectFrom("person")
        .select(["id", "login", "full_name", "status", "merged_into", "owner_id"])
        .where("id", "=", String(personId))
        .forShare()
        .executeTakeFirst();
      if (isSelf && (person?.status !== "active" || person.merged_into !== null)) {
        throw ownAccountError();
      }
      // Separation of duties extends to ownership: no exception for a missing account here.
      if (person?.owner_id === String(admin.personId)) {
        throw ownAccountError();
      }
      if (change === "unlink") {
        // Lock open drift rows before external_account to match enforceDrift, enforceAccountDrift,
        // and removeDisabledUnlinkedAccountAccess.
        let driftLock = trx
          .selectFrom("drift_event")
          .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
          .select("drift_event.id")
          .where("drift_event.external_account_id", "=", String(accountId))
          .where("drift_event.resolved_at", "is", null)
          .orderBy("drift_event.id", "asc")
          .forUpdate("drift_event");
        if (isSelf) {
          driftLock = driftLock.where("external_account.person_id", "=", String(personId));
        }
        await driftLock.execute();
      }
      const account = await currentAccount(trx, accountId, isSelf ? String(personId) : undefined);
      if (!account) {
        throw isSelf ? ownAccountError() : new AppError("not_found", "External account not found");
      }
      let auditMethod: "manual" | "manual_missing" = "manual";
      let missingInSnapshot = false;
      if (change === "link") {
        requireLinkableSystem(account.system_code, options.identitySystem);
        if (account.person_id !== null) {
          throw new AppError("conflict", "External account is already linked to a person", {
            reason: "account_linked",
          });
        }
        if (!account.in_snapshot || account.login === null || account.disabled_at !== null) {
          throw new AppError("not_found", "External account not found in the snapshot");
        }
      } else if (isSelf) {
        if (!person || account.person_id !== String(personId)) {
          throw ownAccountError();
        }
        requireLinkableSystem(account.system_code, options.identitySystem);
        missingInSnapshot = isAccountMissingInSnapshot({
          hasAccountDirectory: hasVerifiedExternalAccountDirectory(
            account.connector_type,
            account.system_code,
            options.systems,
          ),
          systemHasAccountSnapshot: account.system_has_account_snapshot,
          inAccountSnapshot: Boolean(account.in_snapshot),
          snapshotHasMembership: account.snapshot_has_membership,
        });
        if (!missingInSnapshot) {
          throw ownAccountError();
        }
        await lockPersonSystemAdvisory(trx, person.id, account.system_id, "exclusive");
        if (await hasSelfUnlinkBlockerInSystem(trx, person.id, account.system_id)) {
          throw ownAccountError();
        }
        auditMethod = "manual_missing";
      } else {
        requireLinkableSystem(account.system_code, options.identitySystem);
        const { manual } = await trx
          .selectFrom("external_account")
          .select(hasManualAccountLink.as("manual"))
          .where("id", "=", account.id)
          .executeTakeFirstOrThrow();
        missingInSnapshot = isAccountMissingInSnapshot({
          hasAccountDirectory: hasAccountDirectory(
            account.connector_type,
            account.system_code,
            options.systems,
          ),
          systemHasAccountSnapshot: account.system_has_account_snapshot,
          inAccountSnapshot: Boolean(account.in_snapshot),
          snapshotHasMembership: account.snapshot_has_membership,
        });
        if (account.person_id !== String(personId) || (!manual && !missingInSnapshot)) {
          throw new AppError("conflict", "The person has no manual link to this account", {
            reason: "account_link_not_manual",
          });
        }
        auditMethod = manual ? "manual" : "manual_missing";
      }
      if (!person) throw new AppError("not_found", "Person not found");
      if (change === "link" && person.status === "disabled") {
        throw new AppError("conflict", "Cannot link an external account to a disabled person", {
          reason: "person_disabled",
        });
      }
      if (change === "link") {
        await setExternalAccountPerson(trx, account.id, person.id, clock.now());
      } else {
        await unlinkExternalAccount(trx, {
          accountId: account.id,
          personId: person.id,
          systemId: account.system_id,
          now: clock.now(),
          missingInSnapshot,
        });
      }
      // Taken after the last row lock above, so nobody waits for a row while it is held. A grant
      // synchronization relies on the owner it checked: refusing rolls the change back.
      await lockExternalAccountTarget(trx, account.system_id, account.external_id);
      if (await hasActiveTargetClaim(trx, account.system_id, account.external_id, clock.now())) {
        if (isSelf) throw ownAccountError();
        throw new AppError(
          "conflict",
          "External account is currently targeted by an active grant synchronization",
          { reason: "account_linked" },
        );
      }
      const receipt = await audit({
        action:
          change === "link"
            ? AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED
            : AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED,
        objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
        objectId: accountId,
        details: {
          method: auditMethod,
          systemCode: account.system_code,
          systemName: account.system_name,
          externalId: account.external_id,
          accountLogin: account.login ?? undefined,
          personId,
          personLogin: person.login,
          personName: person.full_name,
        },
      });
      return { result: { id: accountId }, audit: receipt };
    },
  );
}
