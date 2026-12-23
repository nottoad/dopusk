import type { MyGrant } from "@dopusk/contract";
import { createMyGrant } from "@dopusk/contract/testing";
import { describe, expect, it } from "vitest";
import { reconcileConnectionDatabase } from "../../src/features/my-access/connectionUi";

function grant(
  id: number,
  databases?: string[],
  overrides: { status?: MyGrant["status"]; method?: "iam" | "password" } = {},
): MyGrant {
  return createMyGrant({
    id,
    status: overrides.status ?? "active",
    databaseConnection: {
      provider: "yandex_mdb",
      clusterId: "c9q00000000000000000",
      host: "db.example.test",
      port: 6432,
      directTls: { mode: "verify-full", caUrl: "https://example.test/ca.pem" },
      databases,
      role: "readonly",
      auth:
        overrides.method === "password"
          ? { method: "password", canOrder: false, cannotOrderReason: "password_order_pending" }
          : { method: "iam" },
    },
  });
}

describe("reconcileConnectionDatabase", () => {
  const prev = Object.freeze({ 701: "billing", 702: "reports" });
  const otherGrant = grant(702, ["reports"]);

  it.each([
    {
      name: "preserves the selection and the same reference when grants and databases are reordered",
      grants: [otherGrant, grant(701, ["reports", "billing", "orders"])],
      expected: prev,
      sameReference: true,
    },
    {
      name: "keeps the same reference when nothing changes",
      grants: [grant(701, ["orders", "billing"]), otherGrant],
      expected: prev,
      sameReference: true,
    },
    {
      name: "clears a removed database",
      grants: [grant(701, ["orders", "reports"]), otherGrant],
      expected: { 702: "reports" },
      sameReference: false,
    },
    {
      name: "clears the choice when the database list is absent",
      grants: [grant(701), otherGrant],
      expected: { 702: "reports" },
      sameReference: false,
    },
    {
      name: "drops the removed grant and gives a new grant no stored selection",
      grants: [otherGrant, grant(703, ["billing"])],
      expected: { 702: "reports" },
      sameReference: false,
    },
    {
      name: "drops the state when a grant no longer exposes a connection",
      grants: [createMyGrant({ id: 701 }), otherGrant],
      expected: { 702: "reports" },
      sameReference: false,
    },
    {
      name: "drops the state when the grant is no longer active",
      grants: [grant(701, ["orders", "billing"], { status: "revoking" }), otherGrant],
      expected: { 702: "reports" },
      sameReference: false,
    },
    {
      name: "drops the state for a password grant",
      grants: [grant(701, ["orders", "billing"], { method: "password" }), otherGrant],
      expected: { 702: "reports" },
      sameReference: false,
    },
  ])("$name", ({ grants, expected, sameReference }) => {
    const result = reconcileConnectionDatabase(prev, grants);
    expect(result).toStrictEqual(expected);
    if (sameReference) expect(result).toBe(prev);
    else expect(result).not.toBe(prev);
  });

  it("returns the previous empty record when there is nothing to keep", () => {
    const empty: Readonly<Record<number, string>> = Object.freeze({});
    expect(reconcileConnectionDatabase(empty, [grant(701, ["orders"])])).toBe(empty);
  });
});
