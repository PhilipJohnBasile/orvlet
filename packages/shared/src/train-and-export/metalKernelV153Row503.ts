/**
 * Train → Custom Metal kernel (specs/mlx-custom-metal-kernels-v153-row-1268.md, "App entry"; row 503):
 * the renderer ↔ Main messages for the Engine's one-shot `metal-kernel` runner.
 */
import { z } from "zod";

/** Main refuses a request text larger than this before it starts anything (the Engine's own limit is larger). */
export const METAL_KERNEL_MAX_REQUEST_CHARACTERS = 4 * 1024 * 1024;
/** What the result view keeps of the Engine's JSON result and of its diagnostics. */
export const METAL_KERNEL_MAX_RESULT_CHARACTERS = 256 * 1024;
export const METAL_KERNEL_MAX_DIAGNOSTIC_CHARACTERS = 64 * 1024;

export const runMetalKernelRequestSchema = z
  .object({
    op: z.literal("runMetalKernel"),
    requestId: z.string().uuid(),
    /** The user reviewed the kernel source and approved running it on this Mac's GPU. */
    approved: z.literal(true),
    /** The command's stdin, exactly as the user wrote it. */
    request: z.string().min(2).max(METAL_KERNEL_MAX_REQUEST_CHARACTERS),
  })
  .strict();
export const cancelMetalKernelRequestSchema = z.object({ op: z.literal("cancelMetalKernel"), requestId: z.string().uuid() }).strict();

export const METAL_KERNEL_STATUSES = ["completed", "failed", "cancelled", "timed_out"] as const;
export interface MetalKernelRunResult {
  readonly requestId: string;
  readonly status: (typeof METAL_KERNEL_STATUSES)[number];
  /** The command's exit status; null when a signal ended it. */
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly elapsedMs: number;
  /** The Engine's JSON result line (output tensors), possibly truncated for display. */
  readonly resultJson: string;
  readonly resultTruncated: boolean;
  /** The Engine's stderr (compiler log, validation faults), possibly truncated. */
  readonly diagnostics: string;
  readonly diagnosticsTruncated: boolean;
}

/** The example the editor starts with: an elementwise exponential over four values. */
export const METAL_KERNEL_EXAMPLE_REQUEST = JSON.stringify(
  {
    name: "elementwise_exp",
    inputNames: ["input"],
    outputNames: ["output"],
    source: "uint elem = thread_position_in_grid.x; T value = input[elem]; output[elem] = metal::exp(value);",
    template: [{ name: "T", value: "float32" }],
    inputs: [{ shape: [4], dtype: "float32", values: [0, 1, 2, 3] }],
    grid: [4, 1, 1],
    threadGroup: [4, 1, 1],
    outputShapes: [[4]],
    outputDTypes: ["float32"],
    timeoutMilliseconds: 30000,
  },
  null,
  2,
);
