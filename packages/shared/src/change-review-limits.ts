/**
 * Limits and answer helpers shared by Review changes, its repository rules and Simplify changes
 * (specs/change-review.md, specs/simplify-changes.md). Pure.
 */

export const CHANGE_REVIEW_TITLE_MAX_LENGTH = 200;
export const CHANGE_REVIEW_BODY_MAX_LENGTH = 4_000;
export const CHANGE_REVIEW_SUMMARY_MAX_LENGTH = 1_000;
export const CHANGE_REVIEW_MAX_ANSWER_LENGTH = 200_000;

/**
 * The last balanced JSON object in `text` that begins with `{"<key>":` (whitespace allowed), or
 * undefined. Strings and escapes are respected while matching braces. Pure; used for answers that
 * put prose before the object.
 */
export function extractJsonObjectWithKey(text: string, key: string): string | undefined {
  const pattern = new RegExp(`\\{\\s*"${key.replace(/[^A-Za-z0-9_]/gu, "")}"\\s*:`, "gu");
  const starts = [...text.matchAll(pattern)].map((match) => match.index ?? 0);
  for (const start of starts.reverse()) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          const candidate = text.slice(start, index + 1);
          try {
            JSON.parse(candidate);
            return candidate;
          } catch {
            break;
          }
        }
      }
    }
  }
  return undefined;
}

