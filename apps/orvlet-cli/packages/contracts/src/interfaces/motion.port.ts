// Editable motion agent tools (specs/editable-motion.md, "Agent tools"). The protocol host
// implements this port per session by asking the owning Host, which answers only for this
// runtime's own workspace and task.
import type { OrvletMotionOperation, OrvletMotionResponse } from "@orvlet/shared";

/** Thrown when the Host does not offer editable motion, so the tool can say so instead of failing. */
export class MotionUnavailableError extends Error {
  constructor(message = "Editable motion is not available on this Orvlet host.") {
    super(message);
    this.name = "MotionUnavailableError";
  }
}

export interface MotionPort {
  /**
   * `toolCallId` makes the request idempotent: a repeated create for the same tool call returns
   * the first document.
   */
  request(input: {
    sessionId: string;
    toolCallId: string;
    operation: OrvletMotionOperation;
    abortSignal?: AbortSignal;
  }): Promise<OrvletMotionResponse>;
}
