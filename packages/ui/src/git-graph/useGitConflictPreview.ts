import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  gitConflictPreviewTargetsSchema,
  gitConflictPreviewResultSchema,
  type GitConflictPreviewTargets,
  type GitConflictPreviewResult,
} from "@orvlet/shared";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

export function useGitConflictPreview(workspacePath: string, workspaceIdentity?: string) {
  const { gitService } = useServices();
  const scope = useMemo(() => ({ gitService, workspacePath, workspaceIdentity }), [gitService, workspaceIdentity, workspacePath]);
  const owner = useRef(scope);
  owner.current = scope;
  const sequence = useRef(0);
  const pending = useRef<object | null>(null);
  const empty = {
    scope,
    loading: true,
    computing: false,
    data: null as GitConflictPreviewTargets | null,
    selectedRef: "",
    result: null as GitConflictPreviewResult | null,
    error: "",
  };
  const [state, setState] = useState(empty);
  const shown = state.scope === scope ? state : empty;
  const refresh = useCallback(async () => {
    if (owner.current !== scope || pending.current === scope) return;
    const request = ++sequence.current;
    setState({
      scope,
      loading: true,
      computing: false,
      data: null,
      selectedRef: "",
      result: null,
      error: "",
    });
    try {
      const data = gitConflictPreviewTargetsSchema.parse(
        await gitService.getConflictPreviewTargets({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }),
      );
      if (owner.current === scope && sequence.current === request)
        setState({
          scope,
          loading: false,
          computing: false,
          data,
          selectedRef: "",
          result: null,
          error: "",
        });
    } catch (error) {
      if (owner.current === scope && sequence.current === request)
        setState({
          scope,
          loading: false,
          computing: false,
          data: null,
          selectedRef: "",
          result: null,
          error: getErrorMessage(error),
        });
    }
  }, [gitService, scope, workspaceIdentity, workspacePath]);
  useEffect(() => {
    owner.current = scope;
    void refresh();
    return () => {
      sequence.current += 1;
      if (owner.current === scope) owner.current = { ...scope };
    };
  }, [refresh, scope]);
  const select = useCallback(
    (selectedRef: string) => {
      if (
        owner.current !== scope ||
        state.scope !== scope ||
        !state.data?.targets.some((target) => target.ref === selectedRef)
      )
        return;
      sequence.current += 1;
      setState((current) => ({ ...current, selectedRef, result: null, error: "" }));
    },
    [scope, state],
  );
  const compute = useCallback(async () => {
    if (
      owner.current !== scope ||
      pending.current === scope ||
      state.scope !== scope ||
      !state.data
    )
      return;
    const target = state.data.targets.find((entry) => entry.ref === state.selectedRef);
    if (!target) return;
    const { targets: _targets, truncated: _truncated, ...identity } = state.data;
    pending.current = scope;
    const request = ++sequence.current;
    setState((current) => ({ ...current, computing: true, result: null, error: "" }));
    try {
      const result = gitConflictPreviewResultSchema.parse(
        await gitService.previewBranchConflicts({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...identity,
          targetRef: target.ref,
          targetCommitId: target.commitId,
        }),
      );
      if (
        result.headCommitId !== identity.headCommitId ||
        result.targetCommitId !== target.commitId ||
        result.targetRef !== target.ref
      )
        throw new Error(
          "The returned preview does not match the selected commits. Refresh targets.",
        );
      if (owner.current === scope && sequence.current === request)
        setState((current) => ({ ...current, result, computing: false }));
    } catch (error) {
      if (owner.current === scope && sequence.current === request)
        setState((current) => ({ ...current, computing: false, error: getErrorMessage(error) }));
    } finally {
      if (pending.current === scope) pending.current = null;
      if (owner.current === scope)
        setState((current) =>
          current.scope === scope ? { ...current, computing: false } : current,
        );
    }
  }, [gitService, scope, state, workspaceIdentity, workspacePath]);
  return { ...shown, refresh, select, compute };
}
