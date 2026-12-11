import { redactSecrets } from "@dopusk/config";
import {
  type Connector,
  ConnectorError,
  type ExternalRef,
  type MutationResult,
  type ServiceAccountResult,
} from "@dopusk/connector-kit";
import type { DB } from "@dopusk/db";
import type { Transaction } from "kysely";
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

export async function syncServiceCredentialGrant(
  input: SyncServiceCredentialInput,
): Promise<MutationResult> {
  const {
    trx,
    connector,
    externalRef,
    grant,
    entitlement,
    person,
    targetLevel,
    now,
    secretValues,
    onSecretRejected,
  } = input;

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

  const existingAccount = await trx
    .selectFrom("external_account")
    .select(["id", "person_id", "login"])
    .where("system_id", "=", entitlement.system_id)
    .where("external_id", "=", provisioned.account.externalId)
    .forUpdate()
    .executeTakeFirst();

  let externalAccountId: string;
  if (existingAccount) {
    if (existingAccount.person_id !== null && existingAccount.person_id !== person.id) {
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
        login: provisioned.account.login ?? existingAccount.login,
        created_by_dopusk: true,
        disabled_at: null,
      })
      .where("id", "=", existingAccount.id)
      .execute();
    externalAccountId = existingAccount.id;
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

  const existingCredential = await trx
    .selectFrom("service_credential")
    .select("id")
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
  }

  return { result: provisioned.result };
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
