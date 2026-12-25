import { z } from "zod";

/**
 * Host → CLI methods for live artifact tool calls (specs/live-artifacts.md). Session scoped; the CLI
 * re-checks everything and always asks for approval unless the per-artifact rule allows the tool.
 */
export const orvletLiveArtifactMethods = {
  callTool: "session/liveArtifact/callTool",
  callResult: "session/liveArtifact/callResult",
} as const;

const LIVE_ARTIFACT_CALL_ID = /^artifact_[A-Za-z0-9-]{1,64}$/;

export const orvletLiveArtifactCallToolParamsSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    toolName: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/),
    arguments: z.record(z.string(), z.unknown()).default({}),
    artifactTitle: z.string().trim().min(1).max(256),
    allowedByArtifactRule: z.boolean().default(false),
  })
  .strict();
export type OrvletLiveArtifactCallToolParams = z.input<typeof orvletLiveArtifactCallToolParamsSchema>;

export const orvletLiveArtifactCallStartedSchema = z
  .object({ callId: z.string().regex(LIVE_ARTIFACT_CALL_ID) })
  .strict();
export type OrvletLiveArtifactCallStarted = z.infer<typeof orvletLiveArtifactCallStartedSchema>;

export const orvletLiveArtifactCallResultParamsSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    callId: z.string().regex(LIVE_ARTIFACT_CALL_ID),
  })
  .strict();

export const orvletLiveArtifactToolResultSchema = z
  .object({
    content: z
      .array(z.object({ type: z.literal("text"), text: z.string().max(256 * 1024) }).strict())
      .max(1),
    isError: z.boolean().optional(),
  })
  .strict();
export type OrvletLiveArtifactToolResult = z.infer<typeof orvletLiveArtifactToolResultSchema>;

export const orvletLiveArtifactCallResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }).strict(),
  z.object({ status: z.literal("done"), result: orvletLiveArtifactToolResultSchema }).strict(),
  z.object({ status: z.literal("unknown") }).strict(),
]);
export type OrvletLiveArtifactCallResult = z.infer<typeof orvletLiveArtifactCallResultSchema>;
