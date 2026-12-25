import { randomUUID } from "node:crypto";
import { ImageGenerationUnavailableError, type ImageGenerationPort } from "@orvlet/contracts";
import {
  isPngBytes,
  orvletGenerateImageResponseSchema,
  orvletProtocolMethods,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import { BackgroundNotUniformError, removeBackground } from "@orvlet/adapters/image";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

/** A model load and a large image can take minutes; the tool's own timeout is the same. */
const GENERATE_IMAGE_TIMEOUT_MS = 30 * 60_000;

/**
 * GenerateImage (specs/orvlet-engine-images.md): asks the owning Host to generate with this Mac's
 * Orvlet Engine for this runtime's own workspace binding; the Host refuses any other.
 */
export function createProtocolImageGenerationPort(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
): ImageGenerationPort {
  return {
    async generate(input) {
      let result;
      try {
        result = await context.requestClient(
          orvletProtocolMethods.interactionGenerateImage,
          {
            requestId: `${input.sessionId}:generate-image:${randomUUID()}`,
            sessionId: input.sessionId,
            workspace,
            prompt: input.prompt,
            ...(input.sourcePng ? { sourcePng: Buffer.from(input.sourcePng).toString("base64") } : {}),
            ...(input.maskPng ? { maskPng: Buffer.from(input.maskPng).toString("base64") } : {}),
            ...(input.size ? { size: input.size } : {}),
            ...(input.steps !== undefined ? { steps: input.steps } : {}),
            ...(input.seed !== undefined ? { seed: input.seed } : {}),
            ...(input.strength !== undefined ? { strength: input.strength } : {}),
            ...(input.control
              ? {
                  controlPng: Buffer.from(input.control.png).toString("base64"),
                  controlType: input.control.type,
                  ...(input.control.model !== undefined ? { controlModel: input.control.model } : {}),
                  ...(input.control.scale !== undefined ? { controlScale: input.control.scale } : {}),
                }
              : {}),
          },
          orvletGenerateImageResponseSchema,
          { signal: input.abortSignal, timeoutMs: GENERATE_IMAGE_TIMEOUT_MS },
        );
      } catch (error) {
        // Only "method not found" proves an older Host; every other failure is reported as is.
        if (error instanceof ProtocolRequestError && error.code === -32601) {
          throw new ImageGenerationUnavailableError();
        }
        throw error;
      }
      if (!result.ok) throw new Error(result.errorMessage);
      let png = new Uint8Array(Buffer.from(result.png, "base64"));
      if (!isPngBytes(png)) throw new Error("The Host returned an image that is not a PNG.");
      // Transparent background (specs/orvlet-engine-images.md): the image was drawn on a plain background.
      if (input.background === "transparent") {
        try {
          png = new Uint8Array(await removeBackground(png));
        } catch (error) {
          if (error instanceof BackgroundNotUniformError) throw error;
          throw new Error("The image could not be given a transparent background.");
        }
      }
      return {
        png,
        width: result.width,
        height: result.height,
        seed: result.seed,
        steps: result.steps,
        model: result.model,
        seconds: result.seconds,
        ...(result.control ? { control: result.control } : {}),
        ...(result.conditioning ? { conditioning: result.conditioning } : {}),
      };
    },
  };
}
