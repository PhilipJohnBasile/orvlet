// Pure helpers of the Computer Use live preview panel (specs/computer-use.md, "Live preview").
import type { ComputerUsePreviewState } from "@orvlet/shared";

/** The notice the panel shows for a state, or null when it shows the picture. Pure. */
export function computerUsePreviewMessage(state: ComputerUsePreviewState): string | null {
  if (state.status === "permission-missing") {
    return "The live preview needs the Screen Recording permission. Grant it in Settings → Computer Use.";
  }
  if (state.status === "unavailable") {
    return "The live preview is unavailable. The old picture was cleared in case it was out of date.";
  }
  return null;
}
