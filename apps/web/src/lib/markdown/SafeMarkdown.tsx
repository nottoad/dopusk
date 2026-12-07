import type { ReactNode } from "react";
import { safeHref } from "../safeHref";

const inlinePattern =
  /(!?)\[([^\]\n]+)\]\(((?:[^\s()]|\([^()\n]*\))+)\)|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g;
const listItemPattern = /^\s*(?:(\d{1,9})\. |[-+*] )(\S.*)$/;

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(inlinePattern)) {
    const [source, image, label, url, strong, emphasis] = match;
    nodes.push(text.slice(end, match.index));
    end = match.index + source.length;
    if (image === "!") {
      nodes.push(source);
    } else if (label !== undefined && url !== undefined) {
      const href = safeHref(url);
      nodes.push(
        href ? (
          <a key={match.index} href={href} target="_blank" rel="noopener noreferrer nofollow">
            {label}
          </a>
        ) : (
          label
        ),
      );
    } else if (strong !== undefined) {
      nodes.push(<strong key={match.index}>{strong}</strong>);
    } else {
      nodes.push(<em key={match.index}>{emphasis}</em>);
    }
  }
  nodes.push(text.slice(end));
  return nodes;
}

export function SafeMarkdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.trim().split(/\r?\n/);
  let index = 0;

  while (index < lines.length) {
    const start = index;
    const line = lines[index++] ?? "";
    if (!line.trim()) continue;

    const firstItem = listItemPattern.exec(line);
    if (firstItem) {
      const ordered = firstItem[1] !== undefined;
      const List = ordered ? "ol" : "ul";
      const items = [<li key={start}>{renderInline(firstItem[2] ?? "")}</li>];
      while (index < lines.length) {
        const item = listItemPattern.exec(lines[index] ?? "");
        if (!item || (item[1] !== undefined) !== ordered) break;
        items.push(<li key={index}>{renderInline(item[2] ?? "")}</li>);
        index++;
      }
      blocks.push(
        <List key={start} start={ordered ? Number(firstItem[1]) : undefined}>
          {items}
        </List>,
      );
      continue;
    }

    while (index < lines.length) {
      const next = lines[index];
      if (!next?.trim() || listItemPattern.test(next)) break;
      index++;
    }
    blocks.push(<p key={start}>{renderInline(lines.slice(start, index).join("\n"))}</p>);
  }

  return <div className="markdown">{blocks}</div>;
}
