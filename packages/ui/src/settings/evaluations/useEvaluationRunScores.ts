import { useEffect, useState } from "react";
import type { IEvaluationService } from "@orvlet/services";
import type { EvaluationScore } from "@orvlet/shared/evaluation-insights";
import type { JudgeAgreementLine } from "@orvlet/shared/judge-agreement";

/** Judge scores of the selected run, re-read when the run changes (specs/post-run-model-scorers.md). */
export function useEvaluationRunScores(
  service: Pick<IEvaluationService, "getRunScores" | "onDidChangeRun"> | null,
  workspacePath: string,
  runId: string | null,
): { scores: EvaluationScore[]; scoring: boolean; agreement: JudgeAgreementLine[] } {
  const [state, setState] = useState<{ runId: string | null; scores: EvaluationScore[]; scoring: boolean; agreement: JudgeAgreementLine[] }>({
    runId: null,
    scores: [],
    scoring: false,
    agreement: [],
  });
  useEffect(() => {
    if (!service || !runId || typeof service.getRunScores !== "function") return;
    let disposed = false;
    const read = () =>
      void service
        .getRunScores({ workspacePath, runId })
        .then((result) => {
          if (!disposed) setState({ runId, ...result, agreement: result.agreement ?? [] });
        })
        .catch(() => undefined);
    read();
    const subscription = service.onDidChangeRun((change) => {
      if (change.runId === runId) read();
    });
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [runId, service, workspacePath]);
  return state.runId === runId ? state : { scores: [], scoring: false, agreement: [] };
}
