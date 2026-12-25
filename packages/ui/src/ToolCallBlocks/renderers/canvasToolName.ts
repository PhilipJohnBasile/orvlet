// The Canvas tool's name, kept in a JSX-free module so the renderer dispatch can test it without
// importing the card (specs/canvases.md).

export const CANVAS_TOOL_NAME = "Canvas";

export function isCanvasToolCall(toolCall: { toolName?: string; kind?: string }): boolean {
  return (toolCall.toolName ?? toolCall.kind) === CANVAS_TOOL_NAME;
}
