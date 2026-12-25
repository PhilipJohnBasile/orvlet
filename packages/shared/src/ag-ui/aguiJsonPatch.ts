/**
 * A minimal RFC 6902 JSON Patch applier for the AG-UI STATE_DELTA mirror
 * (specs/ag-ui-agents.md, "State"). Clean-room implementation of the six operations the protocol
 * carries, applied atomically: a patch either applies completely or leaves the mirror untouched and
 * reports which operation failed. Pure: no I/O.
 */
import type { AguiJsonPatchOperation } from "./aguiValues.js";

export type AguiPatchResult =
  | { readonly ok: true; readonly state: unknown }
  | { readonly ok: false; readonly problem: string };

/** RFC 6901 pointer → path tokens; `""` (the whole document) yields an empty path. */
function tokens(pointer: string): string[] | undefined {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) return undefined;
  const out: string[] = [];
  for (const token of pointer.slice(1).split("/")) {
    // An unescaped `~` not followed by 0 or 1 is not a JSON Pointer (RFC 6901).
    if (/~(?![01])/u.test(token)) return undefined;
    out.push(token.replace(/~1/gu, "/").replace(/~0/gu, "~"));
  }
  return out;
}

/** Walks `path` (all but the last token) and returns its container parent, or undefined. */
function parentOf(root: unknown, path: readonly string[]): Record<string, unknown> | unknown[] | undefined {
  let current: unknown = root;
  for (const token of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = Array.isArray(current) ? current[Number(token)] : (current as Record<string, unknown>)[token];
  }
  return typeof current === "object" && current !== null ? (current as Record<string, unknown> | unknown[]) : undefined;
}

/** True when the final token of `path` names an existing member of its parent. */
function exists(root: unknown, path: readonly string[]): boolean {
  if (path.length === 0) return true; // the whole document always exists
  const parent = parentOf(root, path.slice(0, -1));
  if (!parent) return false;
  const last = path[path.length - 1]!;
  return Array.isArray(parent)
    ? /^\d+$/u.test(last) && Number(last) < parent.length
    : Object.prototype.hasOwnProperty.call(parent, last);
}

function read(root: unknown, path: readonly string[]): unknown {
  if (path.length === 0) return root;
  const parent = parentOf(root, path.slice(0, -1));
  if (!parent) return undefined;
  const last = path[path.length - 1]!;
  return Array.isArray(parent) ? parent[Number(last)] : (parent as Record<string, unknown>)[last];
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const right = b as Record<string, unknown>;
    const left = Object.entries(a as Record<string, unknown>);
    return left.length === Object.keys(right).length && left.every(([key, value]) => key in right && deepEqual(value, right[key]));
  }
  return false;
}

function pointerProblem(op: AguiJsonPatchOperation, path: readonly string[] | undefined, where: string): string | undefined {
  if (path === undefined) return `${where}: "${"path" in op ? op.path : ""}" is not an RFC 6901 pointer`;
  if (path.length === 0 && op.op !== "test") return `${where}: the whole document is not a valid ${op.op} target`;
  return undefined;
}

/**
 * Applies `ops` to `state` atomically. Structural validity of the operations is the schema's job;
 * this function rejects what RFC 6902 leaves to the applier — unresolvable pointers, a `move` from a
 * proper prefix of its path, a failed `test` — with a short English problem naming the failing
 * operation index. Payload values are never echoed.
 */
export function applyAguiJsonPatch(state: unknown, ops: readonly AguiJsonPatchOperation[]): AguiPatchResult {
  const draft: unknown = structuredClone(state);
  for (const [index, op] of ops.entries()) {
    const where = `operation ${index} (${op.op})`;
    const path = "path" in op ? tokens(op.path) : undefined;
    const problem = pointerProblem(op, path, where);
    if (problem) return { ok: false, problem };
    const target = path as string[];

    switch (op.op) {
      case "test": {
        if (!exists(draft, target)) return { ok: false, problem: `${where}: ${op.path} does not exist` };
        if (!deepEqual(read(draft, target), op.value)) return { ok: false, problem: `${where}: ${op.path} does not match` };
        break;
      }
      case "remove": {
        if (!exists(draft, target)) return { ok: false, problem: `${where}: ${op.path} does not exist` };
        removeAt(draft, target);
        break;
      }
      case "replace": {
        if (!exists(draft, target)) return { ok: false, problem: `${where}: ${op.path} does not exist` };
        writeAt(draft, target, op.value, false);
        break;
      }
      case "add": {
        const failure = addAt(draft, target, op.value);
        if (failure) return { ok: false, problem: `${where}: ${failure}` };
        break;
      }
      case "move":
      case "copy": {
        const from = tokens(op.from);
        if (from === undefined) return { ok: false, problem: `${where}: "${op.from}" is not an RFC 6901 pointer` };
        if (op.from !== op.path && `${op.path}/`.startsWith(`${op.from}/`)) {
          return { ok: false, problem: `${where}: from is a proper prefix of path` };
        }
        if (!exists(draft, from)) return { ok: false, problem: `${where}: ${op.from} does not exist` };
        const value = op.op === "copy" ? structuredClone(read(draft, from)) : read(draft, from);
        if (op.op === "move") removeAt(draft, from);
        const failure = addAt(draft, target, value);
        if (failure) return { ok: false, problem: `${where}: ${failure}` };
        break;
      }
      default:
        return { ok: false, problem: `${where}: unknown operation` };
    }
  }
  return { ok: true, state: draft };
}

/** Writes `value` at `path`; the parent must already exist. `insert` splices into arrays. */
function writeAt(root: unknown, path: readonly string[], value: unknown, insert: boolean): void {
  const parent = parentOf(root, path.slice(0, -1));
  const last = path[path.length - 1]!;
  if (Array.isArray(parent)) {
    const index = Number(last);
    if (insert) parent.splice(index, 0, value);
    else parent[index] = value;
  } else if (parent) {
    (parent as Record<string, unknown>)[last] = value;
  }
}

function removeAt(root: unknown, path: readonly string[]): void {
  const parent = parentOf(root, path.slice(0, -1));
  const last = path[path.length - 1]!;
  if (Array.isArray(parent)) parent.splice(Number(last), 1);
  else if (parent) delete (parent as Record<string, unknown>)[last];
}

/** `add`: the parent must exist; the final member may be new. Arrays need an index ≤ length or `-`. */
function addAt(root: unknown, path: readonly string[], value: unknown): string | undefined {
  const parent = parentOf(root, path.slice(0, -1));
  if (!parent) return `${path.join("/")} does not exist`;
  const last = path[path.length - 1]!;
  if (Array.isArray(parent)) {
    if (last === "-") {
      parent.push(value);
      return undefined;
    }
    if (!/^\d+$/u.test(Number(last) >= 0 ? last : "")) return `${path.join("/")} is not an array index`;
    const index = Number(last);
    if (index > parent.length) return `${path.join("/")} is past the end of the array`;
    parent.splice(index, 0, value);
    return undefined;
  }
  (parent as Record<string, unknown>)[last] = value;
  return undefined;
}
