// Output-format decisions for `orvlet -p` (split from prompt-command.ts; behavior unchanged).
import type { GlobalOptions } from "@orvlet/shared-types";

/**
 * Does this run print a JSON summary at the end?
 *
 * An explicit --output-format wins over the older --json flag, so that
 * `--output-format text` can turn the summary off again. Checking only
 * `options.json` here is a trap: `--output-format json` would parse fine and
 * then silently print plain text.
 */
export const wantsJsonSummary = (options: GlobalOptions): boolean =>
  options.outputFormat === undefined
    ? options.json
    : options.outputFormat === "json" || options.outputFormat === "stream-json";

/** Does this run write each session event as it happens? */
export const wantsEventStream = (options: GlobalOptions): boolean =>
  options.outputFormat === "stream-json";

/** The `projection` field shared by the `--json` and `stream-json` summaries. */
export const summarizeProjection = <
  Projection extends {
    status: unknown;
    turnCount: number;
    totalTokenCount: number;
    contextUsed?: number | null;
    contextWindow?: number | null;
  },
>(
  projection: Projection,
): {
  status: Projection["status"];
  turnCount: number;
  totalTokenCount: number;
  contextUsed: number | null;
  contextWindow: number | null;
} => ({
  status: projection.status,
  turnCount: projection.turnCount,
  totalTokenCount: projection.totalTokenCount,
  contextUsed: projection.contextUsed ?? null,
  contextWindow: projection.contextWindow ?? null,
});

/**
 * The `usage` object of the headless JSON result and of the stream's final line (specs/headless-cli.md,
 * row 1930). Reasoning tokens are reported on their own next to input and output tokens, and the
 * number fields are always present (0 when the provider reported none) so a consumer never has to
 * tell "no reasoning" from "field missing".
 */
export const summarizeUsage = (
  usage: Readonly<Record<string, unknown>> | undefined,
): Record<string, string | number> => {
  const count = (key: string): number => {
    const value = usage?.[key];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };
  const known: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(usage ?? {})) {
    if (typeof value === "string" || typeof value === "number") known[key] = value;
  }
  return {
    ...known,
    modelRequestCount: count("modelRequestCount"),
    inputTokens: count("inputTokens"),
    outputTokens: count("outputTokens"),
    reasoningTokens: count("reasoningTokens"),
    totalTokens: count("totalTokens"),
    cacheReadTokens: count("cacheReadTokens"),
    cacheWriteTokens: count("cacheWriteTokens"),
  };
};
