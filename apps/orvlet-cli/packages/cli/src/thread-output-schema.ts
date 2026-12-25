import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { McpBridgeTaskDetail } from "@orvlet/shared/mcp-bridge";
import { outputRequestProblem, outputSchemaProblem } from "@orvlet/shared/run-output";

/**
 * Parses `--output-schema <file|json>` for `orvlet thread start` and `orvlet thread send`
 * (specs/typed-turn-outputs.md). Inline JSON objects start with `{`; anything else is read
 * as a UTF-8 JSON file path relative to `cwd`.
 */
export async function parseOutputSchemaOption(
  raw: string,
  cwd: string,
  promptText: string,
): Promise<Record<string, unknown>> {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("--output-schema needs a JSON object or path to a JSON file.");
  }
  let sourceText: string;
  if (trimmed.startsWith("{")) {
    sourceText = trimmed;
  } else {
    const filePath = resolve(cwd, trimmed);
    try {
      sourceText = await readFile(filePath, "utf8");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not read --output-schema file ${filePath}: ${detail}`);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(sourceText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`--output-schema is not valid JSON: ${detail}`);
  }
  const schemaProblem = outputSchemaProblem(parsed);
  if (schemaProblem) {
    throw new Error(`Invalid --output-schema: ${schemaProblem}`);
  }
  const requestProblem = outputRequestProblem(parsed, promptText);
  if (requestProblem) {
    throw new Error(`Invalid --output-schema request: ${requestProblem}`);
  }
  return parsed as Record<string, unknown>;
}

/** Formats the `--wait --json` payload for settled runs, preserving `output` and `latestRunFailureReason`. */
export function buildWaitTerminalJson(
  taskId: string,
  task: McpBridgeTaskDetail,
): Record<string, unknown> {
  if (task.status === "done") {
    return {
      taskId,
      status: task.status,
      ...(task.output !== undefined ? { output: task.output } : {}),
    };
  }
  return {
    taskId,
    status: task.status,
    ...(task.latestRunFailureReason ? { latestRunFailureReason: task.latestRunFailureReason } : {}),
  };
}
