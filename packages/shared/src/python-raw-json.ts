/**
 * Strict raw-JSON parser and Python-compatible canonicalizer
 * (specs/claim-capsules-and-verifier-receipts.md).
 *
 * Preserves exact JSON numeric lexemes (`0.0`, `12.0`, `1e-05`, `-0.0`) from raw JSON text so
 * Python `json.dumps(obj, sort_keys=True, separators=(",", ":"))` signatures verify byte-for-byte
 * in Node.js even when `JSON.parse()` would collapse `0.0` into integer `0`.
 */

const MAX_RAW_JSON_DEPTH = 128;

type RawJsonNode =
  | { readonly kind: "null"; readonly start: number; readonly end: number }
  | { readonly kind: "boolean"; readonly value: boolean; readonly start: number; readonly end: number }
  | { readonly kind: "number"; readonly raw: string; readonly start: number; readonly end: number }
  | { readonly kind: "string"; readonly value: string; readonly start: number; readonly end: number }
  | { readonly kind: "array"; readonly items: readonly RawJsonNode[]; readonly start: number; readonly end: number }
  | {
      readonly kind: "object";
      readonly entries: ReadonlyMap<string, RawJsonNode>;
      readonly start: number;
      readonly end: number;
    };

export function compareUnicodeCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const cpA = a.codePointAt(i)!;
    const cpB = b.codePointAt(j)!;
    if (cpA !== cpB) return cpA < cpB ? -1 : 1;
    i += cpA > 0xffff ? 2 : 1;
    j += cpB > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

export function escapePythonJsonString(input: string): string {
  let out = '"';
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += "\\\\";
    else if (code === 0x08) out += "\\b";
    else if (code === 0x0c) out += "\\f";
    else if (code === 0x0a) out += "\\n";
    else if (code === 0x0d) out += "\\r";
    else if (code === 0x09) out += "\\t";
    else if (code < 0x20 || code >= 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += input[index]!;
    }
  }
  out += '"';
  return out;
}

class RawJsonParser {
  private pos = 0;
  private readonly len: number;

  constructor(
    private readonly text: string,
    private readonly rejectDuplicateKeys: boolean,
  ) {
    this.len = text.length;
  }

  parseRoot(): RawJsonNode {
    this.skipWs();
    const node = this.parseValue(0);
    this.skipWs();
    if (this.pos !== this.len) {
      throw new Error(`Unexpected trailing character at offset ${this.pos}.`);
    }
    return node;
  }

  private skipWs(): void {
    while (this.pos < this.len) {
      const ch = this.text.charCodeAt(this.pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        this.pos += 1;
      } else {
        break;
      }
    }
  }

  private parseValue(depth: number): RawJsonNode {
    if (depth > MAX_RAW_JSON_DEPTH) throw new Error("JSON nesting depth exceeded.");
    this.skipWs();
    if (this.pos >= this.len) throw new Error("Unexpected end of JSON input.");
    const ch = this.text.charCodeAt(this.pos);
    if (ch === 0x7b) return this.parseObject(depth + 1);
    if (ch === 0x5b) return this.parseArray(depth + 1);
    if (ch === 0x22) return this.parseString();
    if (ch === 0x74) return this.parseLiteral("true", true);
    if (ch === 0x66) return this.parseLiteral("false", false);
    if (ch === 0x6e) return this.parseNull();
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) return this.parseNumber();
    throw new Error(`Unexpected token at offset ${this.pos}.`);
  }

  private parseLiteral(expected: "true" | "false", value: boolean): RawJsonNode {
    const start = this.pos;
    if (!this.text.startsWith(expected, this.pos)) throw new Error(`Invalid literal at offset ${start}.`);
    this.pos += expected.length;
    return { kind: "boolean", value, start, end: this.pos };
  }

  private parseNull(): RawJsonNode {
    const start = this.pos;
    if (!this.text.startsWith("null", this.pos)) throw new Error(`Invalid literal at offset ${start}.`);
    this.pos += 4;
    return { kind: "null", start, end: this.pos };
  }

  private parseString(): Extract<RawJsonNode, { kind: "string" }> {
    const start = this.pos;
    this.pos += 1; // opening quote
    while (this.pos < this.len) {
      const ch = this.text.charCodeAt(this.pos);
      if (ch === 0x22) {
        this.pos += 1;
        const raw = this.text.slice(start, this.pos);
        const value = JSON.parse(raw) as string;
        return { kind: "string", value, start, end: this.pos };
      }
      if (ch === 0x5c) {
        this.pos += 2;
        continue;
      }
      if (ch < 0x20) throw new Error(`Unescaped control character in string at offset ${this.pos}.`);
      this.pos += 1;
    }
    throw new Error(`Unterminated JSON string starting at offset ${start}.`);
  }

  private parseNumber(): Extract<RawJsonNode, { kind: "number" }> {
    const start = this.pos;
    if (this.text.charCodeAt(this.pos) === 0x2d) this.pos += 1;
    if (this.pos >= this.len) throw new Error(`Invalid number at offset ${start}.`);
    const first = this.text.charCodeAt(this.pos);
    if (first === 0x30) {
      this.pos += 1;
    } else if (first >= 0x31 && first <= 0x39) {
      while (this.pos < this.len) {
        const d = this.text.charCodeAt(this.pos);
        if (d >= 0x30 && d <= 0x39) this.pos += 1;
        else break;
      }
    } else {
      throw new Error(`Invalid number at offset ${start}.`);
    }
    if (this.pos < this.len && this.text.charCodeAt(this.pos) === 0x2e) {
      this.pos += 1;
      const fracStart = this.pos;
      while (this.pos < this.len) {
        const d = this.text.charCodeAt(this.pos);
        if (d >= 0x30 && d <= 0x39) this.pos += 1;
        else break;
      }
      if (this.pos === fracStart) throw new Error(`Invalid fractional number at offset ${start}.`);
    }
    if (this.pos < this.len) {
      const exp = this.text.charCodeAt(this.pos);
      if (exp === 0x65 || exp === 0x45) {
        this.pos += 1;
        if (this.pos < this.len) {
          const signCh = this.text.charCodeAt(this.pos);
          if (signCh === 0x2b || signCh === 0x2d) this.pos += 1;
        }
        const expStart = this.pos;
        while (this.pos < this.len) {
          const d = this.text.charCodeAt(this.pos);
          if (d >= 0x30 && d <= 0x39) this.pos += 1;
          else break;
        }
        if (this.pos === expStart) throw new Error(`Invalid exponent at offset ${start}.`);
      }
    }
    const raw = this.text.slice(start, this.pos);
    if (!Number.isFinite(Number(raw))) throw new Error(`Non-finite JSON number at offset ${start}.`);
    return { kind: "number", raw, start, end: this.pos };
  }

  private parseArray(depth: number): Extract<RawJsonNode, { kind: "array" }> {
    const start = this.pos;
    this.pos += 1; // '['
    this.skipWs();
    const items: RawJsonNode[] = [];
    if (this.pos < this.len && this.text.charCodeAt(this.pos) === 0x5d) {
      this.pos += 1;
      return { kind: "array", items, start, end: this.pos };
    }
    for (;;) {
      items.push(this.parseValue(depth));
      this.skipWs();
      if (this.pos >= this.len) throw new Error(`Unterminated array at offset ${start}.`);
      const ch = this.text.charCodeAt(this.pos);
      if (ch === 0x5d) {
        this.pos += 1;
        return { kind: "array", items, start, end: this.pos };
      }
      if (ch !== 0x2c) throw new Error(`Expected ',' or ']' at offset ${this.pos}.`);
      this.pos += 1;
    }
  }

  private parseObject(depth: number): Extract<RawJsonNode, { kind: "object" }> {
    const start = this.pos;
    this.pos += 1; // '{'
    this.skipWs();
    const entries = new Map<string, RawJsonNode>();
    if (this.pos < this.len && this.text.charCodeAt(this.pos) === 0x7d) {
      this.pos += 1;
      return { kind: "object", entries, start, end: this.pos };
    }
    for (;;) {
      this.skipWs();
      if (this.pos >= this.len || this.text.charCodeAt(this.pos) !== 0x22) {
        throw new Error(`Expected string key at offset ${this.pos}.`);
      }
      const key = this.parseString().value;
      if (this.rejectDuplicateKeys && entries.has(key)) {
        throw new Error(`Duplicate JSON object key ${JSON.stringify(key)}.`);
      }
      this.skipWs();
      if (this.pos >= this.len || this.text.charCodeAt(this.pos) !== 0x3a) {
        throw new Error(`Expected ':' after key at offset ${this.pos}.`);
      }
      this.pos += 1;
      const value = this.parseValue(depth);
      entries.set(key, value);
      this.skipWs();
      if (this.pos >= this.len) throw new Error(`Unterminated object at offset ${start}.`);
      const ch = this.text.charCodeAt(this.pos);
      if (ch === 0x7d) {
        this.pos += 1;
        return { kind: "object", entries, start, end: this.pos };
      }
      if (ch !== 0x2c) throw new Error(`Expected ',' or '}' at offset ${this.pos}.`);
      this.pos += 1;
    }
  }
}

function serializeRawPythonJsonNode(node: RawJsonNode, omitKeys?: ReadonlySet<string>): string {
  switch (node.kind) {
    case "null":
      return "null";
    case "boolean":
      return node.value ? "true" : "false";
    case "number":
      return node.raw;
    case "string":
      return escapePythonJsonString(node.value);
    case "array":
      return `[${node.items.map((item) => serializeRawPythonJsonNode(item)).join(",")}]`;
    case "object": {
      const keys = [...node.entries.keys()]
        .filter((key) => !omitKeys?.has(key))
        .sort(compareUnicodeCodePoints);
      return `{${keys.map((key) => `${escapePythonJsonString(key)}:${serializeRawPythonJsonNode(node.entries.get(key)!)}`).join(",")}}`;
    }
  }
}

/**
 * Canonicalizes raw JSON text byte-for-byte identically to Python's
 * `json.dumps(obj, sort_keys=True, separators=(",", ":"))` while preserving exact raw numeric
 * lexemes (`0.0`, `12.0`, etc.) and rejecting duplicate keys inside objects.
 */
export function canonicalizeRawPythonJson(
  rawJsonText: string,
  omitTopLevelKeys?: ReadonlySet<string>,
): string {
  const root = new RawJsonParser(rawJsonText, true).parseRoot();
  if (omitTopLevelKeys && omitTopLevelKeys.size > 0 && root.kind !== "object") {
    throw new Error("Expected a top-level JSON object when omitting keys.");
  }
  return serializeRawPythonJsonNode(root, omitTopLevelKeys);
}

/**
 * Extracts the exact raw JSON source slice for a nested path (e.g. `["receipt", "verifierReceipt"]`)
 * without losing numeric float lexemes through `JSON.parse()`. Returns `null` when absent or invalid.
 */
export function extractRawJsonSubtree(
  rawJsonText: string,
  path: readonly (string | number)[],
): string | null {
  try {
    let current = new RawJsonParser(rawJsonText, false).parseRoot();
    for (const segment of path) {
      if (typeof segment === "string") {
        if (current.kind !== "object") return null;
        const next = current.entries.get(segment);
        if (!next) return null;
        current = next;
      } else {
        if (current.kind !== "array" || segment < 0 || segment >= current.items.length) return null;
        current = current.items[segment]!;
      }
    }
    return rawJsonText.slice(current.start, current.end);
  } catch {
    return null;
  }
}
