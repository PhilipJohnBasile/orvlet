/** An RFB failure with the code the viewer shows (specs/vnc-framebuffer-preview.md). */
import type { FramebufferErrorCode } from "@orvlet/shared/framebuffer";

export class RfbError extends Error {
  constructor(
    readonly code: FramebufferErrorCode,
    message: string,
  ) {
    super(message);
  }
}
