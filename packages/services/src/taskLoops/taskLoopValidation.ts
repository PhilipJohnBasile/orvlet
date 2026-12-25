// Host-side re-validation of a loop command (specs/task-loops.md): the Host never trusts the
// composer's parsing for bounds and limits.
import {
  RALPH_MAX_CHECK_COMMAND_CHARS,
  RALPH_MAX_CHECK_STAGES,
  buildRalphCheck,
  RALPH_MAX_CHECK_TIMEOUT_MS,
  RALPH_MAX_ITERATIONS,
  RALPH_MIN_CHECK_TIMEOUT_MS,
  TASK_LOOP_MAX_DELAY_MS,
  TASK_LOOP_MAX_ITERATIONS,
  TASK_LOOP_MAX_PROMPT_CHARS,
  TASK_LOOP_MIN_DELAY_MS,
  type TaskLoopCommand,
} from "@orvlet/shared";

function delayOk(ms: unknown): boolean {
  return typeof ms === "number" && Number.isSafeInteger(ms) && ms >= TASK_LOOP_MIN_DELAY_MS && ms <= TASK_LOOP_MAX_DELAY_MS;
}

function positive(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** An English reason, or null when the command may start. */
export function validateTaskLoopCommand(command: TaskLoopCommand): string | null {
  if (!command || typeof command !== "object") return "The loop command is missing.";
  if (typeof command.prompt !== "string" || !command.prompt.trim()) return "The loop needs a prompt.";
  if (command.prompt.length > TASK_LOOP_MAX_PROMPT_CHARS) return "The prompt is too long (at most 20,000 characters).";
  if ("repair" in command && command.repair !== true) return "The repair option is not valid.";
  if ("repair" in command && command.kind !== "ralph") return "Repair requires a Ralph check.";
  const cap = command.kind === "ralph" ? RALPH_MAX_ITERATIONS : TASK_LOOP_MAX_ITERATIONS;
  if (!Number.isSafeInteger(command.maxIterations) || command.maxIterations < 1 || command.maxIterations > cap) {
    return `The iteration limit must be from 1 to ${cap}.`;
  }
  if (command.budget) {
    const { tokens, costUsd } = command.budget;
    if (tokens !== undefined && !(positive(tokens) && Number.isSafeInteger(tokens))) return "The token budget must be a positive whole number.";
    if (costUsd !== undefined && !positive(costUsd)) return "The cost budget must be a positive amount.";
  }
  switch (command.kind) {
    case "interval":
      return delayOk(command.intervalMs) ? null : "The interval must be between 10s and 24h.";
    case "heartbeat":
      if (!delayOk(command.bounds?.minMs) || !delayOk(command.bounds?.maxMs)) return "Heartbeat bounds must be between 10s and 24h.";
      return command.bounds.minMs <= command.bounds.maxMs ? null : "--min must not be longer than --max.";
    case "ralph": {
      const check = command.check;
      if (!check || typeof check.command !== "string" || !check.command.trim() || /[\r\n]/.test(check.command)) {
        return "The check command must be one line.";
      }
      if (check.stages !== undefined) {
        // Named verification stages (specs/task-loops.md): the Host rebuilds them from the commands.
        if (!Array.isArray(check.stages) || check.stages.length < 1 || check.stages.length > RALPH_MAX_CHECK_STAGES) {
          return `A Ralph loop has 1 to ${RALPH_MAX_CHECK_STAGES} stages.`;
        }
        const rebuilt = buildRalphCheck(
          check.stages.map((stage) => `${String(stage?.name)}: ${String(stage?.command)}`),
          check.timeoutMs,
        );
        if (!rebuilt.ok) return rebuilt.message;
        if (rebuilt.check.command !== check.command || JSON.stringify(rebuilt.check.stages) !== JSON.stringify(check.stages)) {
          return "The verification stages are not valid.";
        }
      } else if (check.command.length > RALPH_MAX_CHECK_COMMAND_CHARS) {
        return "The check command is too long (at most 2,000 characters).";
      }
      const timeoutOk =
        Number.isSafeInteger(check.timeoutMs) && check.timeoutMs >= RALPH_MIN_CHECK_TIMEOUT_MS && check.timeoutMs <= RALPH_MAX_CHECK_TIMEOUT_MS;
      return timeoutOk ? null : "The check timeout must be between 10s and 1h.";
    }
    default:
      return "Unknown loop kind.";
  }
}
