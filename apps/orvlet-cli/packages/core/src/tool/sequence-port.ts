import type { ToolExecutionResult } from "./types.js";

/** Runtime-owned ordering restriction. It never grants tool permission or manufactures execution. */
export interface ToolSequencePort {
  admit(call: { name: string; input: unknown }, turnId: string): Promise<{
    check(input: unknown): Promise<void>;
    verifyReadContent?(path: string, content: string): void;
    complete(result: ToolExecutionResult): Promise<void>;
    release(): void;
  } | undefined>;
}
