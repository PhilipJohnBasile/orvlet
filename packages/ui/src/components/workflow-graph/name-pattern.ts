import type { WorkflowCausalityGraphData } from "./types.js";

/**
 * Dynamic participant naming patterns for parametrized subagent instances.
 *
 * Formats template literal patterns such as `agent(`worker-${i}`)` as `worker-…`
 * prior to runtime instantiation when individual names become concrete.
 */
const ELLIPSIS = "…";

/** Name pattern specification extracted from workflow causality graph lane metadata. */
export type NamePattern = NonNullable<WorkflowCausalityGraphData["lanes"][number]["namePattern"]>;

/**
 * Formats name patterns with ellipses:
 * `{head: "worker"}` -> `worker…`
 * `{tail: "-agent"}` -> `…-agent`
 * `{head: "worker", tail: "-agent"}` -> `worker…-agent`
 */
export function formatNamePattern(pattern: NamePattern | undefined): string | undefined {
  if (pattern === undefined) return undefined;
  const head = pattern.head ?? "";
  const tail = pattern.tail ?? "";
  if (head === "" && tail === "") return undefined;
  return `${head}${ELLIPSIS}${tail}`;
}
