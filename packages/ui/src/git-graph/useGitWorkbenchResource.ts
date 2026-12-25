import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IGitService } from "@orvlet/services";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

interface ResourceState<T> {
  scope: object;
  loading: boolean;
  busy: boolean;
  data: T | null;
  error: string;
  notice: string;
}

function emptyState<T>(scope: object, hasLoader: boolean): ResourceState<T> {
  return { scope, loading: hasLoader, busy: false, data: null, error: "", notice: "" };
}

/**
 * A Host-owned Git resource for one Git Graph view. The service instance and workspace path form the
 * scope, so equal paths on different Hosts stay distinct; a late reply from an old scope or an older
 * request is dropped. Mutations are gated (one at a time) and followed by a reload. The Host owns all
 * state; this keeps only the last reply.
 */
export function useGitWorkbenchResource<T>(
  workspacePath: string,
  load:
    | ((gitService: IGitService, workspacePath: string, workspaceIdentity?: string) => Promise<T>)
    | null,
  workspaceIdentity?: string,
) {
  const { gitService } = useServices();
  const scope = useMemo(
    () => ({ gitService, workspacePath, workspaceIdentity }),
    [gitService, workspaceIdentity, workspacePath],
  );
  const owner = useRef<object>(scope);
  owner.current = scope;
  const loadRef = useRef(load);
  loadRef.current = load;
  const sequence = useRef(0);
  const pending = useRef<object | null>(null);
  const hasLoader = Boolean(load);
  const empty: ResourceState<T> = emptyState(scope, hasLoader);
  const [state, setState] = useState<ResourceState<T>>(empty);
  const shown = state.scope === scope ? state : empty;

  const refresh = useCallback(async () => {
    const read = loadRef.current;
    if (!read || owner.current !== scope) return;
    const request = ++sequence.current;
    setState((current) => ({
      ...(current.scope === scope ? current : emptyState<T>(scope, hasLoader)),
      scope,
      loading: true,
      error: "",
    }));
    try {
      const data = await read(gitService, workspacePath, workspaceIdentity);
      if (owner.current === scope && request === sequence.current)
        setState((current) => ({ ...current, scope, loading: false, data }));
    } catch (error) {
      if (owner.current === scope && request === sequence.current)
        setState((current) => ({
          ...current,
          scope,
          loading: false,
          data: null,
          error: getErrorMessage(error),
        }));
    }
  }, [gitService, hasLoader, scope, workspaceIdentity, workspacePath]);

  useEffect(() => {
    owner.current = scope;
    void refresh();
    return () => {
      sequence.current += 1;
      if (owner.current === scope) owner.current = { ...scope };
    };
  }, [refresh, scope]);

  /** Runs one confirmed mutation; returns its result, or null when refused, superseded or failed. */
  const run = useCallback(
    async <R>(
      action: (
        gitService: IGitService,
        workspacePath: string,
        workspaceIdentity?: string,
      ) => Promise<R>,
      describe?: (result: R) => string,
      options: { reload?: boolean } = {},
    ): Promise<R | null> => {
      if (owner.current !== scope || pending.current === scope) return null;
      pending.current = scope;
      setState((current) => ({
        ...(current.scope === scope ? current : emptyState<T>(scope, hasLoader)),
        scope,
        busy: true,
        error: "",
        notice: "",
      }));
      try {
        const result = await action(gitService, workspacePath, workspaceIdentity);
        if (owner.current === scope)
          setState((current) => ({
            ...current,
            notice: describe ? describe(result) : "",
          }));
        // Keep the gate (and the controls that depend on `busy`) closed through the reload: a second
        // mutation issued while the reload was in flight used to be dropped without a message.
        if (options.reload !== false) await refresh();
        if (owner.current === scope) setState((current) => ({ ...current, busy: false }));
        return owner.current === scope ? result : null;
      } catch (error) {
        if (owner.current === scope)
          setState((current) => ({ ...current, busy: false, error: getErrorMessage(error) }));
        return null;
      } finally {
        if (pending.current === scope) pending.current = null;
      }
    },
    [gitService, hasLoader, refresh, scope, workspaceIdentity, workspacePath],
  );

  const clearMessages = useCallback(() => {
    setState((current) =>
      current.scope === scope ? { ...current, error: "", notice: "" } : current,
    );
  }, [scope]);

  return { ...shown, refresh, run, clearMessages, gitService };
}
