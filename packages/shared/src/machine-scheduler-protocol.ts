// Wire format of the machine scheduler (specs/machine-scheduler.md): the request an agent writes
// into the queue's inbox, and the state file the Local Host's runner writes and every reader folds.
// Validated at both ends: a malformed request is refused with a sentence, never half-run.
import { z } from "zod";
import {
  MACHINE_JOB_KINDS,
  MACHINE_JOB_PRIORITIES,
  MACHINE_JOB_STATES,
  MACHINE_MAX_AGENT,
  MACHINE_MAX_ARGV,
  MACHINE_MAX_ARG_LENGTH,
  MACHINE_MAX_DEPS,
  MACHINE_MAX_JOB_MEMORY_BYTES,
  MACHINE_MAX_JOB_TIMEOUT_MS,
  MACHINE_MAX_LABEL,
  MACHINE_OUTPUT_LINE_LENGTH,
  MACHINE_OUTPUT_TAIL_LINES,
  MACHINE_SCHEDULER_VERSION,
} from "./machine-scheduler.js";

export const MACHINE_JOB_ID_PATTERN = /^job_[a-z0-9]{8,32}$/u;

const argvSchema = z.array(z.string().min(1).max(MACHINE_MAX_ARG_LENGTH)).min(1).max(MACHINE_MAX_ARGV);
const jobIdSchema = z.string().regex(MACHINE_JOB_ID_PATTERN);

export const machineJobRequestSchema = z.object({
  version: z.literal(MACHINE_SCHEDULER_VERSION),
  id: jobIdSchema,
  kind: z.enum(MACHINE_JOB_KINDS),
  label: z.string().min(1).max(MACHINE_MAX_LABEL),
  agent: z.string().min(1).max(MACHINE_MAX_AGENT),
  priority: z.enum(MACHINE_JOB_PRIORITIES),
  argv: argvSchema,
  cwd: z.string().min(1).optional(),
  memoryBytes: z.number().int().positive().max(MACHINE_MAX_JOB_MEMORY_BYTES),
  needs: z.array(jobIdSchema).max(MACHINE_MAX_DEPS).default([]),
  timeoutMs: z.number().int().positive().max(MACHINE_MAX_JOB_TIMEOUT_MS),
  createdAt: z.number().int().nonnegative(),
});
export type MachineJobRequest = z.infer<typeof machineJobRequestSchema>;

export const machineJobSchema = machineJobRequestSchema
  .omit({ version: true })
  .extend({
    state: z.enum(MACHINE_JOB_STATES),
    startedAt: z.number().int().nonnegative().optional(),
    finishedAt: z.number().int().nonnegative().optional(),
    exitCode: z.number().int().optional(),
    reason: z.string().max(600).optional(),
    outputTail: z.array(z.string().max(MACHINE_OUTPUT_LINE_LENGTH)).max(MACHINE_OUTPUT_TAIL_LINES).optional(),
  });
export type StoredMachineJob = z.infer<typeof machineJobSchema>;

export const machineMemorySampleSchema = z.object({
  availableBytes: z.number().nonnegative(),
  totalBytes: z.number().nonnegative(),
  swapUsedBytes: z.number().nonnegative(),
  swapTotalBytes: z.number().nonnegative(),
  sampledAt: z.number().int().nonnegative(),
});

export const machineSchedulerStateSchema = z.object({
  version: z.literal(MACHINE_SCHEDULER_VERSION),
  runner: z.enum(["running", "observer", "stopped"]),
  updatedAt: z.number().int().nonnegative(),
  jobs: z.array(machineJobSchema).max(200),
  /** The last memory reading, so `orvlet machine status` explains the queue as the app does. */
  memory: machineMemorySampleSchema.optional(),
});
export type MachineSchedulerStateFile = z.infer<typeof machineSchedulerStateSchema>;

/** One sentence for a request the runner refused, measured against the same limits. */
export function machineJobRequestProblem(value: unknown): string | undefined {
  const parsed = machineJobRequestSchema.safeParse(value);
  if (parsed.success) return undefined;
  const issue = parsed.error.issues[0];
  const path = issue?.path.join(".");
  return `${path ? `${path}: ` : ""}${issue?.message ?? "The job request is not valid."}`;
}
