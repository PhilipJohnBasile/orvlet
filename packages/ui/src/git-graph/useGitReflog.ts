import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  gitReflogResultSchema,
  gitReflogRecoveryResultSchema,
  type GitReflogResult,
} from "@orvlet/shared";
import { useServices } from "../hooks/useServices.js";
import { getErrorMessage } from "../lib/errorMessage.js";

/** The service instance is part of the scope: matching filesystem paths on different Hosts differ. */
export function useGitReflog(workspacePath: string, workspaceIdentity?: string) {
  const { gitService } = useServices();
  const scope = useMemo(() => ({ gitService, workspacePath, workspaceIdentity }), [gitService, workspaceIdentity, workspacePath]);
  const owner = useRef(scope);
  owner.current = scope;
  const sequence = useRef(0);
  const pending = useRef<object | null>(null);
  const [state, setState] = useState({
    scope,
    loading: true,
    recovering: false,
    data: null as GitReflogResult | null,
    error: "",
    success: "",
  });
  const shown =
    state.scope === scope
      ? state
      : { scope, loading: true, recovering: false, data: null, error: "", success: "" };

  const refresh = useCallback(async () => {
    if (owner.current !== scope || pending.current === scope) return;
    const request = ++sequence.current;
    setState({ scope, loading: true, recovering: false, data: null, error: "", success: "" });
    try {
      const data = gitReflogResultSchema.parse(await gitService.getReflog({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }));
      if (owner.current === scope && request === sequence.current)
        setState({ scope, loading: false, recovering: false, data, error: "", success: "" });
    } catch (error) {
      if (owner.current === scope && request === sequence.current)
        setState({
          scope,
          loading: false,
          recovering: false,
          data: null,
          error: getErrorMessage(error),
          success: "",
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

  const recover = useCallback(
    async (commitId: string, branchName: string) => {
      if (
        owner.current !== scope ||
        pending.current === scope ||
        state.scope !== scope ||
        !state.data ||
        !state.data.entries.some((entry) => entry.commitId === commitId)
      )
        return;
      pending.current = scope;
      const request = ++sequence.current;
      setState((current) => ({ ...current, recovering: true, error: "", success: "" }));
      try {
        const result = gitReflogRecoveryResultSchema.parse(
          await gitService.recoverReflogCommit({
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            repoRoot: state.data.repoRoot,
            gitDirectory: state.data.gitDirectory,
            repositoryId: state.data.repositoryId,
            commitId,
            branchName,
          }),
        );
        if (owner.current === scope && request === sequence.current)
          setState((current) => ({
            ...current,
            recovering: false,
            success: `Created ${result.branchName} at ${result.commitId.slice(0, 12)}. Your checkout is unchanged.`,
          }));
      } catch (error) {
        if (owner.current === scope && request === sequence.current)
          setState((current) => ({ ...current, recovering: false, error: getErrorMessage(error) }));
      } finally {
        if (pending.current === scope) pending.current = null;
      }
    },
    [gitService, scope, state, workspaceIdentity, workspacePath],
  );

  return { ...shown, refresh, recover };
}
