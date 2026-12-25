// Named verification stages of a Ralph loop (specs/task-loops.md, "Named verification stages"):
// the check's shape, the typed --check values turned into stages, and each stage's result. Pure.

export const RALPH_MAX_CHECK_COMMAND_CHARS = 2_000;

/** A named verification stage of a Ralph loop (specs/task-loops.md, "Named verification stages"). */
export interface RalphCheckStage {
  name: string;
  command: string;
}

export const RALPH_MAX_CHECK_STAGES = 4;
const RALPH_STAGE_PREFIX_RE = /^([a-z][a-z0-9-]{0,19}):\s+(\S[\s\S]*)$/u;

export interface TaskLoopCheck {
  /** The command, or with several stages their display form ("lint: pnpm lint · test: pnpm test"). */
  command: string;
  timeoutMs: number;
  /** 1–4 named stages run in order; absent for a single unnamed check. */
  stages?: RalphCheckStage[];
  /** "Workspace write · network off", filled in once the sandbox was resolved. */
  sandbox?: string;
}

export type RalphStageStatus = "passed" | "failed" | "timed-out" | "not-run";

export interface RalphStageResult {
  name: string;
  status: RalphStageStatus;
  exitCode?: number | null;
  durationMs?: number;
}

/** The stages of a check: its own stages, or the single check as one stage named "check". */
export function ralphCheckStages(check: Pick<TaskLoopCheck, "command" | "stages">): RalphCheckStage[] {
  return check.stages && check.stages.length > 0 ? check.stages.map((stage) => ({ ...stage })) : [{ name: "check", command: check.command }];
}

export function formatRalphStagesCommand(stages: readonly RalphCheckStage[]): string {
  return stages.map((stage) => `${stage.name}: ${stage.command}`).join(" · ");
}

/** Builds the check from the typed `--check` values (names from a "name: " prefix). */
export function buildRalphCheck(
  values: readonly string[],
  timeoutMs: number,
): { ok: true; check: TaskLoopCheck } | { ok: false; message: string } {
  if (values.length === 0) return { ok: false, message: '/ralph needs a check command: /ralph --check "npm test" <prompt>.' };
  if (values.length > RALPH_MAX_CHECK_STAGES) return { ok: false, message: `/ralph takes at most ${RALPH_MAX_CHECK_STAGES} checks.` };
  const stages = values.map((value, index) => {
    const match = RALPH_STAGE_PREFIX_RE.exec(value.trim());
    const fallback = values.length === 1 ? "check" : `check ${index + 1}`;
    return match ? { name: match[1]!, command: match[2]!.trim() } : { name: fallback, command: value.trim() };
  });
  for (const stage of stages) {
    if (!stage.command || /[\r\n]/.test(stage.command)) return { ok: false, message: "The check command must be one line." };
    if (stage.command.length > RALPH_MAX_CHECK_COMMAND_CHARS) {
      return { ok: false, message: "The check command is too long (at most 2,000 characters)." };
    }
  }
  if (new Set(stages.map((stage) => stage.name)).size !== stages.length) return { ok: false, message: "Each stage needs its own name." };
  if (stages.length === 1 && stages[0]!.name === "check") return { ok: true, check: { command: stages[0]!.command, timeoutMs } };
  return { ok: true, check: { command: formatRalphStagesCommand(stages), timeoutMs, stages } };
}

