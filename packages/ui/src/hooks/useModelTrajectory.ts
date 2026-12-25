import { useCallback, useEffect, useRef, useState } from "react";
import type { OrvletModelTrajectory } from "@orvlet/services";
import { logger } from "@/logger.js";
import { useOrvletTaskService } from "@/hooks/useOrvletTaskService.js";

interface ModelTrajectoryState {
  loading: boolean;
  data: OrvletModelTrajectory | null;
  error: string | null;
}

const INITIAL_STATE: ModelTrajectoryState = {
  loading: false,
  data: null,
  error: null,
};

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name || String(error);
  }
  return String(error);
}

/**
 * Read some of them task/session The model call trail ( model-io).
 *
 * Route analysis and document readings are included orvletTaskService.getModelTrajectory (host on the side,
 * Remote reading, telephone remote reading host, UI Consumption is only structured.
 */
export function useModelTrajectory(
  workspacePath: string,
  taskId: string | null,
  workspaceIdentity?: string,
): ModelTrajectoryState & { refresh: () => void } {
  const orvletTaskService = useOrvletTaskService(workspacePath, undefined, workspaceIdentity);
  const [state, setState] = useState<ModelTrajectoryState>(INITIAL_STATE);
  const [reloadToken, setReloadToken] = useState(0);
  const requestVersionRef = useRef(0);

  const refresh = useCallback(() => {
    setReloadToken((token) => token + 1);
  }, []);

  useEffect(() => {
    let disposed = false;

    if (!taskId) {
      requestVersionRef.current += 1;
      setState(INITIAL_STATE);
      return () => {
        disposed = true;
      };
    }

    const requestVersion = requestVersionRef.current + 1;
    requestVersionRef.current = requestVersion;
    setState({ loading: true, data: null, error: null });

    void orvletTaskService
      .getModelTrajectory({ taskId })
      .then((data) => {
        if (disposed || requestVersionRef.current !== requestVersion) {
          return;
        }
        setState({ loading: false, data, error: null });
      })
      .catch((error: unknown) => {
        if (disposed || requestVersionRef.current !== requestVersion) {
          return;
        }
        const message = getErrorMessage(error);
        logger.warn("[useModelTrajectory] Read the model call track failed", {
          workspacePath,
          taskId,
          workspaceIdentity,
          error: message,
        });
        setState({ loading: false, data: null, error: message });
      });

    return () => {
      disposed = true;
    };
  }, [orvletTaskService, taskId, workspaceIdentity, workspacePath, reloadToken]);

  return { ...state, refresh };
}
