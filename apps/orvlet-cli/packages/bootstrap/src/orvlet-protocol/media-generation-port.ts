import { randomUUID } from "node:crypto";
import { MediaGenerationUnavailableError, type MediaGenerationPort } from "@orvlet/contracts";
import { orvletGenerateMediaResponseSchema, orvletProtocolMethods, type OrvletWorkspaceRef } from "@orvlet/shared";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

/** A model load and a short video clip can take many minutes; the tool's own timeout is the same. */
const GENERATE_MEDIA_TIMEOUT_MS = 30 * 60_000;

/**
 * GenerateMedia (specs/media-creation-jobs.md): asks the owning Host to run one media job on a local
 * route for this runtime's own workspace binding; the Host refuses any other.
 */
export function createProtocolMediaGenerationPort(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
): MediaGenerationPort {
  return {
    async generate(input) {
      let result;
      try {
        result = await context.requestClient(
          orvletProtocolMethods.interactionGenerateMedia,
          {
            requestId: `${input.sessionId}:generate-media:${randomUUID()}`,
            sessionId: input.sessionId,
            workspace,
            prompt: input.prompt,
            modality: input.modality,
            ...(input.routeId ? { routeId: input.routeId } : {}),
            ...(input.count !== undefined ? { count: input.count } : {}),
            ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
            ...(input.settings ? { settings: input.settings } : {}),
            ...(input.reference
              ? { inputAssets: [{ name: input.reference.name, base64: Buffer.from(input.reference.bytes).toString("base64") }] }
              : {}),
          },
          orvletGenerateMediaResponseSchema,
          { signal: input.abortSignal, timeoutMs: GENERATE_MEDIA_TIMEOUT_MS },
        );
      } catch (error) {
        // Only "method not found" proves an older Host; every other failure is reported as is.
        if (error instanceof ProtocolRequestError && error.code === -32601) throw new MediaGenerationUnavailableError();
        throw error;
      }
      if (!result.ok) throw new Error(result.errorMessage);
      return { jobId: result.jobId, routeId: result.routeId, model: result.model, artifacts: result.artifacts };
    },
  };
}
