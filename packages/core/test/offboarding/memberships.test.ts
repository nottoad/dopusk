import { describe, expect, it } from "bun:test";
import {
  filterInScopeSnapshotMemberships,
  isSnapshotMembershipInScope,
} from "../../src/offboarding/memberships";

describe("offboarding snapshot membership scope guard", () => {
  it("fails closed when connector schema is unavailable", () => {
    expect(
      isSnapshotMembershipInScope("/team-a", { object: "/team-a" }, undefined, undefined),
    ).toBe(false);
    expect(
      filterInScopeSnapshotMemberships(
        [{ object: "/team-a", name: "Team A", attrs: {} }],
        undefined,
        undefined,
      ),
    ).toEqual([]);
  });
});
