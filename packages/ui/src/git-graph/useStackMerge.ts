// State of the stack merge dialog (row 3049): the chosen layers, the merge method, and the per-layer
// result. The Host owns the merge; this keeps only what the dialog shows.
import { useState } from "react";
import type { GitHubPullRequestReviewInboxItem, GitHubPullRequestStackMergeResult } from "@orvlet/shared";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import type { StackMergeLayerView, StackMergeMethod } from "./GitPullRequestStackMergeDialog.js";

type Chosen = { merge: Array<StackMergeLayerView & { headSha: string }>; rebase: StackMergeLayerView[] };

const view = (pr: GitHubPullRequestReviewInboxItem): StackMergeLayerView => ({
  number: pr.number,
  title: pr.title,
  headRefName: pr.headRefName,
  baseRefName: pr.baseRefName,
});

export function useStackMerge(workspacePath: string, workspaceIdentity?: string) {
  const { gitService } = useServices();
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [method, setMethod] = useState<StackMergeMethod>("squash");
  const [methods, setMethods] = useState<StackMergeMethod[]>(["squash", "merge", "rebase"]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<GitHubPullRequestStackMergeResult | null>(null);
  const target = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };

  const open = async (stack: readonly GitHubPullRequestReviewInboxItem[], index: number) => {
    const openLayers = stack.filter((pr) => pr.state === "open");
    const below = openLayers.filter((pr) => stack.indexOf(pr) <= index);
    const above = openLayers.filter((pr) => stack.indexOf(pr) > index);
    setError(below.some((pr) => !pr.headSha) ? "A layer has no head commit to confirm; refresh the list." : "");
    setResult(null);
    setChosen({ merge: below.map((pr) => ({ ...view(pr), headSha: pr.headSha ?? "" })), rebase: above.map(view) });
    const options = await gitService.getMergeOptions(target);
    if (options.ok && options.value.methods.length > 0) {
      setMethods(options.value.methods);
      setMethod(options.value.methods[0]!);
    }
  };

  const confirm = async (refresh: () => Promise<void>) => {
    if (!chosen) return;
    setBusy(true);
    setError("");
    try {
      const merged = await gitService.mergePullRequestStack({
        ...target,
        method,
        merge: chosen.merge.map((layer) => ({ number: layer.number, headSha: layer.headSha, baseRefName: layer.baseRefName })),
        rebase: chosen.rebase.map((layer) => ({ number: layer.number, baseRefName: layer.baseRefName, headRefName: layer.headRefName })),
      });
      if (merged.ok) {
        setResult(merged.value);
        void refresh();
      } else setError(merged.error.message);
    } catch (caught) {
      setError(getErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return {
    open,
    confirm,
    dialogProps: {
      open: chosen !== null,
      merge: chosen?.merge ?? [],
      rebase: chosen?.rebase ?? [],
      method,
      methods,
      busy,
      error,
      result,
      onMethodChange: setMethod,
      onClose: () => {
        setChosen(null);
        setResult(null);
      },
    },
  };
}
