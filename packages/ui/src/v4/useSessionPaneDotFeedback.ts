// Dot-feedback handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The handler only forwards one feedback entry to the dot
// service; no pane state is written.
import { useCallback } from "react";
import type { IDotService } from "@orvlet/services";

export interface SessionPaneDotFeedbackInput {
  dotService: IDotService | null;
}

export function useSessionPaneDotFeedback({ dotService }: SessionPaneDotFeedbackInput) {
  const saveDotFeedback = useCallback(
    async (text: string): Promise<void> => {
      if (!dotService) throw new Error("Your bot is not available in this workspace.");
      await dotService.addFeedback({ text });
    },
    [dotService],
  );
  return { saveDotFeedback };
}
