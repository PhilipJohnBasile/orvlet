// Additional parsing/identification of structural error codes (shared pre-check and classification).
//
// The shared pre-check used the `error.message` rule to distinguish: "not an attachment" / not authorized / others.
// Once the RPC layer wraps, localizes, or replaces messages (e.g. a ZodError from a schema validation failure), classification fails immediately
// and falls back to lower certainty. The contract ( AGENTS.md "Do not rely on error text to make flow decisions.")
// Where a stable error code is required, this module is the single source of truth for the contract.
//
// Transport path: an Error thrown by the CLI with a `code` field; `toProtocolError` sets the string code
// into JSON-RPC `error.data.code`; the client reads it back with readOrvletAttachmentFaultCode.

export const ORVLET_ATTACHMENT_FAULT_CODES = {
  /** The host does not implement the stat capability. */
  statUnsupported: "fault.attachment.statUnsupported",
  /** host has no read capability. */
  readUnsupported: "fault.attachment.readUnsupported",
  /** ref direction route exists but the ordinary document does not. */
  statNotFile: "fault.attachment.statNotFile",
  /** share stat: the target line/ref is not in the current session; authorization refused. */
  shareStatNotAuthorized: "fault.attachment.shareStatNotAuthorized",
  /** share read: the target line/ref is not in the current session; authorization refused. */
  shareReadNotAuthorized: "fault.attachment.shareReadNotAuthorized",
  /** share stat: the connection is not trusted. */
  shareStatConnectionUntrusted: "fault.attachment.shareStatConnectionUntrusted",
  /** share read: the connection is not trusted. */
  shareReadConnectionUntrusted: "fault.attachment.shareReadConnectionUntrusted",
  /** The attachment has disappeared from disk (ENOENT is inconclusive). */
  shareStatNotFound: "fault.attachment.shareStatNotFound",
  /** The actual size exceeds the upper bound stat can represent. */
  shareStatTooLarge: "fault.attachment.shareStatTooLarge",
  /** The number of attachments exceeds the preview/Read the upper limit of the trail and cannot be transferred. */
  previewTooLarge: "fault.attachment.previewTooLarge",
  /** Results of reading are not predictable media types. */
  previewNotMedia: "fault.attachment.previewNotMedia",
} as const;

export type OrvletAttachmentFaultCode =
  (typeof ORVLET_ATTACHMENT_FAULT_CODES)[keyof typeof ORVLET_ATTACHMENT_FAULT_CODES];

const KNOWN_FAULT_CODES = new Set<string>(Object.values(ORVLET_ATTACHMENT_FAULT_CODES));

export function isOrvletAttachmentFaultCode(value: unknown): value is OrvletAttachmentFaultCode {
  return typeof value === "string" && KNOWN_FAULT_CODES.has(value);
}

/**
 * Additional error with stabil error code.`code` is string, `toProtocolError` I will put it in
 * JSON-RPC `error.data.code`, Therefore, the same process and cross-process can be classified by code.
 */
export class OrvletAttachmentFaultError extends Error {
  readonly code: OrvletAttachmentFaultCode;

  constructor(code: OrvletAttachmentFaultCode, options?: { cause?: unknown; message?: string }) {
    // message The assumption is fault Code itself, the text matching of the old version of client still hits.
    super(
      options?.message ?? code,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "OrvletAttachmentFaultError";
    this.code = code;
  }
}

/**
 * Read the attachment from any error fault The code:
 * - The process is thrown OrvletAttachmentFaultError / with code of Error;
 * - by trans JSON-RPC Return to `error.data.code`;
 * - The old version CLI Only the correspondence of the message text (see the note below).
 */
export function readOrvletAttachmentFaultCode(error: unknown): OrvletAttachmentFaultCode | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as { code?: unknown; data?: unknown };
  if (isOrvletAttachmentFaultCode(candidate.code)) return candidate.code;
  if (candidate.data && typeof candidate.data === "object") {
    const data = candidate.data as { code?: unknown };
    if (isOrvletAttachmentFaultCode(data.code)) return data.code;
  }
  // Backwards compatibility: desktop client may connect to older orvlet-cli without structured error codes.
  // Match error.message exactly when it equals a known fault code, avoiding loose substring matching.
  if (error instanceof Error && isOrvletAttachmentFaultCode(error.message)) return error.message;
  return undefined;
}
