/**
 * The first JSON object in a model's answer (judges, failure proposals, task organization), with
 * bounded work: an answer made of thousands of unmatched braces cannot stall the caller's thread.
 */

/** Model answers longer than this are cut before the scan (judges ask for a short object). */
export const JSON_OBJECT_SCAN_MAX_CHARS = 256 * 1024;
/** At most this many candidate `{` positions are tried from the front, and again from the back. */
export const JSON_OBJECT_MAX_ATTEMPTS = 256;
/** At most this many characters are read in total by all attempts together (16 × the cap). */
export const JSON_OBJECT_MAX_WORK_CHARS = 16 * JSON_OBJECT_SCAN_MAX_CHARS;

function asObject(text: string): object | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** The index of the `}` that closes the `{` at `start` (string-aware), or -1; counts work done. */
function matchingClose(source: string, start: number, budget: { chars: number }): number {
  let depth = 0;
  let inString = false;
  for (let index = start; index < source.length; index += 1) {
    budget.chars -= 1;
    if (budget.chars < 0) return -1;
    const char = source[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * The first `{…}` that parses as a JSON object, or null. A candidate that does not parse (or never
 * closes) is retried from the next `{` after its start, as a reader would, so a stray brace in
 * prose does not hide the object after it. The attempts and the characters read are bounded
 * (`JSON_OBJECT_MAX_ATTEMPTS`, `JSON_OBJECT_MAX_WORK_CHARS`); when the front scan gives up, the last
 * complete object of the answer (ending at its last `}`) is tried as a fallback, also bounded.
 */
export function firstJsonObject(text: string): unknown {
  const source = text.length > JSON_OBJECT_SCAN_MAX_CHARS ? text.slice(0, JSON_OBJECT_SCAN_MAX_CHARS) : text;
  const budget = { chars: JSON_OBJECT_MAX_WORK_CHARS };
  let attempts = 0;
  for (let start = source.indexOf("{"); start >= 0 && attempts < JSON_OBJECT_MAX_ATTEMPTS && budget.chars > 0; start = source.indexOf("{", start + 1)) {
    attempts += 1;
    const end = matchingClose(source, start, budget);
    if (end < 0) continue;
    budget.chars -= end - start + 1;
    const value = asObject(source.slice(start, end + 1));
    if (value) return value;
  }
  // Fallback: the last complete object, trying starts from the back towards the front.
  const last = source.lastIndexOf("}");
  if (last < 0) return null;
  const fallback = { chars: JSON_OBJECT_MAX_WORK_CHARS };
  attempts = 0;
  for (let start = source.lastIndexOf("{", last); start >= 0 && attempts < JSON_OBJECT_MAX_ATTEMPTS && fallback.chars > 0; start = start > 0 ? source.lastIndexOf("{", start - 1) : -1) {
    attempts += 1;
    fallback.chars -= last - start + 1;
    if (fallback.chars < 0) break;
    const value = asObject(source.slice(start, last + 1));
    if (value) return value;
  }
  return null;
}
