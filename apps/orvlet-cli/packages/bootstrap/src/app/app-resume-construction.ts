import { resolveEffectiveBashShellSelection } from "@orvlet/adapters/exec";
import type { ResumeSessionResult } from "@orvlet/core";
import type { TraceContext, ExecutionShellSelection } from "@orvlet/contracts";
import type { PrepareUserExecutionBoundary, ResumeOptions } from "./types.js";
import { readSessionModelSelection } from "./session-store.js";
import type {
  AppConstructionAccessors,
  AppResumeConstructionState,
} from "./app-construction-accessors.js";

export function createAppResumeBoundary(ports: AppConstructionAccessors, state: AppResumeConstructionState) {
  const options = ports.options();
  const getRuntime = ports.getRuntime();
  const sessionStore = ports.sessionStore();
  const sessionId = ports.sessionId();
  const logger = ports.logger();
  const traceContext = ports.traceContext();
  const resolveDefaultShellSelection = (): ExecutionShellSelection =>
    resolveEffectiveBashShellSelection({
      env: options.env ?? process.env,
      platform: options.platform ?? process.platform,
    }).selection;
  const resolveInitialShellSelection = (): Promise<ExecutionShellSelection> => {
    state.initialShellSelectionPromise ??= (async () =>
      (await options.resolveInitialBashShellSelection?.()) ?? resolveDefaultShellSelection())();
    return state.initialShellSelectionPromise;
  };
  const initializeSessionShellEnvironment = async (): Promise<void> => {
    getRuntime().initializeSessionShellEnvironmentIfNeeded(await resolveInitialShellSelection());
  };

  const restorePersistedModelSelection = async (): Promise<
    ResumeSessionResult["modelSelection"]
  > => {
    const registry = options.providerRegistry;
    let selection: ResumeSessionResult["modelSelection"];
    try {
      // The database has already completed versioned migrations at startup; recovery only reads the new fields and does not repeat session-based repairs.
      selection = await readSessionModelSelection(sessionStore, sessionId);
    } catch (error) {
      // The choice entry's read/resolve failure must not destroy independent history recovery; preserve real storage errors,
      // Do not read old messages or default models to hide failure.
      logger.warn("Session model selection restore failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "session.model_selection.restore_failed",
        sessionId,
      });
    }
    const validation = selection && registry.validateSelection(selection);
    // Checking only whether the model exists will cause failure; removed options are re-linked at Runtime,
    // History recovery does not require executable models; only complete options can be connected.
    getRuntime().setSessionModelSelection(validation?.ok ? selection : undefined);
    // Recovery results are saved as intent, not by performing the link. Empty/removed levels were previously placed here, for Host.
    // Selection View It will no longer get the original intention, and it will not be possible to re-analyze even after the account switch and configuration restore.
    return selection;
  };

  const resumeFromStore = async (resumeOptions?: ResumeOptions): Promise<ResumeSessionResult> => {
    const runtime = getRuntime();
    const unsubscribe = resumeOptions?.onEvent
      ? runtime.subscribeEvents({ onSessionEvent: resumeOptions.onEvent })
      : undefined;

    try {
      const resumeTraceContext = resumeOptions?.traceContext ?? traceContext;
      const modelSelection = await restorePersistedModelSelection();
      await initializeSessionShellEnvironment();
      const result = await runtime.resumeFromStore({
        ...(resumeOptions?.abortSignal ? { abortSignal: resumeOptions.abortSignal } : {}),
        // Only the primary user mode; The project/Total default value cannot be concealed invocation override,
        // Otherwise interactive resume It will not be possible to restore the real persistence session mode.
        modeOverride: options.runtimeConfig?.mode,
        persistedMessages: resumeOptions?.persistedMessages,
        traceContext: resumeTraceContext,
      });
      await runtime.activatePausedTargetAfterResume(resumeTraceContext);
      state.resumePrepared = true;
      return { ...result, modelSelection };
    } finally {
      unsubscribe?.();
    }
  };

  const prepareResume = async (
    submitTraceContext?: TraceContext,
    abortSignal?: AbortSignal,
  ): Promise<void> => {
    if (!options.resume || state.resumePrepared) return;
    await resumeFromStore({
      ...(abortSignal ? { abortSignal } : {}),
      traceContext: submitTraceContext ?? traceContext,
    });
    state.resumePrepared = true;
  };

  const prepareUserExecutionBoundary: PrepareUserExecutionBoundary = async (boundaryOptions) => {
    // The Bash shell snapshot is the "first real user execution" boundary, not the "first actual user execution" boundary.
    // input A single state. normal prompt, expert workflow, script workflow All possible
    // As a new session The first model/The child agent The entrance must be united resume/context
    // Set one time before the start, avoiding the model to see Shell and Bash Execution shell and divide.
    await initializeSessionShellEnvironment();
    await prepareResume(boundaryOptions?.traceContext, boundaryOptions?.abortSignal);
  };

  return { initializeSessionShellEnvironment, resumeFromStore, prepareResume, prepareUserExecutionBoundary };
}
