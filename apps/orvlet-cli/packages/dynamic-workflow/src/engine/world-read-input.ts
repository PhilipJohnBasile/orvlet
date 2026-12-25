// ============================================================
// Entry point for the world-read / world-run nodes
// ============================================================
// `inputHash` answers only "same input"; the workspace transcript answers "what is the input?" here
// `{op, args}` kept under 4 KB: the vast majority of entries (one route, one pattern, one argv) are under the limit,
// It is a shell; only `world.run("node", ["-e", <a large chunk of code>])` hits this case. The cut is **by one point
// Character preview is **not completely abandoned** — it is much more useful for auditing node -e … than a "more than one" NULL.

import { WORLD_READ_INPUT_MAX_BYTES, type WorldReadInput } from "./types.js";

/** The maximum number of characters retained for a single input in cut mode: 4 KB is divided into 8 chunks, plus one further ordered chunk. */
const TRUNCATED_ARG_MAX_CHARS = 400;
const MAX_ARGS_KEPT = 8;

/** UTF-8 byte count. Uses `TextEncoder` rather than `Buffer`: the package keeps zero node internal dependencies (same discipline as engine.ts). */
function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Character preview of a string: the original string, the rest JSON; over-long values are truncated and omitted. */
function previewArg(value: unknown): string {
  let text: string;
  if (typeof value === "string") text = value;
  else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  return text.length > TRUNCATED_ARG_MAX_CHARS
    ? `${text.slice(0, TRUNCATED_ARG_MAX_CHARS)}…`
    : text;
}

/**
 * the `{op, args}` to press {@link WORLD_READ_INPUT_MAX_BYTES} within it.
 *
 * Fast route: after sequencing not exceeding the original return (reference retain the original type — `world.run` of opts the object, `git.log`
 * The numbers are still their own.) slow route: each real matched into a string preview, up to 8 one, and put together `truncated`.
 * Non-sequencable material (with rings, BigInt) walk the same slow path — they are in journal Rihanna could not say it either.
 */
export function boundWorldReadInput(op: string, args: readonly unknown[]): WorldReadInput {
  const plain: WorldReadInput = { op, args: [...args] };
  try {
    const text = JSON.stringify(plain);
    if (text !== undefined && utf8Length(text) <= WORLD_READ_INPUT_MAX_BYTES) return plain;
  } catch {
    // Fall to the preview route below.
  }
  return {
    op,
    args: args.slice(0, MAX_ARGS_KEPT).map(previewArg),
    truncated: true,
  };
}
