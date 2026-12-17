import type { MyGrant } from "@dopusk/contract";
import { createMyGrant } from "@dopusk/contract/testing";
import { describe, expect, it } from "vitest";
import { reconcileConnectionUi } from "../../src/features/my-access/connectionUi";

function grant(id: number, databases?: string[]): MyGrant {
  return createMyGrant({
    id,
    databaseConnection: {
      provider: "yandex_mdb",
      clusterId: "c9q00000000000000000",
      host: "db.example.test",
      port: 6432,
      directTls: { mode: "verify-full", caUrl: "https://example.test/ca.pem" },
      databases,
      role: "readonly",
      auth: { method: "iam" },
    },
  });
}

describe("reconcileConnectionUi", () => {
  const selected = Object.freeze({ open: true, database: "billing" });
  const other = Object.freeze({ open: false, database: "reports" });
  const prev = Object.freeze({ 701: selected, 702: other });
  const otherGrant = grant(702, ["reports"]);

  it.each([
    {
      name: "preserves the selection when grants and databases are reordered",
      grants: [otherGrant, grant(701, ["reports", "billing", "orders"])],
      expected: prev,
    },
    {
      name: "clears a removed database and preserves the open state",
      grants: [grant(701, ["orders", "reports"]), otherGrant],
      expected: { 701: { open: true }, 702: other },
    },
    {
      name: "clears the choice when the database list is absent",
      grants: [grant(701), otherGrant],
      expected: { 701: { open: true }, 702: other },
    },
    {
      name: "drops the removed grant and gives a new grant no stored selection",
      grants: [otherGrant, grant(703, ["billing"])],
      expected: { 702: other },
    },
    {
      name: "drops the state when a grant no longer exposes a connection",
      grants: [createMyGrant({ id: 701 }), otherGrant],
      expected: { 702: other },
    },
  ])("$name", ({ grants, expected }) => {
    expect(reconcileConnectionUi(prev, grants)).toStrictEqual(expected);
  });
});
