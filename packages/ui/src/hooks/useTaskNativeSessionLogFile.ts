import { useEffect, useRef, useState } from "react";
import type { OrvletProvider } from "@orvlet/shared";
import { logger } from "@/logger.js";
import { useOrvletTaskService } from "@/hooks/useOrvletTaskService.js";

/**
 * The exported return type of useWorkspaceActiveTaskState indirectly references this interface; declaration generation requires it to be exported.
 * @lintignore
 */
export interface TaskNativeSessionLogFileState {
  provider: OrvletProvider | null;
  path: string | null;
  exists: boolean;
  loading: boolean;
  error: string | null;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name || String(error);
  }

  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) {
      return message;
    }
  }

  return String(error);
}

const INITIAL_STATE: TaskNativeSessionLogFileState = {
  provider: null,
  path: null,
  exists: false,
  loading: false,
  error: null,
};

function supportsTaskNativeSessionLogFile(_provider: OrvletProvider | null | undefined): boolean {
  // The Orvlet agent is the only provider, and it always supports reading its native session log.
  return true;
}

/**
 * Read the raw session log path corresponding to the current task.
 *
 * Route rules are parsed uniformly by orvletTaskService, avoiding the UI having to assume the provider's own directory structure.
 */
export function useTaskNativeSessionLogFile(
  workspacePath: string,
  taskId: string | null,
  providerHint?: OrvletProvider | null,
  workspaceIdentity?: string,
  options: { enabled?: boolean } = {},
) {
  const orvletTaskService = useOrvletTaskService(workspacePath, undefined, workspaceIdentity);
  const [state, setState] = useState<TaskNativeSessionLogFileState>(INITIAL_STATE);
  const requestVersionRef = useRef(0);
  const enabled = options.enabled ?? true;

  useEffect(() => {
    let disposed = false;

    if (!enabled || !workspacePath || !taskId) {
      requestVersionRef.current += 1;
      // The original session log path is only used by menu actions; it should not issue an RPC for every row.
      setState(INITIAL_STATE);
      return () => {
        disposed = true;
      };
    }

    if (!supportsTaskNativeSessionLogFile(providerHint)) {
      requestVersionRef.current += 1;
      setState({
        provider: providerHint ?? null,
        path: null,
        exists: false,
        loading: false,
        error: null,
      });
      return () => {
        disposed = true;
      };
    }

    const requestVersion = requestVersionRef.current + 1;
    requestVersionRef.current = requestVersion;

    setState({
      provider: providerHint ?? null,
      path: null,
      exists: false,
      loading: true,
      error: null,
    });

    void orvletTaskService
      .getTaskNativeSessionLogFile({
        taskId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      })
      .then((result) => {
        if (disposed || requestVersionRef.current !== requestVersion) {
          return;
        }

        setState({
          provider: result.provider ?? providerHint ?? null,
          path: result.path,
          exists: result.exists,
          loading: false,
          error: null,
        });
      })
      .catch((error: unknown) => {
        if (disposed || requestVersionRef.current !== requestVersion) {
          return;
        }

        const message = getErrorMessage(error);
        logger.warn("[useTaskNativeSessionLogFile] to read task The first birthday route failed", {
          workspacePath,
          taskId,
          providerHint,
          workspaceIdentity,
          error: message,
        });
        setState({
          provider: providerHint ?? null,
          path: null,
          exists: false,
          loading: false,
          error: message,
        });
      });

    return () => {
      disposed = true;
    };
  }, [enabled, orvletTaskService, providerHint, taskId, workspaceIdentity, workspacePath]);

  return state;
}
