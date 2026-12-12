import type { SystemConfig } from "@dopusk/config";
import type { DB } from "@dopusk/db";
import type { Transaction } from "kysely";
import { findSystemConnection, getConnectorSchema } from "../connector-schemas";
import { AppError } from "../errors";
import { TaskError } from "../outbox";
import { requireIamSubject } from "../snapshot/iam-subject";

// Matches the worker sync_grant guard (attribute mode only; federated accounts use their linked
// immutable ID) so extension requests without a usable IAM subject ID fail at submission.
export async function assertExtensionIamSubject(
  trx: Transaction<DB>,
  input: {
    readonly personId: string;
    readonly systemIds: readonly string[];
    readonly systems?: readonly SystemConfig[];
    readonly identitySystemCode?: string;
  },
): Promise<void> {
  const uniqueSystemIds = [...new Set(input.systemIds)].sort();
  if (uniqueSystemIds.length === 0 || !input.systems) {
    return;
  }

  const systems = await trx
    .selectFrom("target_system")
    .select(["id", "code", "connector_type"])
    .where("id", "in", uniqueSystemIds)
    .orderBy("id", "asc")
    .execute();

  for (const system of systems) {
    const schema = getConnectorSchema(
      system.connector_type,
      findSystemConnection(input.systems, system.code, system.connector_type),
    );
    if (!schema?.namesAccountsByIamSubject || schema.iamSubjectFromFederation) {
      continue;
    }
    const account = await trx
      .selectFrom("external_account")
      .select("external_id")
      .where("system_id", "=", system.id)
      .where("person_id", "=", input.personId)
      .executeTakeFirst();
    try {
      await requireIamSubject(trx, {
        personId: input.personId,
        signInSystemCode: input.identitySystemCode,
        ...(account !== undefined ? { accountName: account.external_id } : {}),
        anyAccountState: true,
      });
    } catch (error) {
      if (
        error instanceof TaskError &&
        (error.code === "yandex_mdb_iam_subject_missing" ||
          error.code === "yandex_mdb_iam_subject_conflict")
      ) {
        throw new AppError("conflict", error.message, { reason: error.code });
      }
      throw error;
    }
  }
}
