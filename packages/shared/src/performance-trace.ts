import { z } from "zod";

export const performanceTraceActionSchema = z.enum(["start", "stop", "save"]);
export type PerformanceTraceAction = z.infer<typeof performanceTraceActionSchema>;

export const performanceTraceStateSchema = z.object({
  revision: z.number().int().nonnegative(),
  phase: z.enum([
    "idle",
    "starting",
    "recording",
    "stopping",
    "ready",
    "saving",
    "stop-failed",
    "file-failed",
  ]),
  recoveryDirectory: z.string(),
  startedAt: z.number().optional(),
  tracePath: z.string().optional(),
  sizeBytes: z.number().nonnegative().optional(),
  savedPath: z.string().optional(),
  error: z.string().optional(),
});
export type PerformanceTraceState = z.infer<typeof performanceTraceStateSchema>;
