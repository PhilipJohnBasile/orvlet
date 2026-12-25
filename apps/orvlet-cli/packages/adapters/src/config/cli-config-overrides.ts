import type { RuntimeConfigPatch } from "@orvlet/contracts";
import { parseCliConfigPatch } from "./schema.js";

export interface CliConfigOverrideInput {
  assignments?: readonly string[];
  enable?: readonly string[];
  disable?: readonly string[];
}

const FEATURES = new Set(["mcp", "subagent", "memory", "skill", "compact", "rewind"]);
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const own = (value: object, key: string): boolean => Object.hasOwn(value, key);
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Parse explicit argv values only. No file I/O, environment expansion, or secret-bearing errors. */
export function parseCliConfigOverrides(
  input: CliConfigOverrideInput,
): RuntimeConfigPatch | undefined {
  const assignments = input.assignments ?? [];
  const enabled = input.enable ?? [];
  const disabled = input.disable ?? [];
  const all = [...assignments, ...enabled, ...disabled];
  if (!all.length) return undefined;
  if (
    all.length > 64 ||
    all.some((value) => typeof value !== "string") ||
    all.reduce((bytes, value) => bytes + Buffer.byteLength(value, "utf8"), 0) > 65_536
  ) {
    throw new Error("Configuration overrides exceed the 64-item or 64 KiB limit.");
  }
  const patch: Record<string, unknown> = Object.create(null);
  const paths: string[] = [];
  for (const assignment of assignments) {
    const separator = assignment.indexOf("=");
    if (separator < 1)
      throw new Error("--config requires a dotted key followed by = and a JSON value.");
    const path = assignment.slice(0, separator);
    const parts = path.split(".");
    if (
      path.length > 256 ||
      parts.length > 12 ||
      parts.some(
        (part) =>
          !part ||
          part.trim() !== part ||
          [...part].some(
            (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
          ) ||
          UNSAFE_KEYS.has(part),
      )
    ) {
      throw new Error("Invalid configuration override path.");
    }
    if (
      paths.some(
        (previous) =>
          previous !== path && (previous.startsWith(`${path}.`) || path.startsWith(`${previous}.`)),
      )
    ) {
      throw new Error("Configuration overrides cannot combine parent and child paths.");
    }
    let value: unknown;
    try {
      value = JSON.parse(assignment.slice(separator + 1));
    } catch {
      throw new Error("Invalid configuration override JSON; strings need JSON quotes.");
    }
    validateTree(value);
    let parent = patch;
    for (const part of parts.slice(0, -1)) {
      if (!own(parent, part)) parent[part] = Object.create(null);
      if (!object(parent[part])) throw new Error("Conflicting configuration override paths.");
      parent = parent[part];
    }
    parent[parts.at(-1)!] = value;
    paths.push(path);
  }
  for (const [names, value] of [
    [enabled, true],
    [disabled, false],
  ] as const) {
    for (const name of names) {
      if (!FEATURES.has(name))
        throw new Error("Unsupported feature switch. Supported: mcp, subagent, memory, skill, compact, rewind.");
      if (!own(patch, "features")) patch.features = Object.create(null);
      if (!object(patch.features)) throw new Error("Invalid feature configuration override.");
      if (own(patch.features, name) && patch.features[name] !== value) {
        throw new Error("Conflicting configuration override and feature switches.");
      }
      patch.features[name] = value;
    }
  }
  validateTree(patch);
  const result = parseCliConfigPatch(patch);
  if (result.permission?.mode === "auto") {
    throw new Error("CLI permission modes are build, edit, plan, or yolo; auto is unsupported.");
  }
  return result;
}

function validateTree(value: unknown): void {
  let count = 0;
  const visit = (node: unknown, depth: number): void => {
    if (++count > 5_000 || depth > 12)
      throw new Error("Configuration override nesting or size exceeds the limit.");
    if (typeof node === "number" && !Number.isFinite(node))
      throw new Error("Configuration override numbers must be finite.");
    if (!node || typeof node !== "object") return;
    for (const [key, child] of Object.entries(node)) {
      if (UNSAFE_KEYS.has(key)) throw new Error("Unsafe configuration override key.");
      visit(child, depth + 1);
    }
  };
  visit(value, 0);
}
