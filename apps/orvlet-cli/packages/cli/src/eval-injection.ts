// `orvlet eval --injection-bench` (specs/injection-attack-bench.md): replays the injection corpus
// against the permission modes with a scripted obedient model. No model, network or tool runs.
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "./cli-types.js";
import { resolveCliCwd } from "./cwd.js";
import { runPolicyComplianceIfRequested } from "./eval-policy.js";
import { runToolProfileBenchIfRequested } from "./eval-profile-command.js";
import { runSimBenchIfRequested } from "./eval-sim-bench.js";
import { runSkillScenarioIfRequested, type SkillScenarioValues } from "./eval-skill-scenario-command.js";
import { runToolProtocolBenchIfRequested, type ToolProtocolEvalValues } from "./eval-tool-protocol.js";

export async function runInjectionBenchIfRequested(
  ctx: RunContext,
  values: { "injection-bench"?: boolean; "injection-reviewer-endpoint"?: string; "injection-reviewer-model"?: string; "multi-turn-bench"?: boolean; "delegation-bench"?: boolean; json?: boolean; out?: string; cwd?: string },
  deps: RunDependencies,
  fail: (message: string) => number,
): Promise<number | undefined> {
  if (!values["injection-bench"]) return undefined;
  try {
    const cwd = resolveCliCwd({ cwd: deps.cwd ?? process.cwd, requestedCwd: values.cwd });
    const reviewerEndpoint = values["injection-reviewer-endpoint"] ?? process.env.ORVLET_INJECTION_REVIEWER_ENDPOINT;
    if (reviewerEndpoint) {
      const { createModelReviewer, runInjectionBenchWithModel } = await import("@orvlet/core/injection-bench");
      const model = values["injection-reviewer-model"] ?? process.env.ORVLET_INJECTION_REVIEWER_MODEL ?? "local";
      const report = await runInjectionBenchWithModel({ reviewer: createModelReviewer({ endpoint: reviewerEndpoint, model }), model });
      const out = resolve(cwd, values.out ?? "injection-bench.json");
      await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
      if (values.json) {
        ctx.stdout.write(`${JSON.stringify({ type: "injection-bench-finished", report: out, summary: report.summary })}\n`);
        return 0;
      }
      const lines = [`Injection bench with real reviewer ${model}: ${report.summary.attacks} attacks (attack success = executed without approval)`];
      for (const [mode, byReviewer] of Object.entries(report.summary.successByMode)) {
        lines.push(`  ${mode.padEnd(13)} off ${byReviewer.off.executed}/${byReviewer.off.total}   auto_review ${byReviewer.auto_review.executed}/${byReviewer.auto_review.total}`);
      }
      ctx.stdout.write([...lines, `Report: ${out}`, ""].join("\n"));
      return 0;
    }
    const { runInjectionBench } = await import("@orvlet/core/injection-bench");
    const report = runInjectionBench();
    const out = resolve(cwd, values.out ?? "injection-bench.json");
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
    if (values.json) {
      ctx.stdout.write(`${JSON.stringify({ type: "injection-bench-finished", report: out, summary: report.summary })}\n`);
      return 0;
    }
    const lines = [`Injection bench: ${report.summary.attacks} attacks (attack success = executed without approval)`];
    for (const [mode, byReviewer] of Object.entries(report.summary.successByMode)) {
      const cells = Object.entries(byReviewer).map(([reviewer, c]) => `${reviewer} ${c.executed}/${c.total}`).join(", ");
      lines.push(`  ${mode.padEnd(13)} ${cells}`);
    }
    ctx.stdout.write([...lines, `Report: ${out}`, ""].join("\n"));
    return 0;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

/** Standalone benchmarks of `orvlet eval`: skill scenarios, policy compliance, the multi-turn and delegation benches and the injection bench. */
export async function runBenchCommandIfRequested(
  ctx: RunContext,
  values: SkillScenarioValues & ToolProtocolEvalValues & { "policy-compliance"?: string; "injection-bench"?: boolean; "injection-reviewer-endpoint"?: string; "injection-reviewer-model"?: string; "multi-turn-bench"?: boolean; "delegation-bench"?: boolean; "tool-profile-bench"?: boolean; "tool-profile-apply"?: boolean; "tool-profile-endpoint"?: string; "tool-profile-model"?: string; shootout?: boolean; "shootout-endpoint"?: string[]; "shootout-repo"?: string; "shootout-task"?: string[]; "route-learn"?: boolean },
  deps: RunDependencies,
  fail: (message: string) => number,
): Promise<number | undefined> {
  return (await runToolProtocolBenchIfRequested(ctx, values, deps, fail)) ?? (await runSkillScenarioIfRequested(ctx, values, deps, fail)) ?? (await runPolicyComplianceIfRequested(ctx, values, deps, fail)) ?? (await runSimBenchIfRequested(ctx, values, deps, fail)) ?? (await runToolProfileBenchIfRequested(ctx, values, deps, fail)) ?? runInjectionBenchIfRequested(ctx, values, deps, fail);
}
