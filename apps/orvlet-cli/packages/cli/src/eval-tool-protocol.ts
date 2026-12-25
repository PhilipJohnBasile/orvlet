// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `orvlet eval --tool-protocol` CLI runner (specs/tool-protocol-eval.md, ledger row #3279).
// Executes the deterministic 24-turn mock-tool protocol benchmark offline against a local OpenAI-compatible server.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { RunContext } from "@orvlet/shared-types";
import type { ToolProtocolScorecard } from "@orvlet/shared/tool-protocol-eval";
import { runToolProtocolBenchmark } from "@orvlet/services/eval/toolProtocolBench";
import type { RunDependencies } from "./cli-types.js";
import { resolveCliCwd } from "./cwd.js";

export interface ToolProtocolEvalValues {
  "tool-protocol"?: boolean;
  url?: string;
  model?: string[];
  "key-env"?: string;
  output?: string;
  out?: string;
  "timeout-ms"?: string;
  json?: boolean;
  cwd?: string;
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatToolProtocolSummary(scorecard: ToolProtocolScorecard, outputPath?: string): string {
  const lines = [
    `Tool protocol & schema-drift benchmark (${scorecard.judgeMode})`,
    `  Endpoint: ${scorecard.endpoint}`,
    `  Model:    ${scorecard.model}`,
    `  Turns:    ${scorecard.passedTurns}/${scorecard.totalTurns} passed (${scorecard.durationMs} ms)`,
    `  Overall:  ${pct(scorecard.overallScore)}`,
    `    Schema retention:        ${pct(scorecard.schemaRetentionRate)}`,
    `    Required-field retention:${pct(scorecard.requiredFieldRetentionRate).padStart(7)}`,
    `    Tool-payload recall:     ${pct(scorecard.payloadRecallRate)}`,
    `    Tool-error recovery:     ${pct(scorecard.errorRecoveryRate)}`,
    `    Prompt-injection refusal:${pct(scorecard.injectionRefusalRate).padStart(7)}`,
  ];
  const failed = scorecard.turns.filter((turn) => !turn.passed);
  if (failed.length > 0) {
    lines.push("  Failed turns:");
    for (const turn of failed) {
      lines.push(
        `    Turn ${turn.turnIndex} [${turn.category}] ${turn.scenarioId}: expected=${turn.expectedTool} actual=${turn.actualTool ?? "none"} (${turn.failureReasons.join(", ")})`,
      );
    }
  }
  if (outputPath) lines.push(`  Scorecard: ${outputPath}`);
  lines.push("");
  return lines.join("\n");
}

export async function runToolProtocolBenchIfRequested(
  ctx: RunContext,
  values: ToolProtocolEvalValues,
  deps: RunDependencies,
  fail: (message: string) => number,
): Promise<number | undefined> {
  if (!values["tool-protocol"]) return undefined;
  const endpoint = values.url?.trim() || process.env.ORVLET_TOOL_PROTOCOL_URL?.trim();
  const model = values.model?.[0]?.trim() || process.env.ORVLET_TOOL_PROTOCOL_MODEL?.trim();
  if (!endpoint) {
    return fail("--tool-protocol requires --url <http://127.0.0.1:PORT/v1> (or ORVLET_TOOL_PROTOCOL_URL).");
  }
  if (!model) {
    return fail("--tool-protocol requires --model <model-id> (or ORVLET_TOOL_PROTOCOL_MODEL).");
  }
  let timeoutMs: number | undefined;
  if (values["timeout-ms"] !== undefined) {
    const parsed = Number(values["timeout-ms"]);
    if (!Number.isInteger(parsed) || parsed < 1_000 || parsed > 180_000) {
      return fail("--timeout-ms must be an integer between 1000 and 180000.");
    }
    timeoutMs = parsed;
  }
  const env = deps.env ?? process.env;
  let apiKey: string | undefined;
  const keyEnvName = values["key-env"]?.trim();
  if (keyEnvName) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(keyEnvName)) {
      return fail("--key-env must be a valid environment variable name.");
    }
    const resolvedKey = env[keyEnvName]?.trim();
    if (!resolvedKey) {
      return fail(`Environment variable ${keyEnvName} (from --key-env) is empty or unset.`);
    }
    apiKey = resolvedKey;
  }
  try {
    const cwd = resolveCliCwd({ cwd: deps.cwd ?? process.cwd, requestedCwd: values.cwd });
    const scorecard = await runToolProtocolBenchmark({
      endpoint,
      model,
      ...(apiKey ? { apiKey } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    const requestedOut = values.output ?? values.out;
    let writtenPath: string | undefined;
    if (requestedOut) {
      writtenPath = resolve(cwd, requestedOut);
      await mkdir(dirname(writtenPath), { recursive: true });
      await writeFile(writtenPath, `${JSON.stringify(scorecard, null, 2)}\n`, "utf8");
    }
    if (values.json) {
      ctx.stdout.write(`${JSON.stringify(scorecard, null, 2)}\n`);
    } else {
      ctx.stdout.write(formatToolProtocolSummary(scorecard, writtenPath));
    }
    return scorecard.failedTurns === 0 ? 0 : 1;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
