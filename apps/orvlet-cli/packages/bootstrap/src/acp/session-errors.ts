// Errors a session raises for a failed turn or an internal fault (specs/sdk-host-control.md, row 1785).
import { terminalReasonOfError } from "@orvlet/core";
import { AcpError, AcpErrorCode } from "./protocol.js";

export function internalSessionError(error: unknown): AcpError {
  return new AcpError(
    AcpErrorCode.InternalError,
    error instanceof Error && error.message ? error.message : "The turn failed.",
  );
}

/** A turn that failed: the error carries why the run ended (specs/sdk-host-control.md, row 1785). */
export function turnFailure(error: unknown): AcpError {
  return new AcpError(
    AcpErrorCode.InternalError,
    error instanceof Error && error.message ? error.message : "The turn failed.",
    { terminalReason: terminalReasonOfError(error instanceof Error ? error : undefined) },
  );
}
