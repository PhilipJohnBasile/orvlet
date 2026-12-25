import {
  RUNNER_TRAINING_DEADLINE_GRACE_MS,
  RUNNER_TRAINING_MAX_EVENTS,
  runnerProgressFromLines,
  type RunnerTrainingJob,
  type RunnerTrainingRemoteStatus,
} from "@orvlet/shared/train-and-export";

/**
 * How a runner's status answer changes a job (specs/runner-training-jobs-row-1562.md, "Following,
 * budget, cancel and restart"). Pure: no I/O, the caller persists the result and sends any cancel.
 */
const TEXT_LIMIT = 600;

/** One line of plain text for job records: control characters become spaces, then it is shortened. */
export function clipRunnerText(text: string, limit = TEXT_LIMIT): string {
  const cleaned = Array.from(text, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f ? " " : character;
  })
    .join("")
    .replace(/ {2,}/gu, " ")
    .trim();
  return (cleaned || "No detail.").slice(0, limit);
}

export function withRunnerEvent(job: RunnerTrainingJob, at: number, kind: string, message: string): RunnerTrainingJob {
  return { ...job, events: [...job.events, { at, kind, message: clipRunnerText(message) }].slice(-RUNNER_TRAINING_MAX_EVENTS) };
}

const OUTCOMES = ["succeeded", "failed", "cancelled", "timed-out", "cpu-limit"] as const;
type Outcome = (typeof OUTCOMES)[number];

/**
 * The job after one status answer, and whether Main must ask the runner to stop it (the second fence
 * behind the runner's own wall-clock limit). Ended states never change again; the runner's outcome wins.
 */
export function applyRunnerStatus(job: RunnerTrainingJob, status: RunnerTrainingRemoteStatus, now: number): { job: RunnerTrainingJob; cancelForDeadline: boolean } {
  let next: RunnerTrainingJob = {
    ...job,
    lastPolledAt: now,
    remote: {
      state: status.state,
      ...(status.exitCode !== undefined ? { exitCode: status.exitCode } : {}),
      ...(status.signal !== undefined ? { signal: status.signal } : {}),
      ...(status.wallSeconds !== undefined ? { wallSeconds: status.wallSeconds } : {}),
      ...(status.cpuSeconds !== undefined ? { cpuSeconds: status.cpuSeconds } : {}),
      ...(status.startedAt !== undefined ? { startedAt: status.startedAt } : {}),
      ...(status.deadlineAt !== undefined ? { deadlineAt: status.deadlineAt } : {}),
      ...(status.endedAt !== undefined ? { endedAt: status.endedAt } : {}),
      ...(status.manifestSHA256 ? { manifestSHA256: status.manifestSHA256 } : {}),
      ...(status.stderrTail ? { stderrTail: status.stderrTail.slice(-4000) } : {}),
    },
  };
  const progress = runnerProgressFromLines(status.progressTail ?? []);
  if (progress) next.progress = { ...job.progress, ...progress };
  if ((OUTCOMES as readonly string[]).includes(status.state)) {
    const state = status.state as Outcome;
    const messages: Record<Outcome, string> = {
      succeeded: "The runner reports the training succeeded.",
      failed: `The training process failed on the runner (exit ${status.exitCode ?? "?"}${status.signal ? `, signal ${status.signal}` : ""}).`,
      cancelled: "The runner stopped the job as requested.",
      "timed-out": `The runner stopped the job at its ${job.budget.maxMinutes}-minute wall-clock limit.`,
      "cpu-limit": `The runner stopped the job at its ${job.budget.maxCpuMinutes ?? "?"}-minute CPU-time limit.`,
    };
    next = { ...next, state };
    if (state === "failed") next.error = clipRunnerText(`${messages.failed} ${status.stderrTail?.split("\n").slice(-3).join(" ") ?? ""}`);
    const figures = `Wall ${status.wallSeconds ?? "?"} s, CPU ${status.cpuSeconds ?? "?"} s${status.manifestSHA256 ? `, output manifest ${status.manifestSHA256.slice(0, 16)}…` : ""}.`;
    return { job: withRunnerEvent(next, now, state, `${messages[state]} ${figures}`), cancelForDeadline: false };
  }
  if (status.state === "lost" || (status.state === "missing" && job.state !== "submission-unconfirmed")) {
    const lost = status.state === "lost";
    next = { ...next, state: "lost", error: lost ? "The runner's supervisor stopped without an outcome (for example a reboot)." : "The job folder is gone from the runner." };
    return { job: withRunnerEvent(next, now, "lost", lost ? "The supervisor is gone without an outcome; nothing is restarted." : "The job folder no longer exists on the runner."), cancelForDeadline: false };
  }
  if (job.state === "submission-unconfirmed") {
    if (status.state === "running") next = withRunnerEvent({ ...next, state: "running" }, now, "adopted", "The runner confirms the job is running.");
    else if (status.state === "missing" || status.state === "prepared") {
      next = withRunnerEvent({ ...next, state: "failed", error: "The start request did not reach the runner; nothing ran. Review and submit again." }, now, "not-started", "The runner never started the job; it is not started again.");
    }
    return { job: next, cancelForDeadline: false };
  }
  if (status.state === "running" && status.deadlineAt && now > status.deadlineAt + RUNNER_TRAINING_DEADLINE_GRACE_MS && !job.cancelRequestedAt) {
    next = withRunnerEvent({ ...next, cancelRequestedAt: now, state: "cancelling" }, now, "deadline", "The job outlived its wall-clock limit; Orvlet asked the runner to stop it.");
    return { job: next, cancelForDeadline: true };
  }
  return { job: next, cancelForDeadline: false };
}
