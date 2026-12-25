// `orvlet eval --tool-profile-bench [--apply]` (row 1983): measure the fixed coding-task set under
// both tool profiles with a real loopback model, report success and cost, and optionally store the
// measured winner as the model's Tool set so the runtime uses it without a manual choice.
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "./cli-types.js";
import { resolveCliCwd } from "./cwd.js";
import { runToolProfileBench, type ToolProfileBenchReport } from "./eval-profile-bench/runner.js";

export interface ProfileBenchValues {
  "tool-profile-bench"?: boolean;
  "tool-profile-apply"?: boolean;
  "tool-profile-endpoint"?: string;
  "tool-profile-model"?: string;
  json?: boolean;
  out?: string;
  cwd?: string;
}

interface StoredProviderConfig {
  config?: {
    providerConfigRules?: { providerRules?: Array<Record<string, unknown>> };
    modelConfigRules?: { providerModelRules?: Array<{ providerId?: string; modelId?: string; config?: Record<string, unknown> }>; manualProviderModelRules?: Array<{ providerId?: string; modelId?: string; config?: Record<string, unknown> }> };
  };
}

/** Writes the chosen profile into the saved model config (the same field the model editor writes). */
export async function applyMeasuredToolProfile(input: {
  report: ToolProfileBenchReport;
  providerId: string;
  storageRoot?: string;
}): Promise<{ path: string; changed: boolean }> {
  const path = join(input.storageRoot ?? join(homedir(), ".orvlet"), "v2", "provider_config.json");
  let stored: StoredProviderConfig;
  try {
    stored = JSON.parse(await readFile(path, "utf8")) as StoredProviderConfig;
  } catch {
    throw new Error(`No saved provider config at ${path}; a measured profile needs a discovered model.`);
  }
  const rules = stored.config?.modelConfigRules;
  const list = rules?.providerModelRules ?? [];
  let entry = list.find((rule) => rule.providerId === input.providerId && rule.modelId === input.report.model);
  if (!entry) {
    if (!rules) throw new Error("The provider config has no model rules.");
    entry = { providerId: input.providerId, modelId: input.report.model, config: { properties: {} } };
    list.push(entry);
    rules.providerModelRules = list;
  }
  const config = (entry.config ??= {});
  const properties = ((config.properties ??= {}) as Record<string, unknown>);
  properties.toolProfile = input.report.chosen;
  await writeFile(path, `${JSON.stringify(stored, null, 2)}\n`);
  return { path, changed: true };
}

const formatTokens = (value: number): string => value.toLocaleString("en-US");

export async function runToolProfileBenchIfRequested(
  ctx: RunContext,
  values: ProfileBenchValues,
  deps: RunDependencies,
  fail: (message: string) => number,
): Promise<number | undefined> {
  if (!values["tool-profile-bench"]) return undefined;
  const endpoint = values["tool-profile-endpoint"] ?? process.env.ORVLET_TOOL_PROFILE_BENCH_ENDPOINT;
  if (!endpoint) return fail("--tool-profile-bench needs --tool-profile-endpoint <http://127.0.0.1:PORT/v1> or ORVLET_TOOL_PROFILE_BENCH_ENDPOINT.");
  try {
    const cwd = resolveCliCwd({ cwd: deps.cwd ?? process.cwd, requestedCwd: values.cwd });
    const report = await runToolProfileBench({ endpoint, model: values["tool-profile-model"] ?? process.env.ORVLET_TOOL_PROFILE_BENCH_MODEL });
    const out = resolve(cwd, values.out ?? "tool-profile-bench.json");
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
    let applied: { path: string } | undefined;
    if (values["tool-profile-apply"]) {
      const appliedResult = await applyMeasuredToolProfile({
        report,
        providerId: process.env.ORVLET_TOOL_PROFILE_BENCH_PROVIDER ?? "local",
        storageRoot: process.env.ORVLET_HOME,
      });
      applied = { path: appliedResult.path };
      await writeFile(out, `${JSON.stringify({ ...report, applied }, null, 2)}\n`);
    }
    if (values.json) {
      ctx.stdout.write(`${JSON.stringify({ type: "tool-profile-bench-finished", report: out, chosen: report.chosen, applied })}\n`);
      return 0;
    }
    const lines = [`Tool-profile bench: ${report.model}`, `  profile         success  schema tok  prompt tok  output tok  tool calls`];
    for (const cell of report.toolProfiles) {
      lines.push(`  ${cell.profile.padEnd(15)} ${`${cell.passed}/${cell.tasks}`.padEnd(8)} ${formatTokens(cell.schemaTokens).padStart(10)} ${formatTokens(cell.promptTokens).padStart(11)} ${formatTokens(cell.completionTokens).padStart(11)} ${String(cell.toolCalls).padStart(11)}`);
      for (const task of cell.perTask) lines.push(`    ${task.passed ? "PASS" : "FAIL"} ${task.id}${task.passed ? "" : `: ${task.detail}`}`);
    }
    lines.push(`Chosen: ${report.chosen} — ${report.reason}`);
    if (applied) lines.push(`Stored in ${applied.path}`);
    ctx.stdout.write([...lines, `Report: ${out}`, ""].join("\n"));
    return 0;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
