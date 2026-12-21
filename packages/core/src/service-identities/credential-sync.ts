import { redactSecrets } from "@dopusk/config";
import {
  type Connector,
  ConnectorError,
  type ExternalRef,
  type ServiceAccountResult,
} from "@dopusk/connector-kit";
import type { DB } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import { clearPasswordAccountInstance } from "../external-accounts/set-person";
import { TaskError } from "../outbox";

export interface SyncServiceCredentialInput {
  readonly trx: Transaction<DB>;
  readonly connector: Connector;
  readonly externalRef: ExternalRef;
  readonly grant: {
    readonly id: string;
    readonly expires_at: Date | null;
  };
  readonly entitlement: {
    readonly system_id: string;
    readonly system_code: string;
  };
  readonly person: {
    readonly id: string;
    readonly login: string;
    readonly purpose: string | null;
  };
  readonly existingAccount?: {
    readonly id: string;
    readonly external_id: string;
    readonly login: string | null;
  };
  readonly targetLevel: string | null;
  readonly now: Date;
  readonly secretValues: readonly string[];
  readonly onSecretRejected?: (systemCode: string, error: unknown) => Promise<void>;
}

function convertServiceCredentialError(error: unknown, secretValues: readonly string[]): never {
  if (error instanceof TaskError) {
    throw error;
  }
  if (error instanceof ConnectorError) {
    throw new TaskError(error.kind, redactSecrets(error.message, secretValues), {
      code: error.reason,
      cause: error,
      ...(error.detail !== undefined ? { details: { connectorDetail: error.detail } } : {}),
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  throw new TaskError("retryable", redactSecrets(message, secretValues), { cause: error });
}

// Returns false only when the service identity already has a manually linked non-token-bot
// account, so the caller continues through connector.grant. Token-bot accounts never fall back to
// connector.grant: at most one unrevoked service credential may exist per service identity in a
// system, and after revocation a new grant issues a new bot and rebinds external_account.
export async function prepareServiceCredentialGrant(
  input: SyncServiceCredentialInput,
): Promise<boolean> {
  const { trx, connector, grant, entitlement, person, existingAccount } = input;

  const cleanup = await trx
    .selectFrom("outbox_task")
    .innerJoin("access_grant", "access_grant.id", "outbox_task.grant_id")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .select("outbox_task.id")
    .where("access_grant.person_id", "=", person.id)
    .where("entitlement.system_id", "=", entitlement.system_id)
    .where("outbox_task.operation", "=", "sync_grant")
    .where(sql<boolean>`(
      outbox_task.status = 'queued' OR
      (outbox_task.status = 'failed' AND access_grant.status <> 'revoked' AND NOT EXISTS (
        SELECT 1 FROM outbox_task recovered
        WHERE recovered.grant_id = outbox_task.grant_id
          AND recovered.operation = 'sync_grant'
          AND recovered.id > outbox_task.id
          AND recovered.status = 'done'
          AND recovered.payload @> '{"compensation":true,"service":true}'::jsonb
          AND recovered.payload->>'externalId' = outbox_task.payload->>'externalId'
      ))
    )`)
    .where(sql<boolean>`outbox_task.payload @> '{"compensation":true,"service":true}'::jsonb`)
    .executeTakeFirst();
  if (cleanup) {
    throw new TaskError("retryable", "A service credential revocation is pending", {
      code: "service_credential_exists",
    });
  }

  if (existingAccount !== undefined) {
    const lockedAccount = await trx
      .selectFrom("external_account")
      .select(["id", "external_id"])
      .where("id", "=", existingAccount.id)
      .forUpdate()
      .executeTakeFirst();

    const accountCredentials = lockedAccount
      ? await trx
          .selectFrom("service_credential")
          .select(["id", "grant_id", "revoked_at"])
          .where("external_account_id", "=", lockedAccount.id)
          .forUpdate()
          .execute()
      : [];

    if (accountCredentials.length === 0) {
      return false;
    }

    const activeOtherGrant = accountCredentials.find(
      (row) => row.revoked_at === null && row.grant_id !== grant.id,
    );
    if (activeOtherGrant) {
      throw new TaskError(
        "permanent",
        `Service identity ${person.id} already has an active service credential on grant ${activeOtherGrant.grant_id} in system "${entitlement.system_code}"`,
        {
          code: "service_credential_exists",
        },
      );
    }
  }

  const schema = connector.describe();
  if (
    typeof connector.createServiceAccount !== "function" ||
    !schema.capabilities.includes("credentials")
  ) {
    throw new TaskError(
      "permanent",
      `No external account for service identity ${person.id} in system "${entitlement.system_code}" and connector does not support service credentials`,
      { code: "account_missing" },
    );
  }

  return true;
}

export async function createServiceCredentialGrant(
  input: Omit<SyncServiceCredentialInput, "trx" | "now" | "existingAccount">,
): Promise<ServiceAccountResult> {
  const {
    connector,
    externalRef,
    grant,
    entitlement,
    person,
    targetLevel,
    secretValues,
    onSecretRejected,
  } = input;
  if (!connector.createServiceAccount) {
    throw new TaskError("permanent", "Connector does not support service credentials", {
      code: "account_missing",
    });
  }
  let provisioned: ServiceAccountResult;
  try {
    provisioned = await connector.createServiceAccount(externalRef, {
      name: `${person.login}-g${grant.id}`,
      ...(person.purpose !== null ? { description: person.purpose } : {}),
      ...(targetLevel !== null ? { level: targetLevel } : {}),
      ...(grant.expires_at !== null ? { expiresAt: grant.expires_at } : {}),
    });
  } catch (error) {
    await onSecretRejected?.(entitlement.system_code, error);
    convertServiceCredentialError(error, secretValues);
  }

  return provisioned;
}

async function bindServiceCredentialAccount(
  input: SyncServiceCredentialInput,
  provisioned: ServiceAccountResult,
): Promise<string> {
  const { trx, entitlement, person, existingAccount, now } = input;

  // Rebind to a newly created bot by detaching the previous revoked bot first so
  // external_account_person_uq is preserved while historical service_credential FKs stay intact.
  if (
    existingAccount !== undefined &&
    existingAccount.external_id !== provisioned.account.externalId
  ) {
    await trx
      .updateTable("external_account")
      .set({ person_id: null })
      .where("id", "=", existingAccount.id)
      .execute();
    await clearPasswordAccountInstance(trx, existingAccount.id, now);
  }

  const targetAccount = await trx
    .selectFrom("external_account")
    .select(["id", "person_id", "login"])
    .where("system_id", "=", entitlement.system_id)
    .where("external_id", "=", provisioned.account.externalId)
    .forUpdate()
    .executeTakeFirst();

  let externalAccountId: string;
  if (targetAccount) {
    if (targetAccount.person_id !== null && targetAccount.person_id !== person.id) {
      throw new TaskError(
        "permanent",
        `External account "${provisioned.account.externalId}" in system "${entitlement.system_code}" is already linked to another person`,
        { code: "unknown" },
      );
    }
    await trx
      .updateTable("external_account")
      .set({
        person_id: person.id,
        login: provisioned.account.login ?? targetAccount.login,
        created_by_dopusk: true,
        disabled_at: null,
      })
      .where("id", "=", targetAccount.id)
      .execute();
    if (targetAccount.person_id !== person.id)
      await clearPasswordAccountInstance(trx, targetAccount.id, now);
    externalAccountId = targetAccount.id;
  } else {
    const inserted = await trx
      .insertInto("external_account")
      .values({
        system_id: entitlement.system_id,
        external_id: provisioned.account.externalId,
        login: provisioned.account.login ?? null,
        person_id: person.id,
        created_by_dopusk: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    externalAccountId = inserted.id;
  }

  return externalAccountId;
}

export async function commitServiceCredentialGrant(
  input: SyncServiceCredentialInput,
  provisioned: ServiceAccountResult,
): Promise<void> {
  const { trx, grant, now } = input;
  const externalAccountId = await bindServiceCredentialAccount(input, provisioned);

  const existingCredential = await trx
    .selectFrom("service_credential")
    .select(["id", "external_account_id", "external_id", "expires_at"])
    .where("grant_id", "=", grant.id)
    .where("revoked_at", "is", null)
    .forUpdate()
    .executeTakeFirst();

  if (!existingCredential) {
    await trx
      .insertInto("service_credential")
      .values({
        grant_id: grant.id,
        external_account_id: externalAccountId,
        external_id: provisioned.credentialId,
        issued_at: now,
        expires_at: provisioned.expiresAt,
        issued_by: null,
      })
      .execute();
  } else if (
    existingCredential.external_account_id !== externalAccountId ||
    existingCredential.external_id !== provisioned.credentialId ||
    existingCredential.expires_at.getTime() !== provisioned.expiresAt.getTime()
  ) {
    await trx
      .deleteFrom("credential_pickup")
      .where("credential_id", "=", existingCredential.id)
      .execute();
    await trx
      .updateTable("service_credential")
      .set({
        external_account_id: externalAccountId,
        external_id: provisioned.credentialId,
        issued_at: now,
        expires_at: provisioned.expiresAt,
        delivered_at: null,
        issued_by: null,
      })
      .where("id", "=", existingCredential.id)
      .execute();
  }
}

export async function revokeGrantServiceCredentials(
  trx: Transaction<DB>,
  grantId: string,
  revokedAt: Date,
): Promise<void> {
  const credentials = await trx
    .selectFrom("service_credential")
    .select("id")
    .where("grant_id", "=", grantId)
    .execute();

  if (credentials.length === 0) {
    return;
  }

  await trx
    .deleteFrom("credential_pickup")
    .where(
      "credential_id",
      "in",
      credentials.map((row) => row.id),
    )
    .execute();

  await trx
    .updateTable("service_credential")
    .set({ revoked_at: revokedAt })
    .where("grant_id", "=", grantId)
    .where("revoked_at", "is", null)
    .execute();
}
