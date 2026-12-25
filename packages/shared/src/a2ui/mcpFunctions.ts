// The pure functions of the A2UI MCP catalog (specs/a2ui-surfaces.md, "MCP catalog"): jmespath, split,
// regexCapture, regexReplace. They only run in surfaces that use the mcp catalog. No I/O.
import { evaluateJmespath } from "./jmespath.js";

export const A2UI_MCP_PURE_FUNCTIONS = ["jmespath", "split", "regexCapture", "regexReplace"] as const;
const MAX_SPLIT_PARTS = 200;
const MAX_INPUT_CHARS = 16_000;

type Json = unknown;
type SafeRegex = (pattern: string, flags?: string) => RegExp | null;

/** Applies `fn` to a string or to each string of a list; other inputs give undefined. */
function eachString(value: Json, fn: (text: string) => Json): Json {
  if (typeof value === "string") return value.length > MAX_INPUT_CHARS ? undefined : fn(value);
  if (Array.isArray(value) && value.length <= 1_000 && value.every((item) => typeof item === "string" && item.length <= MAX_INPUT_CHARS)) return value.map((item: string) => fn(item));
  return undefined;
}

/** `args` are already resolved. Undefined means "cannot be computed" (the caller shows nothing / refuses). */
export function callA2uiMcpFunction(name: string, args: Record<string, Json>, safeRegex: SafeRegex): Json {
  if (args.value === undefined) return undefined;
  switch (name) {
    case "jmespath": {
      const expression = args.expression ?? args.query;
      if (typeof expression !== "string") return undefined;
      const result = evaluateJmespath(expression, args.value);
      return "error" in result ? undefined : result.value;
    }
    case "split": {
      const delimiter = args.delimiter;
      if (typeof delimiter !== "string" || delimiter === "") return undefined;
      const limit = typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, MAX_SPLIT_PARTS) : MAX_SPLIT_PARTS;
      return eachString(args.value, (text) => text.split(delimiter).slice(0, limit));
    }
    case "regexCapture": {
      const regex = typeof args.pattern === "string" ? safeRegex(args.pattern) : null;
      if (!regex) return undefined;
      return eachString(args.value, (text) => {
        const match = regex.exec(text);
        return match ? (match.length > 1 ? match.slice(1).map((group) => group ?? null) : [match[0]]) : null;
      });
    }
    case "regexReplace": {
      const regex = typeof args.pattern === "string" ? safeRegex(args.pattern, "gu") : null;
      if (!regex || typeof args.replacement !== "string") return undefined;
      const replacement = args.replacement;
      return eachString(args.value, (text) => text.replace(regex, replacement).slice(0, MAX_INPUT_CHARS));
    }
    default:
      return undefined;
  }
}
