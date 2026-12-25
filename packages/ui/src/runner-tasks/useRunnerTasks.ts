// State of the Runner tasks dialog (specs/cloud-runner-sessions.md, "Desktop: Runner tasks"). The
// window's Local Host owns the records; this hook keeps only the last projection it returned for this
// project, drops answers for an earlier project or request, and retries nothing on its own.
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  RunnerEnvironmentSummary,
  RunnerTaskApplyResult,
  RunnerTaskDetailView,
  RunnerTaskDiffView,
  RunnerTaskFetchResult,
  RunnerTaskList,
  RunnerTaskStartRequest,
  RunnerTaskStartResult,
  RunnerTaskSummary,
} from "@orvlet/shared";
import type { IEnvironmentService } from "@orvlet/services";
import { errorText } from "@/project-authoring/projectAuthoringRequests.js";

/** The Local Host methods the dialog calls. */
export type RunnerTasksService = Pick<
  IEnvironmentService,
  | "listRunnerTasks"
  | "startRunnerTask"
  | "getRunnerTask"
  | "fetchRunnerTask"
  | "diffRunnerTask"
  | "applyRunnerTask"
  | "listRunnerEnvironments"
>;

export type RunnerTaskPanel =
  | { kind: "details"; id: string; view: RunnerTaskDetailView }
  | { kind: "fetched"; id: string; result: RunnerTaskFetchResult; diff: RunnerTaskDiffView | null }
  | { kind: "changes"; id: string; diff: RunnerTaskDiffView }
  | { kind: "applied"; id: string; result: RunnerTaskApplyResult };

export interface RunnerTasksState {
  list: RunnerTaskList | null;
  loading: boolean;
  /** The last failure of a list or an action, shown in place. */
  error: string | null;
  /** The action running now (`list`, `start`, or `<action>:<id>`). */
  busy: string | null;
  panel: RunnerTaskPanel | null;
  environments: RunnerEnvironmentSummary[] | null;
  refresh: () => Promise<void>;
  loadEnvironments: () => Promise<void>;
  start: (request: Omit<RunnerTaskStartRequest, "workspacePath">) => Promise<RunnerTaskStartResult | null>;
  details: (id: string) => Promise<void>;
  fetchResult: (id: string) => Promise<void>;
  /** Loads and shows the runner's changes; null when they could not be read. */
  showChanges: (id: string) => Promise<RunnerTaskDiffView | null>;
  apply: (id: string) => Promise<RunnerTaskApplyResult | null>;
}

export function useRunnerTasks(service: RunnerTasksService | null, workspacePath: string): RunnerTasksState {
  const [list, setList] = useState<RunnerTaskList | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [panel, setPanel] = useState<RunnerTaskPanel | null>(null);
  const [environments, setEnvironments] = useState<RunnerEnvironmentSummary[] | null>(null);
  const listRequest = useRef(0);
  const project = useRef(workspacePath);
  project.current = workspacePath;

  const refresh = useCallback(async () => {
    if (!service) return;
    const request = ++listRequest.current;
    const forProject = workspacePath;
    setLoading(true);
    try {
      const next = await service.listRunnerTasks({ workspacePath: forProject });
      if (request === listRequest.current && project.current === forProject) {
        setList(next);
        setError(null);
      }
    } catch (failure) {
      if (request === listRequest.current && project.current === forProject) setError(errorText(failure));
    } finally {
      if (request === listRequest.current) setLoading(false);
    }
  }, [service, workspacePath]);

  useEffect(() => {
    setList(null);
    setPanel(null);
    void refresh();
  }, [refresh]);

  /** Runs one action at a time; a failure is kept for the dialog and returns null. */
  const run = useCallback(
    async <T,>(label: string, action: (target: RunnerTasksService) => Promise<T>): Promise<T | null> => {
      if (!service) return null;
      const forProject = workspacePath;
      setBusy(label);
      setError(null);
      try {
        const result = await action(service);
        return project.current === forProject ? result : null;
      } catch (failure) {
        if (project.current === forProject) setError(errorText(failure));
        return null;
      } finally {
        setBusy(null);
      }
    },
    [service, workspacePath],
  );

  /** A task the Host returned after fetch or apply; the runner's last answer stays as it was. */
  const replaceTask = useCallback((task: RunnerTaskSummary) => {
    setList((previous) =>
      previous
        ? { ...previous, tasks: previous.tasks.map((existing) => (existing.id === task.id ? { ...task, live: existing.live, note: existing.note } : existing)) }
        : previous,
    );
  }, []);

  const loadEnvironments = useCallback(async () => {
    const loaded = await run("environments", (target) => target.listRunnerEnvironments());
    if (loaded) setEnvironments(loaded);
  }, [run]);

  const start = useCallback(
    async (request: Omit<RunnerTaskStartRequest, "workspacePath">) => {
      const started = await run("start", (target) => target.startRunnerTask({ ...request, workspacePath }));
      if (started) await refresh();
      return started;
    },
    [refresh, run, workspacePath],
  );

  const details = useCallback(
    async (id: string) => {
      const view = await run(`details:${id}`, (target) => target.getRunnerTask({ workspacePath, id }));
      if (view) setPanel({ kind: "details", id, view });
    },
    [run, workspacePath],
  );

  const fetchResult = useCallback(
    async (id: string) => {
      const result = await run(`fetch:${id}`, (target) => target.fetchRunnerTask({ workspacePath, id }));
      if (!result) return;
      setPanel({ kind: "fetched", id, result, diff: null });
      replaceTask(result.task);
      const diff = await run(`changes:${id}`, (target) => target.diffRunnerTask({ workspacePath, id }));
      if (diff) setPanel({ kind: "fetched", id, result, diff });
    },
    [replaceTask, run, workspacePath],
  );

  const showChanges = useCallback(
    async (id: string) => {
      const diff = await run(`changes:${id}`, (target) => target.diffRunnerTask({ workspacePath, id }));
      if (diff) setPanel({ kind: "changes", id, diff });
      return diff;
    },
    [run, workspacePath],
  );

  const apply = useCallback(
    async (id: string) => {
      const result = await run(`apply:${id}`, (target) => target.applyRunnerTask({ workspacePath, id }));
      if (result) {
        setPanel({ kind: "applied", id, result });
        replaceTask(result.task);
      }
      return result;
    },
    [replaceTask, run, workspacePath],
  );

  return {
    list,
    loading,
    error,
    busy,
    panel,
    environments,
    refresh,
    loadEnvironments,
    start,
    details,
    fetchResult,
    showChanges,
    apply,
  };
}
