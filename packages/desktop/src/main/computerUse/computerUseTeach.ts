// Teach mode in the controller (specs/computer-use.md, "Teach mode"): resolve the region with the
// helper and draw it in Main. No input method is ever sent.
import type { ComputerUseCommand, ComputerUseExecuteResult } from "@orvlet/shared";
import type { ComputerUseHelperClient } from "./computerUseHelperClient.js";
import type { TeachRect } from "./teachOverlay.js";

export interface TeachOverlayPort {
  show(highlight: { rect: TeachRect; text: string; seconds: number }): void;
  hide(): void;
}

export async function runTeachHighlight(
  client: ComputerUseHelperClient,
  command: Extract<ComputerUseCommand, { method: "highlight" }>,
  target: string,
  overlay: TeachOverlayPort | undefined,
): Promise<ComputerUseExecuteResult> {
  if (!overlay) return { ok: false, error: { code: "not_supported", message: "Teach mode is not available in this build." } };
  if (command.clear) {
    overlay.hide();
    return { ok: true, result: { cleared: true } };
  }
  const { method: _method, text, seconds, clear: _clear, ...region } = command;
  const resolved = (await client.request("resolveRegion", { ...region, app: target }, { timeoutMs: 10_000 })) as {
    rect?: TeachRect;
    windowMoved?: boolean;
    element?: { role?: unknown; label?: unknown };
  };
  if (!resolved.rect) return { ok: false, error: { code: "internal", message: "The helper returned no region." } };
  overlay.show({ rect: resolved.rect, text, seconds: seconds ?? 60 });
  // Window coordinates followed a window that moved since the last state; for an element index,
  // what was outlined (specs/computer-use.md, "Teach mode").
  const element =
    typeof resolved.element?.role === "string"
      ? { role: resolved.element.role, ...(typeof resolved.element.label === "string" ? { label: resolved.element.label } : {}) }
      : undefined;
  return {
    ok: true,
    result: { rect: resolved.rect, ...(resolved.windowMoved === true ? { windowMoved: true } : {}), ...(element ? { element } : {}) },
  };
}
