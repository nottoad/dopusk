import { ConnectorError } from "@dopusk/connector-kit";
import { objectValueIndex, parseHujson, type Token } from "./hujson";

type Operation = "add" | "remove";

interface Member {
  readonly value: string;
  readonly token: Token;
  readonly comma?: Token;
}

interface PolicyGroup {
  readonly value: Record<string, unknown>;
  readonly groups: Record<string, unknown>;
  readonly object: string;
  readonly open: Token;
  readonly close: Token;
  readonly members: Member[];
}

function groupMissing(): ConnectorError {
  return new ConnectorError("permanent", "group_missing", "Expected a policy group of strings");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readPolicyGroup(source: string, object: string): PolicyGroup {
  const policy = parseHujson(source);
  const group = findPolicyGroup(policy, object);
  if (!group) throw groupMissing();
  return group;
}

function findPolicyGroup(
  { tokens, value }: ReturnType<typeof parseHujson>,
  object: string,
): PolicyGroup | undefined {
  if (!isRecord(value)) throw groupMissing();

  const groupsIndex = objectValueIndex(tokens, 0, "groups");
  if (groupsIndex === undefined) return undefined;
  if (!isRecord(value.groups) || tokens[groupsIndex]?.text !== "{") throw groupMissing();
  const groupIndex = objectValueIndex(tokens, groupsIndex, object);
  if (groupIndex === undefined) return undefined;

  const open = tokens[groupIndex];
  if (open?.text !== "[") throw groupMissing();

  let index = groupIndex + 1;
  const members: Member[] = [];
  for (let token = tokens[index]; token; token = tokens[index]) {
    if (token.text === "]") {
      return { value, groups: value.groups, object, open, close: token, members };
    }
    if (!token.text.startsWith('"')) throw groupMissing();
    const member: unknown = JSON.parse(token.text);
    if (typeof member !== "string") throw groupMissing();

    const next = tokens[index + 1];
    const comma = next?.text === "," ? next : undefined;
    members.push({ value: member, token, comma });
    index += comma ? 2 : 1;
  }
  throw groupMissing();
}

export function readPolicyGroups(source: string, objects: ReadonlySet<string>) {
  const policy = parseHujson(source);
  const groups = new Map<string, readonly string[]>();
  for (const object of objects) {
    const group = findPolicyGroup(policy, object);
    if (group)
      groups.set(
        object,
        group.members.map(({ value }) => value),
      );
  }
  return { groups, value: policy.value };
}

function splice(source: string, start: number, end: number, replacement: string): string {
  return source.slice(0, start) + replacement + source.slice(end);
}

function lineStart(source: string, index: number): number {
  return source.lastIndexOf("\n", index - 1) + 1;
}

function appendMember(source: string, group: PolicyGroup, account: string): string {
  const literal = JSON.stringify(account);
  const last = group.members.at(-1);
  const closingLine = lineStart(source, group.close.start);
  const closingIndent = source.slice(closingLine, group.close.start);

  if (closingLine >= group.open.end && /^[ \t]*$/.test(closingIndent)) {
    const newline = source[closingLine - 2] === "\r" ? "\r\n" : "\n";
    const indent = last
      ? /^[ \t]*/.exec(source.slice(lineStart(source, last.token.start)))?.[0]
      : closingIndent + (closingIndent.includes("\t") ? "\t" : "  ");
    const entry = `${indent ?? ""}${literal}${last && !last.comma ? "" : ","}${newline}`;
    const edited = splice(source, closingLine, closingLine, entry);
    return last && !last.comma ? splice(edited, last.token.end, last.token.end, ",") : edited;
  }

  if (!last) return splice(source, group.open.end, group.open.end, literal);
  const offset = (last.comma ?? last.token).end;
  const entry = last.comma ? ` ${literal},` : `, ${literal}`;
  return splice(source, offset, offset, entry);
}

function removeMember(
  source: string,
  group: PolicyGroup,
  member: Member,
  previous?: Member,
): string {
  const { token } = member;
  const comma = member.comma ?? previous?.comma;
  const start = lineStart(source, token.start);
  const end = source.indexOf("\n", token.end);
  if (
    start >= group.open.end &&
    end !== -1 &&
    end < group.close.start &&
    (!member.comma || member.comma.end <= end)
  ) {
    const suffix = member.comma
      ? source.slice(member.comma.end, end)
      : source.slice(token.end, end);
    const gap = member.comma ? source.slice(token.end, member.comma.start) : "";
    if (
      /^[ \t]*$/.test(source.slice(start, token.start)) &&
      /^[ \t]*$/.test(gap) &&
      /^[ \t]*\r?$/.test(suffix)
    ) {
      const edited = splice(source, start, end + 1, "");
      return comma && !member.comma ? splice(edited, comma.start, comma.end, "") : edited;
    }
  }

  // A separator may be separated from the member by a comment.
  if (!comma) return splice(source, token.start, token.end, "");
  if (comma.start < token.start) {
    return splice(splice(source, token.start, token.end, ""), comma.start, comma.end, "");
  }
  return splice(splice(source, comma.start, comma.end, ""), token.start, token.end, "");
}

export function assertPolicyEdit(
  source: string,
  edited: string,
  original: PolicyGroup,
  members: readonly string[],
): void {
  const after = readPolicyGroup(edited, original.object);
  const expected = {
    ...original.value,
    groups: { ...original.groups, [original.object]: members },
  };
  if (
    source.slice(0, original.open.end) !== edited.slice(0, after.open.end) ||
    source.slice(original.close.start) !== edited.slice(after.close.start) ||
    JSON.stringify(after.value) !== JSON.stringify(expected)
  ) {
    throw new ConnectorError(
      "permanent",
      "system_denied",
      "Policy changed outside the intended edit",
    );
  }
}

export function editPolicyMembership(
  source: string,
  object: string,
  address: string,
  operation: Operation,
): { result: "already" } | { result: "changed"; text: string } {
  const account = address.trim().toLowerCase();
  const group = readPolicyGroup(source, object);
  const values = group.members.map(({ value }) => value);
  const index = values.findIndex((value) => value.toLowerCase() === account);
  const member = group.members[index];

  if (operation === "add") {
    if (member) return { result: "already" };
    const text = appendMember(source, group, account);
    assertPolicyEdit(source, text, group, [...values, account]);
    return { result: "changed", text };
  }

  if (!member) return { result: "already" };
  if (values.slice(index + 1).some((value) => value.toLowerCase() === account))
    throw groupMissing();
  const text = removeMember(source, group, member, group.members[index - 1]);
  values.splice(index, 1);
  assertPolicyEdit(source, text, group, values);
  return { result: "changed", text };
}
