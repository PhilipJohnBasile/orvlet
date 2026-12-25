/**
 * Applies the difference between a parsed JSON document and its rewritten copy to the original text, so
 * only the changed keys, strings and removed members are touched. Numbers, formatting, escapes and every
 * unchanged member keep their exact bytes (JSON.parse/JSON.stringify would round large numbers and reformat
 * the file). Used by the one-time retired-identifier file migration (specs/orvlet-identity.md).
 */
import { isDeepStrictEqual } from "node:util";

interface ScalarSpan {
  kind: "scalar";
  start: number;
  end: number;
}
interface ArraySpan {
  kind: "array";
  start: number;
  end: number;
  items: JsonSpan[];
}
interface MemberSpan {
  start: number;
  keyEnd: number;
  key: string;
  value: JsonSpan;
}
interface ObjectSpan {
  kind: "object";
  start: number;
  end: number;
  members: MemberSpan[];
}
type JsonSpan = ScalarSpan | ArraySpan | ObjectSpan;

class JsonSpanParser {
  private index = 0;
  constructor(private readonly text: string) {}

  parseDocument(): JsonSpan {
    this.skipWhitespace();
    const value = this.parseValue();
    this.skipWhitespace();
    if (this.index !== this.text.length) throw new Error("unexpected trailing content");
    return value;
  }

  private skipWhitespace(): void {
    while (this.index < this.text.length && /[ \t\n\r﻿]/.test(this.text[this.index]!)) this.index++;
  }

  private parseValue(): JsonSpan {
    const char = this.text[this.index];
    if (char === "{") return this.parseObject();
    if (char === "[") return this.parseArray();
    const start = this.index;
    if (char === '"') this.skipString();
    else {
      while (this.index < this.text.length && !/[\s,\]}]/.test(this.text[this.index]!)) this.index++;
      if (this.index === start) throw new Error("expected a value");
    }
    return { kind: "scalar", start, end: this.index };
  }

  private skipString(): void {
    this.index++;
    while (this.index < this.text.length) {
      const char = this.text[this.index];
      if (char === "\\") this.index += 2;
      else if (char === '"') {
        this.index++;
        return;
      } else this.index++;
    }
    throw new Error("unterminated string");
  }

  private expect(char: string): void {
    if (this.text[this.index] !== char) throw new Error(`expected ${char}`);
    this.index++;
  }

  private parseArray(): ArraySpan {
    const start = this.index;
    this.expect("[");
    const items: JsonSpan[] = [];
    this.skipWhitespace();
    if (this.text[this.index] === "]") {
      this.index++;
      return { kind: "array", start, end: this.index, items };
    }
    for (;;) {
      this.skipWhitespace();
      items.push(this.parseValue());
      this.skipWhitespace();
      if (this.text[this.index] === ",") {
        this.index++;
        continue;
      }
      this.expect("]");
      return { kind: "array", start, end: this.index, items };
    }
  }

  private parseObject(): ObjectSpan {
    const start = this.index;
    this.expect("{");
    const members: MemberSpan[] = [];
    this.skipWhitespace();
    if (this.text[this.index] === "}") {
      this.index++;
      return { kind: "object", start, end: this.index, members };
    }
    for (;;) {
      this.skipWhitespace();
      const memberStart = this.index;
      if (this.text[this.index] !== '"') throw new Error("expected a key");
      this.skipString();
      const keyEnd = this.index;
      const key = JSON.parse(this.text.slice(memberStart, keyEnd)) as string;
      this.skipWhitespace();
      this.expect(":");
      this.skipWhitespace();
      members.push({ start: memberStart, keyEnd, key, value: this.parseValue() });
      this.skipWhitespace();
      if (this.text[this.index] === ",") {
        this.index++;
        continue;
      }
      this.expect("}");
      return { kind: "object", start, end: this.index, members };
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Thrown when the rewrite is not one this editor can express; the caller leaves the file unchanged. */
export class UnsupportedJsonEditError extends Error {}

function memberEnd(member: MemberSpan): number {
  return member.value.end;
}

/** Keeps a subset of members/items, reusing the original separators and surrounding whitespace. */
function joinKept(
  text: string,
  container: { start: number; end: number },
  spans: Array<{ start: number; end: number }>,
  rendered: Array<string | undefined>,
): string {
  const open = text[container.start]!;
  const close = text[container.end - 1]!;
  const kept = rendered.flatMap((value) => (value === undefined ? [] : [value]));
  if (kept.length === 0) return `${open}${close}`;
  const first = spans[0]!;
  const last = spans[spans.length - 1]!;
  const leading = text.slice(container.start + 1, first.start);
  const trailing = text.slice(last.end, container.end - 1);
  const separator = spans.length > 1 ? text.slice(spans[0]!.end, spans[1]!.start) : ", ";
  return `${open}${leading}${kept.join(separator)}${trailing}${close}`;
}

function render(text: string, span: JsonSpan, original: unknown, next: unknown): string {
  if (span.kind === "scalar") {
    if (Object.is(original, next)) return text.slice(span.start, span.end);
    if (typeof original === "string" && typeof next === "string") return JSON.stringify(next);
    throw new UnsupportedJsonEditError("a non-string value changed");
  }
  if (span.kind === "array") {
    if (!Array.isArray(original) || !Array.isArray(next)) throw new UnsupportedJsonEditError("shape changed");
    if (span.items.length !== original.length) throw new UnsupportedJsonEditError("array length mismatch");
    if (next.length === original.length) {
      let out = text.slice(span.start, span.items[0]?.start ?? span.end);
      span.items.forEach((item, index) => {
        out += render(text, item, original[index], next[index]);
        const following = span.items[index + 1];
        out += text.slice(item.end, following ? following.start : span.end);
      });
      return span.items.length === 0 ? text.slice(span.start, span.end) : out;
    }
    // Removed items: keep the others in order, unchanged.
    let cursor = 0;
    const rendered = span.items.map((item, index) => {
      if (cursor < next.length && isDeepStrictEqual(original[index], next[cursor])) {
        cursor++;
        return text.slice(item.start, item.end);
      }
      return undefined;
    });
    if (cursor !== next.length) throw new UnsupportedJsonEditError("array items changed and were removed");
    return joinKept(text, span, span.items, rendered);
  }
  if (!isRecord(original) || !isRecord(next)) throw new UnsupportedJsonEditError("shape changed");
  const originalKeys = Object.keys(original);
  const nextKeys = Object.keys(next);
  if (span.members.length !== originalKeys.length) {
    throw new UnsupportedJsonEditError("duplicate keys");
  }
  const memberSpans = span.members.map((member) => ({ start: member.start, end: memberEnd(member) }));
  if (nextKeys.length === originalKeys.length) {
    // Renamed keys keep their position; pair them in order (JavaScript orders integer-like keys first,
    // so matching is by name, never by index).
    const removed = originalKeys.filter((key) => !Object.hasOwn(next, key));
    const added = nextKeys.filter((key) => !Object.hasOwn(original, key));
    if (removed.length !== added.length) throw new UnsupportedJsonEditError("keys changed");
    const renamed = new Map(removed.map((key, index) => [key, added[index]!]));
    let out = text.slice(span.start, span.members[0]?.start ?? span.end);
    span.members.forEach((member, index) => {
      const nextKey = renamed.get(member.key) ?? member.key;
      out += nextKey === member.key ? text.slice(member.start, member.keyEnd) : JSON.stringify(nextKey);
      out += text.slice(member.keyEnd, member.value.start);
      out += render(text, member.value, original[member.key], next[nextKey]);
      const following = span.members[index + 1];
      out += text.slice(memberEnd(member), following ? following.start : span.end);
    });
    return span.members.length === 0 ? text.slice(span.start, span.end) : out;
  }
  // Removed members: the others are kept with their keys and values unchanged.
  const rendered = span.members.map((member) =>
    Object.hasOwn(next, member.key) && isDeepStrictEqual(original[member.key], next[member.key])
      ? text.slice(member.start, memberEnd(member))
      : undefined,
  );
  if (rendered.filter((value) => value !== undefined).length !== nextKeys.length) {
    throw new UnsupportedJsonEditError("members changed and were removed");
  }
  return joinKept(text, span, memberSpans, rendered);
}

/**
 * Returns `originalText` with only the differences between `original` (its parse) and `next` applied.
 * Throws UnsupportedJsonEditError when the text cannot be edited losslessly (for example duplicate keys);
 * the result is verified to parse to `next`.
 */
export function applyJsonRewriteToText(originalText: string, original: unknown, next: unknown): string {
  let span: JsonSpan;
  try {
    span = new JsonSpanParser(originalText).parseDocument();
  } catch (error) {
    throw new UnsupportedJsonEditError(error instanceof Error ? error.message : String(error));
  }
  const edited =
    originalText.slice(0, span.start) + render(originalText, span, original, next) + originalText.slice(span.end);
  if (!isDeepStrictEqual(JSON.parse(edited), next)) {
    throw new UnsupportedJsonEditError("edited text does not match the rewrite");
  }
  return edited;
}
