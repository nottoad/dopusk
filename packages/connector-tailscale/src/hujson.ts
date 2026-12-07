import { ConnectorError } from "@dopusk/connector-kit";

export interface Token {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function invalidPolicy(): ConnectorError {
  return new ConnectorError("permanent", "system_denied", "Invalid HuJSON policy");
}

export function parseHujson(source: string): { tokens: Token[]; value: unknown } {
  const pattern =
    /[ \t\r\n]+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|("(?:[^"\\]|\\[\s\S])*"|[{}[\]:,]|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null)/y;
  const tokens: Token[] = [];
  while (pattern.lastIndex < source.length) {
    const match = pattern.exec(source);
    if (!match) throw invalidPolicy();
    if (match[1]) {
      tokens.push({ text: match[1], start: match.index, end: pattern.lastIndex });
    }
  }

  const normalized = tokens
    .filter(({ text }, index) => {
      if (text !== ",") return true;
      const next = tokens[index + 1]?.text;
      const previous = tokens[index - 1]?.text;
      return (next !== "}" && next !== "]") || previous === "{" || previous === "[";
    })
    .map(({ text }) => text)
    .join(" ");
  try {
    return { tokens, value: JSON.parse(normalized) };
  } catch {
    throw invalidPolicy();
  }
}

export function objectValueIndex(tokens: readonly Token[], open: number, key: string) {
  let nested = 0;
  let found: number | undefined;
  for (let index = open + 1; index < tokens.length; index += 1) {
    const text = tokens[index]?.text;
    if (nested === 0 && text === "}") break;
    if (
      nested === 0 &&
      text?.startsWith('"') &&
      tokens[index + 1]?.text === ":" &&
      JSON.parse(text) === key
    ) {
      if (found !== undefined) {
        throw new ConnectorError("permanent", "group_missing", "Policy group key is ambiguous");
      }
      found = index + 2;
    }
    if (text === "{" || text === "[") nested += 1;
    if (text === "}" || text === "]") nested -= 1;
  }
  return found;
}
