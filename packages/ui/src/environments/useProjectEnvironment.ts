// UI projection of the Local Host's project environment state (specs/project-environments.md).
// The Host owns every run; this hook only mirrors snapshots and sends commands.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getEnvironmentWorkspaceKey,
  type DevServerCandidate,
  type EnvironmentRunSnapshot,
  type EnvironmentWorkspaceRef,
  type ProjectEnvironmentState,
} from "@orvlet/shared";
import type { IEnvironmentService } from "@orvlet/services";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { errorText, isLocalEnvironmentWorkspace } from "@/environments/environmentUiModel.js";

export { isLocalEnvironmentWorkspace } from "@/environments/environmentUiModel.js";

export interface ProjectEnvironmentController {
  available: boolean;
  service: IEnvironmentService | null;
  ref: EnvironmentWorkspaceRef | null;
  workspaceKey: string | null;
  state: ProjectEnvironmentState | null;
  runs: EnvironmentRunSnapshot[];
  candidates: DevServerCandidate[] | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  refreshCandidates: () => Promise<void>;
  /**
   * Runs a command; a failure is reported as a toast and kept in `failure` so the panel can show
   * it next to the control that caused it. Resolves with the result or null.
   */
  perform: <T>(label: string, operation: (service: IEnvironmentService) => Promise<T>) => Promise<T | null>;
  /** The last failed command of this workspace, cleared by the next successful one. */
  failure: { label: string; message: string } | null;
  clearFailure: () => void;
}

export function useProjectEnvironment({
  workspacePath,
  workspaceIdentity,
  loadCandidates = false,
}: {
  workspacePath: string | null | undefined;
  workspaceIdentity?: string | null;
  loadCandidates?: boolean;
}): ProjectEnvironmentController {
  const services = useOptionalBaseWorkspaceServices();
  const service = services?.environmentService ?? null;
  const isLocal = isLocalEnvironmentWorkspace(workspacePath, workspaceIdentity);
  const ref = useMemo<EnvironmentWorkspaceRef | null>(
    () =>
      isLocal && workspacePath
        ? {
            workspacePath,
            ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
          }
        : null,
    [isLocal, workspaceIdentity, workspacePath],
  );
  const workspaceKey = ref ? getEnvironmentWorkspaceKey(ref) : null;
  const available = Boolean(service && ref);
  const [state, setState] = useState<ProjectEnvironmentState | null>(null);
  const [runs, setRuns] = useState<EnvironmentRunSnapshot[]>([]);
  const [candidates, setCandidates] = useState<DevServerCandidate[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ label: string; message: string } | null>(null);
  // Stale-result guard: a response is applied only while the same workspace is still shown.
  const currentKeyRef = useRef(workspaceKey);
  currentKeyRef.current = workspaceKey;

  const refresh = useCallback(async () => {
    if (!service || !ref) return;
    const requestKey = getEnvironmentWorkspaceKey(ref);
    setLoading(true);
    try {
      const [nextState, nextRuns] = await Promise.all([
        service.getProjectEnvironment(ref),
        service.listRuns(ref),
      ]);
      if (currentKeyRef.current !== requestKey) return;
      setState(nextState);
      setRuns(nextRuns);
      setError(null);
    } catch (cause) {
      if (currentKeyRef.current !== requestKey) return;
      setError(errorText(cause));
    } finally {
      if (currentKeyRef.current === requestKey) setLoading(false);
    }
  }, [ref, service]);

  const refreshCandidates = useCallback(async () => {
    if (!service || !ref) return;
    const requestKey = getEnvironmentWorkspaceKey(ref);
    try {
      const next = await service.detectDevServers(ref);
      if (currentKeyRef.current === requestKey) setCandidates(next);
    } catch (cause) {
      if (currentKeyRef.current === requestKey) setError(errorText(cause));
    }
  }, [ref, service]);

  useEffect(() => {
    setState(null);
    setRuns([]);
    setCandidates(null);
    setError(null);
    setFailure(null);
    if (!service || !ref) return;
    void refresh();
    if (loadCandidates) void refreshCandidates();
    const onFocus = () => {
      void refresh();
      if (loadCandidates) void refreshCandidates();
    };
    window.addEventListener("focus", onFocus);
    const subscription = service.onDidChangeRun((run) => {
      if (run.workspaceKey !== getEnvironmentWorkspaceKey(ref)) return;
      setRuns((current) => {
        const index = current.findIndex((entry) => entry.runId === run.runId);
        if (index < 0) return [run, ...current];
        const next = current.slice();
        next[index] = run;
        return next;
      });
    });
    return () => {
      window.removeEventListener("focus", onFocus);
      subscription.dispose();
    };
  }, [loadCandidates, ref, refresh, refreshCandidates, service]);

  const perform = useCallback(
    async <T,>(label: string, operation: (target: IEnvironmentService) => Promise<T>) => {
      if (!service) return null;
      const requestKey = currentKeyRef.current;
      try {
        const result = await operation(service);
        if (currentKeyRef.current === requestKey) setFailure(null);
        return result;
      } catch (cause) {
        const message = errorText(cause);
        logger.warn(`[environments] ${label} failed`, { error: message });
        toast(`${label}: ${message}`, { variant: "warning", dedupeKey: `environments:${label}` });
        if (currentKeyRef.current === requestKey) {
          setFailure({ label, message });
          // A refusal usually means the trust state changed elsewhere; show the current one so
          // the panel offers the matching action (for example Trust folder).
          void refresh();
        }
        return null;
      }
    },
    [refresh, service],
  );
  const clearFailure = useCallback(() => setFailure(null), []);

  return {
    available,
    service,
    ref,
    workspaceKey,
    state,
    runs,
    candidates,
    loading,
    error,
    refresh,
    refreshCandidates,
    perform,
    failure,
    clearFailure,
  };
}

/** Live output of one run: catches up from the Host buffer, then follows the stream by seq. */
export function useEnvironmentRunOutput(
  service: IEnvironmentService | null,
  runId: string | null,
): { text: string; truncated: boolean } {
  const [output, setOutput] = useState<{ text: string; truncated: boolean }>({
    text: "",
    truncated: false,
  });
  useEffect(() => {
    setOutput({ text: "", truncated: false });
    if (!service || !runId) return;
    let disposed = false;
    let lastSeq = -1;
    const pending: Array<{ seq: number; text: string }> = [];
    let caughtUp = false;
    const append = (chunk: { seq: number; text: string }) => {
      if (chunk.seq <= lastSeq) return;
      lastSeq = chunk.seq;
      setOutput((current) => ({ ...current, text: trimOutput(current.text + chunk.text) }));
    };
    const subscription = service.onDynamicRunOutput(runId)((chunk) => {
      if (disposed) return;
      if (caughtUp) append(chunk);
      else pending.push(chunk);
    });
    void service
      .getRunOutput({ runId })
      .then((snapshot) => {
        if (disposed) return;
        const text = snapshot.chunks.map((chunk) => chunk.text).join("");
        lastSeq = snapshot.chunks.at(-1)?.seq ?? -1;
        setOutput({ text: trimOutput(text), truncated: snapshot.truncated });
        caughtUp = true;
        for (const chunk of pending.splice(0)) append(chunk);
      })
      .catch((cause: unknown) => {
        // Live chunks still arrive; only the earlier buffer is missing, and the view says so.
        logger.warn("[environments] Reading earlier run output failed", { error: errorText(cause) });
        if (disposed) return;
        caughtUp = true;
        setOutput((current) => ({ ...current, truncated: true }));
        for (const chunk of pending.splice(0)) append(chunk);
      });
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [runId, service]);
  return output;
}

const MAX_RENDERED_OUTPUT_CHARS = 200_000;

function trimOutput(text: string): string {
  return text.length > MAX_RENDERED_OUTPUT_CHARS ? text.slice(-MAX_RENDERED_OUTPUT_CHARS) : text;
}
