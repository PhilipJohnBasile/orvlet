// Deferred tool activation (specs/anthropic-5x-compatibility.md "Deferred tools"): the runtime
// stores a `role: "system"` history message whose whole text is this marker when deferred tools are
// loaded; the model adapter sends it as `tool_addition` blocks. It never reaches a model as text.

const OPEN = "<orvlet-tool-addition>";
const CLOSE = "</orvlet-tool-addition>";

/** The marker text naming the tools loaded at this point of the conversation. */
export function formatToolAdditionMarker(toolNames: readonly string[]): string {
  return `${OPEN}${JSON.stringify([...toolNames])}${CLOSE}`;
}

/** The tool names of a marker text, or undefined when the text is not exactly one marker. */
export function parseToolAdditionMarker(text: string): string[] | undefined {
  if (!text.startsWith(OPEN) || !text.endsWith(CLOSE)) return undefined;
  try {
    const names: unknown = JSON.parse(text.slice(OPEN.length, text.length - CLOSE.length));
    if (!Array.isArray(names) || !names.every((name) => typeof name === "string" && name.length > 0)) return undefined;
    return names as string[];
  } catch {
    return undefined;
  }
}
