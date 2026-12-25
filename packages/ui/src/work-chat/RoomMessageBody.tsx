// Room message text (specs/bot-rooms.md, "Thread look"): a small, safe Markdown subset for
// chat — fenced code blocks, bullet lists, paragraphs with line breaks, `inline code`,
// **bold** and @mentions of room members. Bot text is untrusted: everything renders as React
// text (escaped), and links, images and raw HTML are never interpreted.
import { Fragment, type ReactNode } from "react";

export type RoomMessageBlock =
  | { kind: "code"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "paragraph"; text: string };

/** Split a message into blocks: fenced code, runs of `- `/`* ` lines, and paragraphs. */
export function roomMessageBlocks(body: string): RoomMessageBlock[] {
  const blocks: RoomMessageBlock[] = [];
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  let paragraph: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
    if (list.length > 0) blocks.push({ kind: "list", items: list });
    paragraph = [];
    list = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index]!)) {
        code.push(lines[index]!);
        index += 1;
      }
      blocks.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    const item = /^\s*[-*•]\s+(.*)$/.exec(line);
    if (item) {
      if (paragraph.length > 0) {
        blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
        paragraph = [];
      }
      list.push(item[1]!);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (list.length > 0) flush();
    paragraph.push(line);
  }
  flush();
  return blocks;
}

export type RoomInlineToken =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "mention"; text: string };

/** How bots address the owner (the log names the owner `user`); shown as "@you" in the owner's view. */
const OWNER_ADDRESSES = new Set(["user", "owner"]);

/** Inline tokens: `code` first (its contents stay literal), then **bold** and @mentions. */
export function roomInlineTokens(text: string, mentionNames: readonly string[]): RoomInlineToken[] {
  const names = new Set(mentionNames.map((name) => name.toLowerCase()));
  const tokens: RoomInlineToken[] = [];
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|@([A-Za-z0-9._-]+)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const at = match.index ?? 0;
    // Same grammar as routing: a trailing "." is part of the name, so only real addresses light up.
    // A sentence-ending "." after the owner's address is punctuation, not part of the name.
    const ownerName = match[3]?.replace(/\.+$/u, "");
    const owner = match[3] !== undefined && !names.has(match[3].toLowerCase()) && OWNER_ADDRESSES.has(ownerName!.toLowerCase());
    if (match[3] !== undefined && !names.has(match[3].toLowerCase()) && !owner) continue;
    if (at > last) tokens.push({ kind: "text", text: text.slice(last, at) });
    if (match[1] !== undefined) tokens.push({ kind: "code", text: match[1] });
    else if (match[2] !== undefined) tokens.push({ kind: "bold", text: match[2] });
    else tokens.push({ kind: "mention", text: owner ? "@you" : `@${match[3]}` });
    last = at + match[0].length - (owner ? match[3]!.length - ownerName!.length : 0);
  }
  if (last < text.length) tokens.push({ kind: "text", text: text.slice(last) });
  return tokens;
}

function Inline({ text, mentionNames }: { text: string; mentionNames: readonly string[] }): ReactNode {
  return roomInlineTokens(text, mentionNames).map((token, index) => {
    switch (token.kind) {
      case "code":
        return (
          <code key={index} className="wc-code">
            {token.text}
          </code>
        );
      case "bold":
        return <strong key={index}>{token.text}</strong>;
      case "mention":
        return (
          <span key={index} className="wc-mention">
            {token.text}
          </span>
        );
      default:
        return <Fragment key={index}>{token.text}</Fragment>;
    }
  });
}

export function RoomMessageBody({ body, mentionNames }: { body: string; mentionNames: readonly string[] }) {
  const blocks = roomMessageBlocks(body);
  return (
    <span className="wc-body block text-ui-base break-words text-foreground">
      {blocks.map((block, index) => {
        if (block.kind === "code") {
          return (
            <pre key={index} className="wc-codeblock">
              {block.text}
            </pre>
          );
        }
        if (block.kind === "list") {
          return (
            <ul key={index} className="wc-list">
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>
                  <Inline text={item} mentionNames={mentionNames} />
                </li>
              ))}
            </ul>
          );
        }
        return (
          <span key={index} className="wc-para block whitespace-pre-wrap">
            <Inline text={block.text} mentionNames={mentionNames} />
          </span>
        );
      })}
    </span>
  );
}
