// ============================================================
// PhoneControl tool and PhoneControlPort (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706)
// ============================================================

import { z } from "zod";
import type { OrvletPhoneControlExecuteParams, OrvletPhoneControlExecuteResult } from "@orvlet/shared/phone-control";
import { contractInteger } from "../schema-integer.js";
import { toToolJsonSchema } from "./json-schema.js";

export const PHONE_CONTROL_TOOL_NAME = "PhoneControl";

const coordinate = z.number().finite().min(0).max(100_000);

export const PhoneControlInputSchema = z
  .object({
    action: z
      .enum(["observe", "tap", "type", "swipe", "home", "back"])
      .describe("observe reads the screen; every other action needs the observation_id of the latest observe."),
    observation_id: z.string().trim().min(1).max(128).optional(),
    target: z.string().trim().min(1).max(32).optional().describe("Control id from observe (tap, type)."),
    text: z.string().min(1).max(500).optional().describe("Text for type (printable ASCII on Android)."),
    from_x: coordinate.optional(),
    from_y: coordinate.optional(),
    to_x: coordinate.optional(),
    to_y: coordinate.optional(),
    duration_ms: contractInteger().min(50).max(3_000).optional(),
  })
  .strict();
export type PhoneControlInput = z.infer<typeof PhoneControlInputSchema>;
export const PhoneControlInputJsonSchema = toToolJsonSchema(PhoneControlInputSchema);

export const PhoneControlToolOutputSchema = z
  .object({ text: z.string() })
  .strict();
export type PhoneControlToolOutput = z.infer<typeof PhoneControlToolOutputSchema>;
export const PhoneControlToolOutputJsonSchema = toToolJsonSchema(PhoneControlToolOutputSchema);

/**
 * The owning Local Host reads the granted phone and dispatches one verified action
 * (`interaction/phoneControlExecute`). The runtime never talks to the device itself.
 */
export interface PhoneControlPort {
  execute(input: {
    sessionId: string;
    command: OrvletPhoneControlExecuteParams["command"];
    signal?: AbortSignal;
  }): Promise<OrvletPhoneControlExecuteResult>;
  /**
   * Whether `sessionId` may read `targetSessionId`'s history: a phone-local conversation is never
   * read from another conversation (ReadSessionContext). Asked of the owning Host every time.
   */
  isSessionReadable(input: { sessionId: string; targetSessionId: string }): Promise<boolean>;
}
