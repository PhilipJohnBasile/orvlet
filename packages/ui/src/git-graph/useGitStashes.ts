import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  gitStashResultSchema,
  gitStashPreviewSchema,
  gitStashMutationResultSchema,
  type GitStashResult,
  type GitStashEntry,
  type GitStashPreview,
  type GitStashMutationRequest,
} from "@orvlet/shared";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

type Action<R = GitStashMutationRequest> = R extends GitStashMutationRequest
  ? Omit<R, "workspacePath" | "workspaceIdentity" | "repoRoot" | "gitDirectory" | "repositoryId" | "fingerprint">
  : never;
function admission(data: GitStashResult, workspacePath: string, workspaceIdentity?: string) {
  return {
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    repoRoot: data.repoRoot,
    gitDirectory: data.gitDirectory,
    repositoryId: data.repositoryId,
    fingerprint: data.fingerprint,
  };
}

/** Transient projection only; the owning Host serializes and validates every Git mutation. */
export function useGitStashes(workspacePath: string, workspaceIdentity?: string) {
  const { gitService } = useServices();
  const scope = useMemo(() => ({ gitService, workspacePath, workspaceIdentity }), [gitService, workspaceIdentity, workspacePath]);
  const owner = useRef(scope);
  owner.current = scope;
  const sequence = useRef(0);
  const previewSequence = useRef(0);
  const pending = useRef<object | null>(null);
  const empty = {
    scope,
    loading: true,
    busy: false,
    data: null as GitStashResult | null,
    selected: null as GitStashEntry | null,
    preview: null as GitStashPreview | null,
    previewLoading: false,
    error: "",
    message: "",
  };
  const [state, setState] = useState(empty);
  const shown = state.scope === scope ? state : empty;

  const refresh = useCallback(async () => {
    if (owner.current !== scope || pending.current === scope) return;
    const request = ++sequence.current;
    previewSequence.current += 1;
    setState({
      scope,
      loading: true,
      busy: false,
      data: null,
      selected: null,
      preview: null,
      previewLoading: false,
      error: "",
      message: "",
    });
    try {
      const data = gitStashResultSchema.parse(await gitService.getStashes({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }));
      if (owner.current === scope && request === sequence.current)
        setState((current) => ({ ...current, loading: false, data }));
    } catch (error) {
      if (owner.current === scope && request === sequence.current)
        setState((current) => ({ ...current, loading: false, error: getErrorMessage(error) }));
    }
  }, [gitService, scope, workspaceIdentity, workspacePath]);
  useEffect(() => {
    owner.current = scope;
    void refresh();
    return () => {
      sequence.current += 1;
      previewSequence.current += 1;
      if (owner.current === scope) owner.current = { ...scope };
    };
  }, [refresh, scope]);

  const select = useCallback(
    async (entry: GitStashEntry) => {
      if (
        owner.current !== scope ||
        pending.current === scope ||
        state.scope !== scope ||
        !state.data ||
        !state.data.entries.includes(entry)
      )
        return;
      const request = ++previewSequence.current;
      setState((current) => ({
        ...current,
        selected: entry,
        preview: null,
        previewLoading: true,
        error: "",
      }));
      try {
        const preview = gitStashPreviewSchema.parse(
          await gitService.getStashPreview({
            ...admission(state.data, workspacePath, workspaceIdentity),
            index: entry.index,
            commitId: entry.commitId,
          }),
        );
        if (preview.commitId !== entry.commitId)
          throw new Error(
            "The preview does not match the selected stash. Refresh and select it again.",
          );
        if (owner.current === scope && request === previewSequence.current)
          setState((current) => ({ ...current, preview, previewLoading: false }));
      } catch (error) {
        if (owner.current === scope && request === previewSequence.current)
          setState((current) => ({
            ...current,
            previewLoading: false,
            error: getErrorMessage(error),
          }));
      }
    },
    [gitService, scope, state, workspaceIdentity, workspacePath],
  );

  const mutate = useCallback(
    async (action: Action) => {
      if (
        owner.current !== scope ||
        pending.current === scope ||
        state.scope !== scope ||
        !state.data ||
        state.loading
      )
        return;
      pending.current = scope;
      const request = ++sequence.current;
      previewSequence.current += 1;
      setState((current) => ({
        ...current,
        busy: true,
        previewLoading: false,
        error: "",
        message: "",
      }));
      let message = "";
      let errorMessage = "";
      try {
        const result = gitStashMutationResultSchema.parse(
          await gitService.mutateStash({ ...admission(state.data, workspacePath, workspaceIdentity), ...action }),
        );
        if (result.status === "ok") message = result.message;
        else errorMessage = result.message;
      } catch (error) {
        errorMessage = getErrorMessage(error);
      }
      try {
        if (owner.current !== scope || request !== sequence.current) return;
        const data = gitStashResultSchema.parse(await gitService.getStashes({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }));
        if (owner.current === scope && request === sequence.current)
          setState({
            scope,
            busy: false,
            loading: false,
            data,
            selected: null,
            preview: null,
            previewLoading: false,
            message,
            error: errorMessage,
          });
      } catch (error) {
        if (owner.current === scope && request === sequence.current)
          setState({
            scope,
            busy: false,
            loading: false,
            data: null,
            selected: null,
            preview: null,
            previewLoading: false,
            message,
            error: `${errorMessage} Refresh failed: ${getErrorMessage(error)}`.trim(),
          });
      } finally {
        if (pending.current === scope) pending.current = null;
      }
    },
    [gitService, scope, state, workspaceIdentity, workspacePath],
  );

  return { ...shown, refresh, select, mutate };
}
