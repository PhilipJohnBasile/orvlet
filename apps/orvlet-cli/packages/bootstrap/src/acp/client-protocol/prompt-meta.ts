// `_meta` of `session/prompt` (specs/client-protocol-extensions.md): the verbatim switch (row 1863)
// and the caller's W3C trace context (row 1886). Anything malformed is refused; nothing is guessed.
import type { TraceContext, SessionId, TraceId } from "@orvlet/contracts";
import { AcpError, AcpErrorCode, type AcpContentBlock } from "../protocol.js";
import type { UserPromptInput } from "../../app/types.js";

/** Options of one prompt that come from `_meta` (specs/client-protocol-extensions.md). */
export interface AcpPromptOptions {
  verbatim?: boolean;
  traceContext?: TraceContext;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u;
const TRACESTATE_MAX = 512;

export interface ParsedTraceparent {
  traceId: string;
  spanId: string;
  flags: string;
}

export function parseTraceparent(value: string): ParsedTraceparent | undefined {
  const match = TRACEPARENT.exec(value);
  if (!match) return undefined;
  const [, traceId, spanId, flags] = match as unknown as [string, string, string, string];
  if (/^0+$/u.test(traceId) || /^0+$/u.test(spanId)) return undefined;
  return { traceId, spanId, flags };
}

function invalid(message: string): AcpError {
  return new AcpError(AcpErrorCode.InvalidParams, message);
}

/** Reads the prompt-level options out of `_meta`. */
export function parsePromptMeta(
  meta: Record<string, unknown> | null | undefined,
  sessionId: string,
): AcpPromptOptions {
  const options: AcpPromptOptions = {};
  const orvlet = meta?.orvlet;
  if (orvlet !== undefined && orvlet !== null) {
    if (typeof orvlet !== "object" || Array.isArray(orvlet)) throw invalid("_meta.orvlet must be an object.");
    const verbatim = (orvlet as Record<string, unknown>).verbatim;
    if (verbatim !== undefined) {
      if (typeof verbatim !== "boolean") throw invalid("_meta.orvlet.verbatim must be true or false.");
      if (verbatim) options.verbatim = true;
    }
  }
  const traceparent = meta?.traceparent;
  if (traceparent !== undefined && traceparent !== null) {
    if (typeof traceparent !== "string") throw invalid("_meta.traceparent must be a string.");
    const parsed = parseTraceparent(traceparent);
    if (!parsed) throw invalid("_meta.traceparent is not a valid W3C trace context (version 00, non-zero ids).");
    const tracestate = meta?.tracestate;
    if (tracestate !== undefined && tracestate !== null) {
      if (typeof tracestate !== "string" || tracestate.length > TRACESTATE_MAX || /\p{Cc}/u.test(tracestate))
        throw invalid("_meta.tracestate must be a short string without control characters.");
    }
    const context: TraceContext = {
      traceId: parsed.traceId as TraceId,
      spanId: parsed.spanId,
      sessionId: sessionId as SessionId,
      attributes: {
        "trace.caller": true,
        "trace.flags": parsed.flags,
        ...(typeof tracestate === "string" && tracestate ? { "trace.state": tracestate } : {}),
      },
    };
    options.traceContext = context;
  } else if (meta?.tracestate !== undefined && meta.tracestate !== null) {
    throw invalid("_meta.tracestate needs _meta.traceparent.");
  }
  return options;
}

/**
 * Verbatim prompts carry exactly the text the caller wrote: only `text` blocks (joined with no
 * separator) and explicit `image` blocks. Link and embedded-resource blocks are refused, because
 * turning them into text or context would be the very expansion a verbatim prompt rules out.
 */
export function verbatimPromptInput(blocks: readonly AcpContentBlock[]): UserPromptInput {
  let text = "";
  const attachments: NonNullable<UserPromptInput["attachments"]> = [];
  for (const block of blocks) {
    if (block.type === "text") {
      text += block.text;
    } else if (block.type === "image") {
      if (!/^[A-Za-z0-9+/=\s]+$/u.test(block.data)) throw invalid("Image data must be base64.");
      const extension = block.mimeType.split("/")[1]?.split("+")[0] ?? "img";
      attachments.push({
        type: "image",
        content: `data:${block.mimeType};base64,${block.data.replace(/\s+/gu, "")}`,
        filename: `image-${attachments.length + 1}.${extension}`,
        mimeType: block.mimeType,
      });
    } else {
      throw invalid("A verbatim prompt carries text and images only (no links, resources or audio).");
    }
  }
  if (text.length === 0 && attachments.length === 0) throw invalid("The prompt has no text or image content.");
  return attachments.length > 0 ? { text, attachments } : { text };
}
