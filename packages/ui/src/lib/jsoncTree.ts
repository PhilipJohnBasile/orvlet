// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A tolerant JSON / JSONC reader for the file preview's tree (specs/file-preview.md, "JSON tree").
// Comments and trailing commas are accepted and reported; every node carries its JSON pointer
// (RFC 6901) and the 1-based line it starts on, so a comment can be anchored to either. Pure.

export type JsonNodeKind = "object" | "array" | "string" | "number" | "boolean" | "null";

export interface JsonNode {
  /** RFC 6901 pointer ("" for the root). */
  pointer: string;
  /** Object key or array index; null for the root. */
  key: string | null;
  kind: JsonNodeKind;
  /** The scalar as written (strings unquoted); absent for containers. */
  text?: string;
  /** 1-based line the node starts on. */
  line: number;
  children: JsonNode[];
}

export type JsonTreeResult =
  | { ok: true; root: JsonNode; strict: boolean; notices: string[] }
  | { ok: false; error: string; line: number };

export const JSON_TREE_MAX_NODES = 50_000;

class Failure extends Error {
  constructor(message: string, readonly line: number) {
    super(message);
  }
}

export function escapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~/gu, "~0").replace(/\//gu, "~1");
}

/** Finds the node a pointer names, or null. */
export function findJsonNode(root: JsonNode, pointer: string): JsonNode | null {
  if (root.pointer === pointer) return root;
  for (const child of root.children) {
    if (pointer === child.pointer || pointer.startsWith(`${child.pointer}/`)) return findJsonNode(child, pointer);
  }
  return null;
}

export function parseJsonTree(source: string): JsonTreeResult {
  let index = 0;
  let line = 1;
  let sawComment = false;
  let sawTrailingComma = false;
  let nodes = 0;

  const fail = (message: string): never => {
    throw new Failure(message, line);
  };
  const skip = (): void => {
    for (;;) {
      const char = source[index];
      if (char === "\n") {
        line += 1;
        index += 1;
      } else if (char === " " || char === "\t" || char === "\r" || char === "﻿") {
        index += 1;
      } else if (char === "/" && source[index + 1] === "/") {
        sawComment = true;
        while (index < source.length && source[index] !== "\n") index += 1;
      } else if (char === "/" && source[index + 1] === "*") {
        sawComment = true;
        index += 2;
        while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
          if (source[index] === "\n") line += 1;
          index += 1;
        }
        if (index >= source.length) fail("A comment is never closed.");
        index += 2;
      } else {
        return;
      }
    }
  };
  const readString = (): string => {
    index += 1;
    let out = "";
    for (;;) {
      const char = source[index];
      if (char === undefined || char === "\n") return fail("A string is never closed.");
      index += 1;
      if (char === '"') return out;
      if (char !== "\\") {
        out += char;
        continue;
      }
      const next = source[index];
      index += 1;
      const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", '"': '"', "\\": "\\", "/": "/" };
      if (next !== undefined && next in simple) out += simple[next];
      else if (next === "u" && /^[0-9a-fA-F]{4}$/u.test(source.slice(index, index + 4))) {
        out += String.fromCharCode(Number.parseInt(source.slice(index, index + 4), 16));
        index += 4;
      } else fail("A string has an invalid escape.");
    }
  };
  const make = (pointer: string, key: string | null, kind: JsonNodeKind, startLine: number, text?: string): JsonNode => {
    nodes += 1;
    if (nodes > JSON_TREE_MAX_NODES) fail(`The file has more than ${JSON_TREE_MAX_NODES} values.`);
    return { pointer, key, kind, line: startLine, children: [], ...(text === undefined ? {} : { text }) };
  };
  const readValue = (pointer: string, key: string | null): JsonNode => {
    skip();
    const startLine = line;
    const char = source[index];
    if (char === "{") return readContainer("object", pointer, key, startLine, "}");
    if (char === "[") return readContainer("array", pointer, key, startLine, "]");
    if (char === '"') return make(pointer, key, "string", startLine, readString());
    const literal = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/u.exec(source.slice(index, index + 64));
    if (!literal) return fail(char === undefined ? "The file ends too early." : `Unexpected "${char}".`);
    index += literal[0].length;
    const kind: JsonNodeKind = literal[0] === "true" || literal[0] === "false" ? "boolean" : literal[0] === "null" ? "null" : "number";
    return make(pointer, key, kind, startLine, literal[0]);
  };
  const readContainer = (kind: "object" | "array", pointer: string, key: string | null, startLine: number, close: string): JsonNode => {
    const node = make(pointer, key, kind, startLine);
    index += 1;
    for (;;) {
      skip();
      if (source[index] === close) {
        index += 1;
        return node;
      }
      let childKey: string;
      if (kind === "object") {
        if (source[index] !== '"') return fail("An object key must be a string.");
        childKey = readString();
        skip();
        if (source[index] !== ":") return fail('Expected ":" after an object key.');
        index += 1;
      } else {
        childKey = String(node.children.length);
      }
      node.children.push(readValue(`${pointer}/${escapeJsonPointerSegment(childKey)}`, childKey));
      skip();
      if (source[index] === ",") {
        index += 1;
        skip();
        if (source[index] === close) sawTrailingComma = true;
      } else if (source[index] !== close) {
        return fail(`Expected "," or "${close}".`);
      }
    }
  };

  try {
    const root = readValue("", null);
    skip();
    if (index < source.length) fail("There is more text after the value.");
    const notices: string[] = [];
    if (sawComment) notices.push("This file has comments.");
    if (sawTrailingComma) notices.push("This file has trailing commas.");
    return { ok: true, root, strict: notices.length === 0, notices };
  } catch (error) {
    if (error instanceof Failure) return { ok: false, error: error.message, line: error.line };
    throw error;
  }
}
