import type { DopuskDatabase } from "@dopusk/db";
import type { Clock } from "../clock";

export async function cleanUpDatabasePasswordPickups(
  db: DopuskDatabase,
  { clock }: { clock: Clock },
): Promise<number> {
  const deleted = await db
    .deleteFrom("database_password_pickup")
    .where((eb) =>
      eb.or([
        eb("expires_at", "<=", clock.now()),
        eb(
          "order_id",
          "in",
          db
            .selectFrom("database_password_order")
            .select("id")
            .where((order) =>
              order.or([order("closed_at", "is not", null), order("delivered_at", "is not", null)]),
            ),
        ),
      ]),
    )
    .returning("order_id")
    .execute();
  return deleted.length;
}
