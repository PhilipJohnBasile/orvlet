// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Position-tracking JSON parser for complete documents (specs/json-schema-grammars.md,
// ledger row 1096): every value remembers the character offset it starts at, so schema
// validation can point into the source text.

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface ValueNode {
  value: JsonValue;
  start: number;
  entries?: { key: string; keyStart: number; node: ValueNode }[];
  items?: ValueNode[];
}

// MARK: Position-tracking JSON parser (complete documents)

export class ParseFailure extends Error {
  constructor(
    readonly offset: number,
    readonly expected: string,
  ) {
    super(`expected ${expected} at offset ${offset}`);
  }
}

export function parseJson(text: string): ValueNode {
  let i = 0;
  const fail = (expected: string): never => {
    throw new ParseFailure(i, expected);
  };
  const skipWs = (): void => {
    while (
      i < text.length &&
      (text[i] === " " || text[i] === "\n" || text[i] === "\r" || text[i] === "\t")
    )
      i++;
  };
  const parseString = (): string => {
    // text[i] is the opening quote.
    i++;
    let out = "";
    for (;;) {
      if (i >= text.length) fail("the rest of a string");
      const ch = text[i] as string;
      if (ch === '"') {
        i++;
        return out;
      }
      if (ch === "\\") {
        const esc = text[i + 1];
        if (esc === "u") {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("four hex digits after \\u");
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
        } else if (esc !== undefined && '"\\/bfnrt'.includes(esc)) {
          out += { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" }[
            esc
          ];
          i += 2;
        } else fail("a string escape");
      } else if (ch < " ") fail("a string character (control characters must be escaped)");
      else {
        out += ch;
        i++;
      }
    }
  };
  const parseValue = (): ValueNode => {
    skipWs();
    const start = i;
    const ch = text[i];
    if (ch === "{") {
      i++;
      const entries: NonNullable<ValueNode["entries"]> = [];
      const value: { [key: string]: JsonValue } = {};
      skipWs();
      if (text[i] === "}") {
        i++;
        return { value, start, entries };
      }
      for (;;) {
        skipWs();
        if (text[i] !== '"') fail("an object key");
        const keyStart = i;
        const key = parseString();
        skipWs();
        if (text[i] !== ":") fail("':' after an object key");
        i++;
        const node = parseValue();
        entries.push({ key, keyStart, node });
        value[key] = node.value;
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return { value, start, entries };
        }
        fail("',' or '}' in an object");
      }
    }
    if (ch === "[") {
      i++;
      const items: ValueNode[] = [];
      skipWs();
      if (text[i] === "]") {
        i++;
        return { value: [], start, items };
      }
      for (;;) {
        items.push(parseValue());
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return { value: items.map((n) => n.value), start, items };
        }
        fail("',' or ']' in an array");
      }
    }
    if (ch === '"') return { value: parseString(), start };
    if (ch === "-" || (ch !== undefined && ch >= "0" && ch <= "9")) {
      const match =
        /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i)) ?? fail("a number");
      i += match[0].length;
      return { value: Number(match[0]), start };
    }
    for (const [word, value] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return { value, start };
      }
    }
    return fail("a JSON value");
  };
  const root = parseValue();
  skipWs();
  if (i < text.length) throw new ParseFailure(i, "the end of the document");
  return root;
}
