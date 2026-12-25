/**
 * Revising an earlier answer card (specs/intelligent-answers.md, "Card state across restarts and
 * in-place revision"). A patch names a card id and lists replace/add/remove operations on dotted
 * paths. Applying one never mutates its input; a refusal names the field path. Pure.
 */
export type AnswerCardPatchOp =
  | { op: "replace"; path: string; value: unknown }
  | { op: "add"; path: string; value: unknown }
  | { op: "remove"; path: string };

export interface AnswerCardPatch {
  card: string;
  ops: AnswerCardPatchOp[];
}

export type AnswerCardPatchResult =
  | { ok: true; card: Record<string, unknown> }
  | { ok: false; path: string; message: string };

export const ANSWER_CARD_PATCH_MAX_OPS = 24;
const FORBIDDEN_FIELDS = new Set(["id", "type"]);
const UNSAFE_FIELDS = new Set(["__proto__", "constructor", "prototype"]);
const INDEX = /^(0|[1-9]\d{0,5})$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const refuse = (path: string, message: string): AnswerCardPatchResult => ({ ok: false, path, message });

/** The patch of an AnswerCard input, or the refusal naming the field that is wrong. */
export function parseAnswerCardPatch(
  value: unknown,
): { ok: true; patch: AnswerCardPatch } | { ok: false; path: string; message: string } {
  const no = (path: string, message: string) => ({ ok: false as const, path, message });
  if (!isRecord(value)) return no("patch", "must be an object {card, ops}");
  if (typeof value.card !== "string" || !value.card) return no("patch.card", "must name the id of an earlier card");
  if (!Array.isArray(value.ops) || value.ops.length === 0) return no("patch.ops", "must list at least one operation");
  if (value.ops.length > ANSWER_CARD_PATCH_MAX_OPS) return no("patch.ops", `has more than ${ANSWER_CARD_PATCH_MAX_OPS} operations`);
  const ops: AnswerCardPatchOp[] = [];
  for (const [index, raw] of value.ops.entries()) {
    const at = `patch.ops.${index}`;
    if (!isRecord(raw)) return no(at, "must be an object");
    if (raw.op !== "replace" && raw.op !== "add" && raw.op !== "remove") return no(`${at}.op`, "must be replace, add or remove");
    if (typeof raw.path !== "string" || !raw.path || raw.path.split(".").some((part) => !part))
      return no(`${at}.path`, "must be a dotted field path");
    const parts = raw.path.split(".");
    if (parts.some((part) => UNSAFE_FIELDS.has(part))) return no(`${at}.path`, "is not a card field");
    if (FORBIDDEN_FIELDS.has(parts[0]!)) return no(`${at}.path`, `cannot change ${JSON.stringify(parts[0])}; the card's id and type stay as they are`);
    if (raw.op !== "remove" && !("value" in raw)) return no(`${at}.value`, `is required for ${raw.op}`);
    ops.push(raw.op === "remove" ? { op: "remove", path: raw.path } : { op: raw.op, path: raw.path, value: raw.value });
  }
  return { ok: true, patch: { card: value.card, ops } };
}

/** Applies a patch to a copy of the card; the first failing operation is refused with its path. */
export function applyAnswerCardPatch(card: Record<string, unknown>, patch: AnswerCardPatch): AnswerCardPatchResult {
  const next = structuredClone(card);
  for (const [index, op] of patch.ops.entries()) {
    const at = `ops.${index}.path`;
    const parts = op.path.split(".");
    if (FORBIDDEN_FIELDS.has(parts[0]!)) return refuse(at, `cannot change ${JSON.stringify(parts[0])}; the card's id and type stay as they are`);
    let parent: unknown = next;
    for (const [depth, part] of parts.slice(0, -1).entries()) {
      const child: unknown = Array.isArray(parent) ? (INDEX.test(part) ? parent[Number(part)] : undefined) : isRecord(parent) ? parent[part] : undefined;
      if (typeof child !== "object" || child === null) return refuse(at, `no field ${JSON.stringify(part)} at ${parts.slice(0, depth).join(".") || "the card"}`);
      parent = child;
    }
    const last = parts[parts.length - 1]!;
    if (Array.isArray(parent)) {
      const appending = op.op === "add" && last === "-";
      if (!appending && !INDEX.test(last)) return refuse(at, `${JSON.stringify(last)} is not an index of ${parts.slice(0, -1).join(".")}`);
      const position = appending ? parent.length : Number(last);
      if (op.op === "add") {
        if (position > parent.length) return refuse(at, `index ${position} is past the end (${parent.length} items)`);
        parent.splice(position, 0, op.value);
      } else if (position >= parent.length) return refuse(at, `no item ${position} at ${parts.slice(0, -1).join(".")}`);
      else if (op.op === "replace") parent[position] = op.value;
      else parent.splice(position, 1);
    } else if (isRecord(parent)) {
      const exists = Object.prototype.hasOwnProperty.call(parent, last);
      if (op.op === "add" && exists) return refuse(at, `${op.path} already exists; use replace`);
      if (op.op !== "add" && !exists) return refuse(at, `no field ${JSON.stringify(last)} at ${parts.slice(0, -1).join(".") || "the card"}`);
      if (op.op === "remove") delete parent[last];
      else parent[last] = op.value;
    } else return refuse(at, `${parts.slice(0, -1).join(".")} is not a list or object`);
  }
  return { ok: true, card: next };
}
