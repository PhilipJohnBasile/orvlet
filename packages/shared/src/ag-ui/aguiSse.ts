/**
 * Incremental Server-Sent Events framing for the AG-UI 1.0 HTTP binding
 * (specs/ag-ui-agents.md, "Transport"). Clean-room: written from the binding's rules — LF framing
 * (CRLF tolerated), one protocol event per `data` payload, multi-line `data` fields joined with a
 * newline, every other field (`event:`, `id:`, `retry:`) and comment lines ignored.
 * Pure: no I/O; the caller feeds decoded text chunks.
 */

/** Largest single `data` payload we accept (specs/ag-ui-agents.md: oversized frames are reported). */
export const AGUI_MAX_FRAME_CHARS = 8 * 1024 * 1024;

export type AguiSseFrame =
  | { readonly kind: "payload"; readonly data: string }
  | { readonly kind: "oversized" };

/** Frame boundary: a blank line, with either LF or CRLF line endings. */
const FRAME_END = /\r?\n\r?\n/u;
const LINE_END = /\r?\n/u;

/**
 * Returns the joined `data` payload of one frame, `null` for a frame without `data` lines
 * (comments and `event:`/`id:`/`retry:` frames are ignored by the binding), and
 * `{ oversized: true }` for a payload past the cap that the caller must report.
 */
function readFrame(frame: string): string | null | { oversized: true } {
  const data: string[] = [];
  for (const line of frame.split(LINE_END)) {
    if (!line.startsWith("data:")) continue;
    // SSE strips exactly one space after the colon; the rest is the field value.
    const rest = line.slice(5);
    data.push(rest.startsWith(" ") ? rest.slice(1) : rest);
  }
  if (data.length === 0) return null;
  const payload = data.join("\n");
  if (payload.length > AGUI_MAX_FRAME_CHARS) return { oversized: true };
  return payload;
}

export interface AguiSseParser {
  /** Consumes a decoded text chunk and returns the frames it completed. */
  push(chunk: string): AguiSseFrame[];
  /** Flushes a trailing frame the producer closed the stream without terminating. */
  end(): AguiSseFrame[];
}

export function createAguiSseParser(): AguiSseParser {
  let buffer = "";
  /** True while dropping the rest of an oversized frame (bounded memory; resyncs at its boundary). */
  let discarding = false;

  function drain(final: boolean): AguiSseFrame[] {
    const frames: AguiSseFrame[] = [];
    for (;;) {
      const match = FRAME_END.exec(buffer);
      if (!match) break;
      const frame = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      if (discarding) {
        discarding = false;
        continue;
      }
      const payload = readFrame(frame);
      if (payload === null) continue; // comment or ignored field: not a protocol event
      if (typeof payload === "object") {
        frames.push({ kind: "oversized" }); // whole frame consumed; nothing left to skip
        continue;
      }
      frames.push({ kind: "payload", data: payload });
    }
    if (final && !discarding && buffer.trim().length > 0) {
      // The producer closed without a final blank line: read the trailing frame anyway.
      const payload = readFrame(buffer);
      if (typeof payload === "string") frames.push({ kind: "payload", data: payload });
      else if (payload !== null) frames.push({ kind: "oversized" });
      buffer = "";
    }
    if (buffer.length > AGUI_MAX_FRAME_CHARS) {
      buffer = ""; // no boundary in sight past the cap: drop and resync at the next frame start
      discarding = true;
      frames.push({ kind: "oversized" });
    }
    return frames;
  }

  return {
    push(chunk: string): AguiSseFrame[] {
      buffer += chunk;
      return drain(false);
    },
    end(): AguiSseFrame[] {
      return drain(true);
    },
  };
}
