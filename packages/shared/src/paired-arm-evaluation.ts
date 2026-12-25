/**
 * Paired causal evaluation of routing/policy arms (specs/paired-arm-evaluation.md, row 2361).
 *
 * The same tasks are replayed under the arms static, shadow, route and full. For each task the first
 * model request must be byte-comparable across arms (equal SHA-256 of the prompt bytes); the report
 * keeps only hashes and counts, never prompt text, and states the paired difference of each arm
 * against static. Pure: no file system, network, clock or randomness. The caller supplies a runner.
 */
import { createHash } from "node:crypto";

export const PAIRED_ARMS = ["static", "shadow", "route", "full"] as const;
export type PairedArm = (typeof PAIRED_ARMS)[number];

export interface ArmTaskOutcome {
  /** Exact bytes of the first model request of the task under this arm. */
  readonly firstPrompt: string;
  readonly passed: boolean;
}

export type ArmTaskRunner = (task: string, arm: PairedArm) => Promise<ArmTaskOutcome>;

/** The same runner contract when the caller already has the first prompt's SHA-256 (hash-only replay). */
export interface ArmTaskHashOutcome {
  readonly firstPromptSha256: string;
  readonly passed: boolean;
}
export type ArmTaskHashRunner = (task: string, arm: PairedArm) => Promise<ArmTaskHashOutcome>;

export interface PairedTaskRecord {
  readonly task: string;
  readonly promptSha256: Record<PairedArm, string>;
  readonly passed: Record<PairedArm, boolean>;
  /** True when all four first prompts hash equal. */
  readonly byteComparable: boolean;
}

export interface PairedDifference {
  readonly arm: Exclude<PairedArm, "static">;
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
  /** passes(arm) - passes(static) over the compared tasks. */
  readonly delta: number;
  readonly staticRate: number;
  readonly armRate: number;
}

export interface PairedArmReport {
  readonly tasks: readonly PairedTaskRecord[];
  /** Tasks whose first prompts were not byte-comparable; they are excluded from the differences. */
  readonly excluded: readonly string[];
  readonly differences: readonly PairedDifference[];
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * The hash of the task's own prompt bytes: the last user message, the model id and the offered
 * tools. Earlier turns (the evaluation's warm-up) and the system message are excluded: a real
 * model can answer the same warm-up with different wording, and that must not make two arms'
 * task prompts look different (row 2361's live replay).
 */
export function taskPromptSha256(request: { model?: unknown; messages?: unknown; tools?: unknown }): string {
  const messages = Array.isArray(request.messages) ? request.messages : [];
  const lastUser = [...messages].reverse().find((message) => (message as { role?: unknown } | undefined)?.role === "user") ?? null;
  return sha256Hex(JSON.stringify({ model: request.model ?? null, task: lastUser, tools: request.tools ?? null }));
}

/** Replays every task under every arm (sequentially, arms in a fixed order) and builds the report. */
export async function evaluatePairedArms(tasks: readonly string[], run: ArmTaskRunner): Promise<PairedArmReport> {
  return evaluatePairedArmsByHash(tasks, async (task, arm) => {
    const outcome = await run(task, arm);
    return { firstPromptSha256: sha256Hex(outcome.firstPrompt), passed: outcome.passed };
  });
}

/**
 * Builds the same report from first-prompt hashes a runner already recorded, so a live evaluation
 * can keep hash-only artifacts without ever holding the prompt text in memory (row 2361).
 */
export async function evaluatePairedArmsByHash(
  tasks: readonly string[],
  run: ArmTaskHashRunner,
): Promise<PairedArmReport> {
  if (new Set(tasks).size !== tasks.length) throw new Error("Task names must be unique.");
  const records: PairedTaskRecord[] = [];
  for (const task of tasks) {
    const promptSha256 = {} as Record<PairedArm, string>;
    const passed = {} as Record<PairedArm, boolean>;
    for (const arm of PAIRED_ARMS) {
      const outcome = await run(task, arm);
      promptSha256[arm] = outcome.firstPromptSha256;
      passed[arm] = outcome.passed;
    }
    const byteComparable = PAIRED_ARMS.every((arm) => promptSha256[arm] === promptSha256.static);
    records.push({ task, promptSha256, passed, byteComparable });
  }
  return summarizePairedArms(records);
}

export function summarizePairedArms(records: readonly PairedTaskRecord[]): PairedArmReport {
  const compared = records.filter((record) => record.byteComparable);
  const differences = (["shadow", "route", "full"] as const).map((arm): PairedDifference => {
    let wins = 0;
    let losses = 0;
    let ties = 0;
    for (const record of compared) {
      if (record.passed[arm] === record.passed.static) ties += 1;
      else if (record.passed[arm]) wins += 1;
      else losses += 1;
    }
    const rate = (count: number) => (compared.length === 0 ? 0 : count / compared.length);
    const armPasses = compared.filter((record) => record.passed[arm]).length;
    const staticPasses = compared.filter((record) => record.passed.static).length;
    return { arm, wins, losses, ties, delta: armPasses - staticPasses, staticRate: rate(staticPasses), armRate: rate(armPasses) };
  });
  return { tasks: records, excluded: records.filter((record) => !record.byteComparable).map((record) => record.task), differences };
}

export function renderPairedArmReport(report: PairedArmReport): string {
  const lines = [`Tasks: ${report.tasks.length}; compared: ${report.tasks.length - report.excluded.length}; excluded (prompts not byte-comparable): ${report.excluded.length}`];
  for (const difference of report.differences) {
    lines.push(
      `${difference.arm} vs static: ${difference.wins} better, ${difference.losses} worse, ${difference.ties} equal; ` +
        `pass rate ${(difference.armRate * 100).toFixed(1)}% vs ${(difference.staticRate * 100).toFixed(1)}% (delta ${difference.delta >= 0 ? "+" : ""}${difference.delta})`,
    );
  }
  if (report.excluded.length > 0) lines.push(`Excluded: ${report.excluded.join(", ")}`);
  return lines.join("\n");
}
