// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3149: LaTeX delimiters other than `$...$` and `$$...$$`. `\(...\)` becomes `$...$`, `\[...\]` becomes a
// `$$` block and a ```math fence becomes a `$$` block. Code spans and other fences are left alone, and an
// escaped dollar sign (`\$`) stays literal. Pure.

const FENCE = /^(\s{0,3})(`{3,}|~{3,})(.*)$/u;

function convertInline(text: string): string {
  // Block form first so a display formula is not split by the inline rule.
  let output = text.replace(/\\\[([\s\S]+?)\\\]/gu, (_match, tex: string) => `\n$$\n${tex.trim()}\n$$\n`);
  output = output.replace(/\\\(([^\n]+?)\\\)/gu, (_match, tex: string) => `$${tex.trim()}$`);
  return output;
}

function convertOutsideInlineCode(line: string): string {
  let result = "";
  let cursor = 0;
  while (cursor < line.length) {
    const start = line.indexOf("`", cursor);
    if (start === -1) return result + convertInline(line.slice(cursor));
    result += convertInline(line.slice(cursor, start));
    let end = start + 1;
    while (line[end] === "`") end += 1;
    const marker = line.slice(start, end);
    const close = line.indexOf(marker, end);
    if (close === -1) return result + line.slice(start);
    result += line.slice(start, close + marker.length);
    cursor = close + marker.length;
  }
  return result;
}

export function normalizeBackslashMath(markdown: string): string {
  if (!markdown.includes("\\(") && !markdown.includes("\\[") && !/^\s{0,3}(`{3,}|~{3,})\s*(math|latex|tex)\b/imu.test(markdown)) return markdown;
  const lines = markdown.split("\n");
  const output: string[] = [];
  let fence: { marker: string; length: number; math: boolean } | null = null;
  let buffer = "";
  // A display formula may span lines, so ordinary text is converted one paragraph at a time.
  const flush = () => {
    if (buffer) output.push(...convertOutsideInlineCode(buffer).split("\n"));
    buffer = "";
  };
  for (const line of lines) {
    const match = FENCE.exec(line);
    if (fence) {
      if (match && match[2]![0] === fence.marker[0] && match[2]!.length >= fence.length && match[3]!.trim() === "") {
        output.push(fence.math ? "$$" : line);
        fence = null;
      } else output.push(line);
      continue;
    }
    if (match) {
      flush();
      const language = match[3]!.trim().toLowerCase();
      const math = language === "math" || language === "latex" || language === "tex";
      fence = { marker: match[2]!, length: match[2]!.length, math };
      output.push(math ? "$$" : line);
      continue;
    }
    if (line.trim() === "") {
      flush();
      output.push(line);
      continue;
    }
    buffer = buffer ? `${buffer}\n${line}` : line;
  }
  flush();
  return output.join("\n");
}
