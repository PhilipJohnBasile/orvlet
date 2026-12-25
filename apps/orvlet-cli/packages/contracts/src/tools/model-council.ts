import type { z } from "zod";
import {
  conveneCouncilInputSchema,
  orvletConveneCouncilResponseSchema,
} from "@orvlet/shared/orvlet-protocol";
import { lazyToolJsonSchema } from "./json-schema.js";

export const CONVENE_COUNCIL_TOOL_NAME = "ConveneCouncil";
export const ConveneCouncilInputSchema = conveneCouncilInputSchema;
export const ConveneCouncilOutputSchema = orvletConveneCouncilResponseSchema;
export const ConveneCouncilInputJsonSchema = lazyToolJsonSchema(ConveneCouncilInputSchema);
export const ConveneCouncilOutputJsonSchema = lazyToolJsonSchema(ConveneCouncilOutputSchema);

export type ConveneCouncilInput = z.infer<typeof ConveneCouncilInputSchema>;
export type ConveneCouncilOutput = z.infer<typeof ConveneCouncilOutputSchema>;

export interface ModelCouncilPort {
  convene(request: {
    input: ConveneCouncilInput;
    sessionId: string;
    abortSignal?: AbortSignal;
  }): Promise<ConveneCouncilOutput>;
}
