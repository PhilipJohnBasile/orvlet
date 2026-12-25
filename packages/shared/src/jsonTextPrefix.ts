// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Prefix scanner for still-arriving JSON text (specs/json-schema-grammars.md, ledger
// row 1096): a syntax-only judgment, re-exported by jsonSchemaGrammar.ts.

export interface JsonPrefixCheck {
  state: "complete" | "viable" | "broken";
  /** Where the text stopped being a JSON prefix (`broken`), or its length otherwise. */
  offset: number;
  /** Token categories that could legally appear at `offset`. Empty when complete. */
  expected: string[];
}

// MARK: Prefix scanner for still-arriving text (JSON syntax only)

type Scan =
  | { kind: "done"; next: number }
  | { kind: "partial"; expected: string[] }
  | { kind: "broken"; offset: number; expected: string[] };

function scanString(text: string, from: number): Scan {
  let i = from + 1;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '"') return { kind: "done", next: i + 1 };
    if (ch === "\\") {
      const esc = text[i + 1];
      if (esc === undefined) return { kind: "partial", expected: ["string escape"] };
      if (esc === "u") {
        const hex = text.slice(i + 2, i + 6);
        if (hex.length < 4) {
          return /^[0-9a-fA-F]*$/.test(hex)
            ? { kind: "partial", expected: ["hex digit"] }
            : {
                kind: "broken",
                offset: i + 2 + hex.search(/[^0-9a-fA-F]/),
                expected: ["hex digit"],
              };
        }
        if (!/^[0-9a-fA-F]{4}$/.test(hex))
          return {
            kind: "broken",
            offset: i + 2 + hex.search(/[^0-9a-fA-F]/),
            expected: ["hex digit"],
          };
        i += 6;
      } else if ('"\\/bfnrt'.includes(esc)) i += 2;
      else return { kind: "broken", offset: i + 1, expected: ["string escape"] };
    } else if (ch < " ") return { kind: "broken", offset: i, expected: ["string character"] };
    else i++;
  }
  return { kind: "partial", expected: ["string character", "'\"'"] };
}

function scanNumber(text: string, from: number): Scan {
  let i = from;
  const digit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";
  if (text[i] === "-") {
    i++;
    if (i >= text.length) return { kind: "partial", expected: ["digit"] };
    if (!digit(text[i])) return { kind: "broken", offset: i, expected: ["digit"] };
  }
  if (text[i] === "0") i++;
  else while (digit(text[i])) i++;
  if (text[i] === ".") {
    i++;
    if (i >= text.length) return { kind: "partial", expected: ["digit"] };
    if (!digit(text[i])) return { kind: "broken", offset: i, expected: ["digit"] };
    while (digit(text[i])) i++;
  }
  if (text[i] === "e" || text[i] === "E") {
    i++;
    if (text[i] === "+" || text[i] === "-") i++;
    if (i >= text.length) return { kind: "partial", expected: ["digit"] };
    if (!digit(text[i])) return { kind: "broken", offset: i, expected: ["digit"] };
    while (digit(text[i])) i++;
  }
  return { kind: "done", next: i };
}

function scanLiteral(text: string, from: number, word: string): Scan {
  for (let k = 0; k < word.length; k++) {
    if (from + k >= text.length) return { kind: "partial", expected: [`'${word}'`] };
    if (text[from + k] !== word[k])
      return { kind: "broken", offset: from + k, expected: [`'${word}'`] };
  }
  return { kind: "done", next: from + word.length };
}

/**
 * Judge still-arriving JSON text: `complete` (one document, nothing after it), `viable`
 * (a prefix of some JSON document), or `broken` at the reported offset. This is a syntax
 * judgment only; it says nothing about any schema.
 */
export function checkJsonPrefix(text: string): JsonPrefixCheck {
  type Frame =
    | "object-start"
    | "object-key"
    | "object-colon"
    | "object-value"
    | "object-after"
    | "array-start"
    | "array-value"
    | "array-after";
  const stack: Frame[] = [];
  let i = 0;
  let rootDone = false;
  const broken = (offset: number, expected: string[]): JsonPrefixCheck => ({
    state: "broken",
    offset,
    expected,
  });
  const viable = (expected: string[]): JsonPrefixCheck => ({
    state: "viable",
    offset: text.length,
    expected,
  });
  const skipWs = (): void => {
    while (i < text.length && " \n\r\t".includes(text[i] as string)) i++;
  };
  const afterValue = (): void => {
    const top = stack[stack.length - 1];
    if (top === "object-value") stack[stack.length - 1] = "object-after";
    else if (top === "array-start" || top === "array-value")
      stack[stack.length - 1] = "array-after";
    else rootDone = true;
  };
  for (;;) {
    skipWs();
    if (rootDone) {
      return i >= text.length
        ? { state: "complete", offset: text.length, expected: [] }
        : broken(i, ["end of document"]);
    }
    const top = stack[stack.length - 1];
    if (i >= text.length) {
      switch (top) {
        case undefined:
          return viable(["value"]);
        case "object-start":
          return viable(["object key", "'}'"]);
        case "object-key":
          return viable(["object key"]);
        case "object-colon":
          return viable(["':'"]);
        case "object-after":
          return viable([", or }"]);
        case "array-start":
          return viable(["value", "']'"]);
        case "array-after":
          return viable([", or ]"]);
        default:
          return viable(["value"]);
      }
    }
    const ch = text[i] as string;
    if (top === "object-start" || top === "object-key") {
      if (top === "object-start" && ch === "}") {
        i++;
        stack.pop();
        afterValue();
        continue;
      }
      if (ch !== '"')
        return broken(i, top === "object-start" ? ["object key", "'}'"] : ["object key"]);
      const scan = scanString(text, i);
      if (scan.kind === "partial") return viable(scan.expected);
      if (scan.kind === "broken") return broken(scan.offset, scan.expected);
      i = scan.next;
      stack[stack.length - 1] = "object-colon";
      continue;
    }
    if (top === "object-colon") {
      if (ch !== ":") return broken(i, ["':'"]);
      i++;
      stack[stack.length - 1] = "object-value";
      continue;
    }
    if (top === "object-after" || top === "array-after") {
      const close = top === "object-after" ? "}" : "]";
      if (ch === ",") {
        i++;
        stack[stack.length - 1] = top === "object-after" ? "object-key" : "array-value";
        continue;
      }
      if (ch === close) {
        i++;
        stack.pop();
        afterValue();
        continue;
      }
      return broken(i, [`, or ${close}`]);
    }
    if (top === "array-start" && ch === "]") {
      i++;
      stack.pop();
      afterValue();
      continue;
    }
    // A value is expected here (root, object-value, array-start or array-value).
    const expectedHere = top === "array-start" ? ["value", "']'"] : ["value"];
    if (ch === "{") {
      i++;
      stack.push("object-start");
    } else if (ch === "[") {
      i++;
      stack.push("array-start");
    } else if (
      ch === '"' ||
      ch === "-" ||
      (ch >= "0" && ch <= "9") ||
      ch === "t" ||
      ch === "f" ||
      ch === "n"
    ) {
      const scan =
        ch === '"'
          ? scanString(text, i)
          : ch === "t"
            ? scanLiteral(text, i, "true")
            : ch === "f"
              ? scanLiteral(text, i, "false")
              : ch === "n"
                ? scanLiteral(text, i, "null")
                : scanNumber(text, i);
      if (scan.kind === "partial") return viable(scan.expected);
      if (scan.kind === "broken") return broken(scan.offset, scan.expected);
      i = scan.next;
      afterValue();
    } else return broken(i, expectedHere);
  }
}
