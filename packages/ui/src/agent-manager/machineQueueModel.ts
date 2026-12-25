// The machine queue view's pure text and ordering (specs/machine-scheduler.md): which jobs are
// shown in which order, and one sentence for each state. No React, no clock reads beyond the ones
// passed in.
import type { MachineJob, MachineJobKind } from "@orvlet/shared/machine-scheduler";
import { formatBytes } from "@orvlet/shared/machine-scheduler";
import type { MachineSchedulerSnapshot } from "@orvlet/shared/machine-scheduler-snapshot";

export const MACHINE_JOB_KIND_LABELS: Record<MachineJobKind, string> = {
  build: "Build",
  app: "App run",
  gpu: "GPU",
  bench: "Benchmark",
};

export function machineQueueSummary(snapshot: MachineSchedulerSnapshot | null): string {
  if (!snapshot) return "Reading the queue…";
  const running = snapshot.jobs.filter((job) => job.state === "running").length;
  const queued = snapshot.jobs.filter((job) => job.state === "queued").length;
  const deadlocked = snapshot.jobs.filter((job) => job.state === "deadlocked").length;
  const parts = [`${running} running`, `${queued} waiting`];
  if (deadlocked > 0) parts.push(`${deadlocked} deadlocked`);
  if (snapshot.runner === "observer") parts.push("another Orvlet window runs this queue");
  return parts.join(" · ");
}

/** Running first, then waiting in admission order, then deadlocked; finished jobs are not rows. */
export function machineQueueJobs(snapshot: MachineSchedulerSnapshot | null): MachineJob[] {
  if (!snapshot) return [];
  const rank = (job: MachineJob): number => (job.state === "running" ? 0 : job.state === "queued" ? 1 : 2);
  return [...snapshot.jobs]
    .filter((job) => job.state === "running" || job.state === "queued" || job.state === "deadlocked")
    .sort(
      (left, right) =>
        rank(left) - rank(right) ||
        (snapshot.positions[left.id] ?? 0) - (snapshot.positions[right.id] ?? 0) ||
        left.createdAt - right.createdAt,
    );
}

export function machineJobReason(snapshot: MachineSchedulerSnapshot, job: MachineJob): string {
  if (job.state === "running") return "Running.";
  if (job.state === "deadlocked") return job.reason ?? "A dependency can never finish.";
  return snapshot.waits[job.id] ?? job.reason ?? "Queued.";
}

export function machineJobTimeText(job: MachineJob, now: number): string {
  const since = job.state === "running" ? job.startedAt : job.createdAt;
  if (since === undefined) return "";
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  const time = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return job.state === "running" ? `running ${time}` : `waiting ${time}`;
}

export function machineSlotText(snapshot: MachineSchedulerSnapshot): string {
  return (["build", "app", "gpu", "bench"] as const)
    .map((kind) => `${MACHINE_JOB_KIND_LABELS[kind]} ${snapshot.slots[kind].inUse}/${snapshot.slots[kind].limit}`)
    .join(" · ");
}

export function machineMemoryText(snapshot: MachineSchedulerSnapshot): string {
  const memory = snapshot.memory;
  if (!memory) return "Memory has not been sampled yet.";
  return `${formatBytes(memory.availableBytes)} available of ${formatBytes(memory.totalBytes)} · ${formatBytes(memory.swapUsedBytes)} swapped`;
}

export function machineGuardText(snapshot: MachineSchedulerSnapshot): string | null {
  return snapshot.guard.ok ? null : (snapshot.guard.reason ?? "Work is paused by the memory guard.");
}

export function machineDeadlockText(snapshot: MachineSchedulerSnapshot): string | null {
  if (snapshot.deadlocks.length === 0) return null;
  const first = snapshot.deadlocks[0]!;
  const more = snapshot.deadlocks.length > 1 ? ` (+${snapshot.deadlocks.length - 1} more)` : "";
  return `Deadlock: ${first.reason}${more}`;
}

export function machineFinishedCount(snapshot: MachineSchedulerSnapshot | null): number {
  return snapshot ? snapshot.jobs.filter((job) => job.state !== "queued" && job.state !== "running" && job.state !== "deadlocked").length : 0;
}
