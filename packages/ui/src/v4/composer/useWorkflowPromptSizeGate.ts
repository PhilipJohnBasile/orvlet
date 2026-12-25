import { useCallback, useEffect, useRef, useState } from "react";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import {
  buildFullPromptProfileDraft,
  type WorkflowPromptSizeNotice,
} from "@/v4/workflowPromptSize.js";

/**
 * The agent reads the personal provider configuration on a one-second poll; the command is sent
 * after that so its request already carries the Full prompt (specs/dynamic-workflows.md).
 */
export const WORKFLOW_PROMPT_SIZE_PICKUP_DELAY_MS = 1_500;

export interface WorkflowPromptSizeGateState {
  readonly notice: WorkflowPromptSizeNotice;
  readonly pending: boolean;
  readonly error: string | null;
}

/**
 * State of the "Workflows need Full prompt size" notice in the composer
 * (specs/dynamic-workflows.md, "Compact prompt size"). `show` keeps the command that was stopped;
 * `switchToFull` stores Prompt size Full for that model and then runs the command again.
 */
export function useWorkflowPromptSizeGate() {
  const { providerSettingsService } = useServices();
  const [state, setState] = useState<WorkflowPromptSizeGateState | null>(null);
  const stateRef = useRef<WorkflowPromptSizeGateState | null>(null);
  const retryRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

  const commit = useCallback((next: WorkflowPromptSizeGateState | null) => {
    stateRef.current = next;
    if (mountedRef.current) setState(next);
  }, []);

  const show = useCallback(
    (notice: WorkflowPromptSizeNotice, retry: () => void) => {
      retryRef.current = retry;
      commit({ notice, pending: false, error: null });
    },
    [commit],
  );

  const dismiss = useCallback(() => {
    if (stateRef.current?.pending) return;
    retryRef.current = null;
    commit(null);
  }, [commit]);

  const switchToFull = useCallback(async () => {
    const current = stateRef.current;
    if (!current || current.pending) return;
    commit({ ...current, pending: true, error: null });
    try {
      const view = await providerSettingsService.getView();
      const draft = buildFullPromptProfileDraft(view, current.notice);
      if (!draft) throw new Error(`The model ${current.notice.modelId} is no longer configured.`);
      await providerSettingsService.savePersonalModelDraft(draft);
      await new Promise((resolve) => setTimeout(resolve, WORKFLOW_PROMPT_SIZE_PICKUP_DELAY_MS));
      const retry = retryRef.current;
      retryRef.current = null;
      commit(null);
      retry?.();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("[workflow] switching the model to Full prompt size failed", message);
      commit({ ...current, pending: false, error: message });
    }
  }, [commit, providerSettingsService]);

  return { state, show, dismiss, switchToFull };
}
