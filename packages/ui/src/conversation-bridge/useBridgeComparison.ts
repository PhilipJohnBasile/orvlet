// Row 3229: follows one comparison the conversation bridge started and, for a council, asks the chair once every answer has settled.
import { useEffect, useRef, useState } from "react";
import type { ModelComparisonView } from "@orvlet/shared/model-comparisons";
import type { IModelComparisonService } from "@orvlet/services";
import { logger } from "@/logger.js";

export function useBridgeComparison(
  service: IModelComparisonService | null | undefined,
  comparisonId: string | null,
  chairModel: string | null,
  workspacePath: string,
  workspaceIdentity?: string,
): { view: ModelComparisonView | null; settled: boolean } {
  const [view, setView] = useState<ModelComparisonView | null>(null);
  const asked = useRef(false);
  useEffect(() => {
    setView(null);
    asked.current = false;
    if (!service || !comparisonId) return;
    let disposed = false;
    const refresh = async () => {
      try {
        const next = await service.getComparison({ comparisonId });
        if (disposed || !next) return;
        setView(next);
        const turn = next.turns.at(-1);
        const answered = turn && turn.answers.length > 0 && turn.answers.every((answer) => answer.status !== "pending");
        if (chairModel && answered && turn.answers.some((answer) => answer.status === "done") && !turn.council && !asked.current) {
          asked.current = true;
          await service.runCouncil({ comparisonId, turnId: turn.id, chairModel, workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) });
        }
      } catch (error) {
        logger.warn("[conversation-bridge] reading the comparison failed", error);
      }
    };
    const subscription = service.onDidChangeComparison((change) => {
      if (change.comparisonId === comparisonId) void refresh();
    });
    void refresh();
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [chairModel, comparisonId, service, workspaceIdentity, workspacePath]);
  const turn = view?.turns.at(-1);
  const answered = Boolean(turn && turn.answers.length > 0 && turn.answers.every((answer) => answer.status !== "pending"));
  const settled = answered && (!chairModel || turn?.council?.status === "done" || turn?.council?.status === "error");
  return { view, settled };
}
