// The live reasoning summary heading (specs/tui-v537-cli-refresh.md, "Reasoning heading in the status
// row"): while the model reasons, the status row shows the latest heading of the streamed reasoning
// summary instead of only a spinner. Pure; the TUI owns one buffer per running turn.

const HEADING_MAX_CELLS = 72;
const BUFFER_MAX_CHARS = 8_000;

export interface ReasoningHeadingBuffer {
  value: string;
}

function clean(heading: string): string | undefined {
  const text = heading
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!text) return undefined;
  const cells = Array.from(text);
  return cells.length > HEADING_MAX_CELLS ? `${cells.slice(0, HEADING_MAX_CELLS - 1).join("")}…` : text;
}

/**
 * The latest heading in a reasoning summary: a line that is only `**Heading**`, or a Markdown `#`
 * heading. Undefined while no heading has completed.
 */
export function latestReasoningHeading(text: string): string | undefined {
  let latest: string | undefined;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    const bold = /^\*\*([^*]+)\*\*:?$/u.exec(trimmed);
    const hash = /^#{1,6}\s+(.+)$/u.exec(trimmed);
    const heading = clean(bold?.[1] ?? hash?.[1] ?? "");
    if (heading) latest = heading;
  }
  return latest;
}

/** Adds a streamed delta and returns the heading to show (undefined until one has completed). */
export function appendReasoningDelta(buffer: ReasoningHeadingBuffer, delta: string): string | undefined {
  const joined = buffer.value + delta;
  buffer.value = joined.length > BUFFER_MAX_CHARS ? joined.slice(-BUFFER_MAX_CHARS) : joined;
  // A heading counts once its line is complete: the last line may still be growing.
  const completeLines = buffer.value.includes("\n") ? buffer.value.slice(0, buffer.value.lastIndexOf("\n")) : "";
  const trailing = buffer.value.slice(completeLines.length).trim();
  const closedTrailing = /^\*\*[^*]+\*\*:?$/u.test(trailing) ? trailing : "";
  return latestReasoningHeading(closedTrailing ? `${completeLines}\n${closedTrailing}` : completeLines);
}
