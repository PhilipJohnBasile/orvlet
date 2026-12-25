// Lossless repair of native answer cards a model wrote in a `json` fence instead of an `orvlet-ui`
// fence (specs/intelligent-answers.md, "Cards in a json fence"). Pure: no I/O or React. Imports stay
// relative, because the qualification runner loads this file outside the UI.
import { ANSWER_MAX_BYTES, ANSWER_MAX_COMPONENTS, parseInteractiveAnswer } from "./interactiveAnswer.js";

/** Fence languages whose body may hold native cards written under the wrong tag. */
const REPAIRABLE_LANGUAGES = new Set(["json", "jsonl"]);

export function isRepairableAnswerLanguage(language: string): boolean {
  return REPAIRABLE_LANGUAGES.has(language.trim().toLowerCase());
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The body's records: one JSON object (possibly over several lines), or one object per line. */
function candidateRecords(body: string): Record<string, unknown>[] | null {
  try {
    const whole: unknown = JSON.parse(body);
    return isRecord(whole) ? [whole] : null;
  } catch {
    // Not one JSON value; try JSON Lines below.
  }
  const records: Record<string, unknown>[] = [];
  for (const line of body.split("\n")) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return null;
    }
    if (!isRecord(value)) return null;
    records.push(value);
  }
  return records.length ? records : null;
}

/**
 * The `orvlet-ui` source (one minified record per line) for a `json` or `jsonl` fence body whose
 * every record the strict production parser accepts, or null. Only the fence and the whitespace
 * between JSON tokens change: no field is added, removed, renamed or guessed. A body that is not
 * complete JSON, holds anything other than component objects, or has any record the parser refuses
 * stays ordinary code, so an incomplete or malformed card is never shown as if it were valid.
 */
export function repairJsonFencedAnswer(body: string): string | null {
  const trimmed = body.trim();
  if (!trimmed || new TextEncoder().encode(trimmed).byteLength > ANSWER_MAX_BYTES) return null;
  const records = candidateRecords(trimmed);
  if (!records || records.length > ANSWER_MAX_COMPONENTS) return null;
  const source = records.map((record) => JSON.stringify(record)).join("\n");
  const parsed = parseInteractiveAnswer(source);
  return parsed.errors.length === 0 && !parsed.pending && parsed.components.length === records.length ? source : null;
}
