import type { DopuskDatabase } from "@dopusk/db";

export async function verifyAuditChain(db: DopuskDatabase): Promise<number> {
  const { id } = await db
    .selectNoFrom(({ fn }) => fn<string | null>("dopusk_audit.first_broken_event").as("id"))
    .executeTakeFirstOrThrow();

  if (id !== null) {
    console.error(`Audit chain broken at audit_event id ${id}.`);
    return 1;
  }

  console.log("Audit chain verified.");
  return 0;
}
