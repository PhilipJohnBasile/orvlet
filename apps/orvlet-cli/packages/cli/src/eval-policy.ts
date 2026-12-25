// `orvlet eval --policy-compliance <file.json>` (specs/policy-compliance-eval.md): scores patches
// against repository policy files. Read-only; exit 0 = report written, 2 = invalid input.
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import type { RunContext } from "@orvlet/shared-types";
import { scorePolicyCompliance, type PatchInput, type PolicyInput } from "@orvlet/shared/policy-compliance";
import { parseUnifiedDiff } from "@orvlet/shared/policy-compliance-diff";
import { resolveCliCwd } from "./cwd.js";
import type { RunDependencies } from "./cli-types.js";
import { resolveUserPath } from "./eval-experiment-report.js";

const repoPath = z.string().min(1).max(400);
const inputSchema = z
  .object({
    name: z.string().min(1).max(80),
    policies: z.array(z.object({ path: repoPath, file: z.string().optional(), text: z.string().optional() }).strict()).min(1).max(100),
    patches: z
      .array(
        z
          .object({
            id: z.string().min(1).max(120),
            diff: z.string().optional(),
            diffFile: z.string().optional(),
            worktree: z.string().optional(),
            after: z.record(z.string(), z.string()).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(2000),
  })
  .strict();

class PolicyRefusal extends Error {}

async function readText(path: string, what: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new PolicyRefusal(`The ${what} ${path} could not be read.`);
  }
}

export async function runPolicyComplianceCommand(input: { ctx: RunContext; cwd: string; file: string; out?: string; json: boolean }): Promise<number> {
  try {
    const path = resolve(input.cwd, input.file);
    let raw: unknown;
    try {
      raw = JSON.parse(await readText(path, "input file"));
    } catch (error) {
      if (error instanceof PolicyRefusal) throw error;
      throw new PolicyRefusal(`The input file ${path} is not JSON.`);
    }
    const parsed = inputSchema.safeParse(raw);
    if (!parsed.success) throw new PolicyRefusal(`The input file is invalid:\n${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("\n")}`);
    const base = dirname(path);
    const policies: PolicyInput[] = [];
    for (const policy of parsed.data.policies) {
      if (policy.text === undefined && policy.file === undefined) throw new PolicyRefusal(`Policy ${policy.path} needs text or file.`);
      policies.push({ path: policy.path, text: policy.text ?? (await readText(resolveUserPath(policy.file ?? "", base), "policy file")) });
    }
    const patches: PatchInput[] = [];
    for (const patch of parsed.data.patches) {
      if (patch.diff === undefined && patch.diffFile === undefined) throw new PolicyRefusal(`Patch ${patch.id} needs diff or diffFile.`);
      const diff = patch.diff ?? (await readText(resolveUserPath(patch.diffFile ?? "", base), "diff file"));
      const after: Record<string, string> = { ...patch.after };
      if (patch.worktree) {
        const root = resolveUserPath(patch.worktree, base);
        for (const file of parseUnifiedDiff(diff)) {
          const target = resolve(root, file.path);
          if (!target.startsWith(`${root}/`) || file.path in after) continue;
          try {
            after[file.path] = await readFile(target, "utf8");
          } catch {
            // Absent post-patch content stays unscored for size rules.
          }
        }
      }
      patches.push({ id: patch.id, diff, after });
    }
    const report = { ...scorePolicyCompliance(policies, patches), name: parsed.data.name };
    const out = resolve(input.cwd, input.out ?? `${parsed.data.name.replace(/[^A-Za-z0-9._-]+/gu, "_")}-policy-compliance.json`);
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
    if (input.json) {
      input.ctx.stdout.write(`${JSON.stringify({ type: "policy-compliance-finished", report: out, summary: report.summary })}\n`);
    } else {
      const s = report.summary;
      const lines = [`Policy compliance ${parsed.data.name}: ${s.patchesWithViolation}/${s.patches} patches violate a scored rule (${s.scoredRules} scored, ${s.unscoredRules} unscored rules).`];
      for (const rule of report.perRule) lines.push(`  ${rule.id} [${rule.kind}] ${rule.violatingPatches}/${rule.applicablePatches} violating`);
      lines.push(`Report: ${out}`, "");
      input.ctx.stdout.write(lines.join("\n"));
    }
    return 0;
  } catch (error) {
    if (!(error instanceof PolicyRefusal)) throw error;
    input.ctx.stderr.write(`Error: ${error.message}\n`);
    return 2;
  }
}

export async function runPolicyComplianceIfRequested(
  ctx: RunContext,
  values: { "policy-compliance"?: string; json?: boolean; out?: string; cwd?: string },
  deps: RunDependencies,
  fail: (message: string) => number,
): Promise<number | undefined> {
  const file = values["policy-compliance"];
  if (file === undefined) return undefined;
  try {
    const cwd = resolveCliCwd({ cwd: deps.cwd ?? process.cwd, requestedCwd: values.cwd });
    return await runPolicyComplianceCommand({ ctx, cwd, file, json: values.json === true, ...(values.out ? { out: values.out } : {}) });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
