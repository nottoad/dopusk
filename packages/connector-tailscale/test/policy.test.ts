import { describe, expect, test } from "bun:test";
import { assertPolicyEdit, editPolicyMembership, readPolicyGroup } from "../src/policy";

const group = "group:staff";
const account = "new@example.com";
const prefix = [
  "{",
  '  // "groups": {"group:staff": ["ignore@example.com"]}',
  '  "groups": {',
  '    "group:staff": [',
].join("\r\n");
const suffix = [
  "    ],",
  '    "group:other": ["other@example.com",], // leave untouched',
  "  },",
  '  "grants": [{"src": ["group:staff"], "dst": ["tag:app"], "ip": ["tcp:443"]}],',
  "}",
  "",
].join("\r\n");

function policy(groupBody: string): string {
  return `${prefix}\r\n${groupBody}${suffix}`;
}

describe("HuJSON policy membership", () => {
  test("adds and removes a member with the same CRLF layout and all other bytes intact", () => {
    const originalBody =
      '      "existing@example.com", // keep this comment\r\n      /* keep this too */\r\n';
    const original = policy(originalBody);
    const changed = policy(`${originalBody}      "${account}",\r\n`);
    expect(editPolicyMembership(original, group, account, "add")).toEqual({
      result: "changed",
      text: changed,
    });
    expect(editPolicyMembership(changed, group, account, "remove")).toEqual({
      result: "changed",
      text: original,
    });
  });

  test("preserves comments between the member, neighboring member and separators", () => {
    const original =
      '{"groups":{"group:staff":["other@example.com", /* keep */ "new@example.com" /* keep me too */]}}';
    expect(editPolicyMembership(original, group, account, "remove")).toEqual({
      result: "changed",
      text: '{"groups":{"group:staff":["other@example.com" /* keep */  /* keep me too */]}}',
    });
  });

  test("matches escaped group names and existing members without changing their spelling", () => {
    const original = String.raw`{"groups":{"group:\u0073taff":["NEW\u0040example.com"]}}`;
    expect(editPolicyMembership(original, group, account, "add")).toEqual({ result: "already" });
    expect(editPolicyMembership(original, group, "absent@example.com", "remove")).toEqual({
      result: "already",
    });
    expect(editPolicyMembership(original, group, account, "remove")).toEqual({
      result: "changed",
      text: String.raw`{"groups":{"group:\u0073taff":[]}}`,
    });
  });

  test("normalizes the requested address for inserts and existing memberships", () => {
    const mixed = " New@Example.com ";
    const empty = '{"groups":{"group:staff":[]}}';
    const populated = '{"groups":{"group:staff":["new@example.com"]}}';
    expect(editPolicyMembership(populated, group, mixed, "add")).toEqual({ result: "already" });
    expect(editPolicyMembership(populated, group, mixed, "remove")).toEqual({
      result: "changed",
      text: empty,
    });
    expect(editPolicyMembership(empty, group, mixed, "add")).toEqual({
      result: "changed",
      text: populated,
    });
  });

  test("adds a member to a previously empty group", () => {
    expect(editPolicyMembership(policy("      // keep\r\n"), group, account, "add")).toEqual({
      result: "changed",
      text: policy(`      // keep\r\n      "${account}",\r\n`),
    });
  });

  test.each([
    '{"groups":{}}',
    '{"groups":{"group:staff":[1]}}',
    '{"groups":{"group:staff":[],"group:staff":[]}}',
    String.raw`{"groups":{"group:staff":[]},"gr\u006fups":{"group:staff":[]}}`,
  ])("rejects a missing, invalid or ambiguous group in %s", (source) => {
    expect(() => editPolicyMembership(source, group, account, "add")).toThrow(
      expect.objectContaining({ kind: "permanent", reason: "group_missing" }),
    );
  });

  test("rejects duplicate matches on removal so access is never reported revoked prematurely", () => {
    const source = '{"groups":{"group:staff":["new@example.com","NEW@example.com"]}}';
    expect(() => editPolicyMembership(source, group, account, "remove")).toThrow(
      expect.objectContaining({ kind: "permanent", reason: "group_missing" }),
    );
  });

  test.each([
    '{"groups":{"group:staff":[,]}}',
    '{"groups":{"group:staff":[]} /* unterminated}',
    '{"groups":{"group:staff":[]},"bad":1 /* comment */ 2}',
  ])("rejects invalid HuJSON in %s", (source) => {
    expect(() => editPolicyMembership(source, group, account, "add")).toThrow(
      expect.objectContaining({ kind: "permanent", reason: "system_denied" }),
    );
  });

  test("rejects semantic, comment and unrelated membership changes", () => {
    const original = policy("");
    const parsed = readPolicyGroup(original, group);
    const correct = policy(`      "${account}",\r\n`);
    for (const edited of [
      correct.replace("tcp:443", "tcp:80"),
      correct.replace("leave untouched", "rewritten comment"),
      correct.replace("other@example.com", "new@example.com"),
      correct.replace(`"${account}"`, `"${account}", "other@example.com"`),
    ]) {
      expect(() => assertPolicyEdit(original, edited, parsed, [account])).toThrow(
        expect.objectContaining({ kind: "permanent", reason: "system_denied" }),
      );
    }
    expect(() => assertPolicyEdit(original, correct, parsed, [account])).not.toThrow();
  });
});
