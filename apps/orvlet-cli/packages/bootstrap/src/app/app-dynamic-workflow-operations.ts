import type { TurnOrigin } from "@orvlet/shared/dec2026-audit-hardening";
import type { AmendWorkflowRunSettingsInput } from "@orvlet/core";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";

export function createAppDynamicWorkflowOperations(ports: AppConstructionAccessors) {
  const dynamicWorkflowRunPort = ports.dynamicWorkflowRunPort();
  const getRuntime = ports.getRuntime();
  const traceContext = ports.traceContext();
  const prepareUserExecutionBoundary = ports.prepareUserExecutionBoundary();
  return {
    // dwf Reading the event journal.**Optional ability**: journal Not available run service The whole is not constructed
    // The absence of this method, v4 the ability to structure the network does not support errors — "No incident” and
    // "This meeting does not have this capacity” must be able to renderer to distinguish.
    ...(dynamicWorkflowRunPort === undefined
      ? {}
      : {
          listDynamicWorkflowRunEvents: async (input: {
            runId: string;
            afterSequence?: number;
            limit?: number;
          }) =>
            dynamicWorkflowRunPort.listEvents(input.runId, {
              ...(input.afterSequence === undefined
                ? {}
                : { afterSequence: input.afterSequence }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
            }),
        }),
    // workflow run of**User Product**Read three articles together
    // Absence: They are the same journal Three pieces of reading, part present only will give UI Get a card
    // The panel is not open. All three port members are optional stub Ports are not running along), so one-to-one detection.
    // ⚠ The term: artifact = Screenshots are published to the user to see the output, not on the port `output`(The top return value).
    ...(dynamicWorkflowRunPort === undefined ||
    typeof dynamicWorkflowRunPort.listArtifacts !== "function" ||
    typeof dynamicWorkflowRunPort.listArtifactItems !== "function" ||
    typeof dynamicWorkflowRunPort.readArtifact !== "function"
      ? {}
      : {
          listDynamicWorkflowRunArtifacts: async (input: { runId: string }) =>
            dynamicWorkflowRunPort.listArtifacts!(input.runId),
          listDynamicWorkflowRunArtifactItems: async (input: {
            runId: string;
            artifactId: string;
            afterSequence?: number;
            limit: number;
          }) =>
            dynamicWorkflowRunPort.listArtifactItems!(input.runId, input.artifactId, {
              ...(input.afterSequence === undefined
                ? {}
                : { afterSequence: input.afterSequence }),
              limit: input.limit,
            }),
          readDynamicWorkflowRunArtifact: async (input: {
            runId: string;
            artifactId: string;
            version: number;
          }) =>
            dynamicWorkflowRunPort.readArtifact!(input.runId, input.artifactId, input.version),
        }),
    // workflow run Workspace transcript: Two together
    // Registration, withdrawal, reasoning with the product of three articles.
    ...(dynamicWorkflowRunPort === undefined ||
    typeof dynamicWorkflowRunPort.listWorkspaceNodes !== "function" ||
    typeof dynamicWorkflowRunPort.readWorkspaceNodeResult !== "function"
      ? {}
      : {
          listDynamicWorkflowRunWorkspaceNodes: async (input: { runId: string }) =>
            dynamicWorkflowRunPort.listWorkspaceNodes!(input.runId),
          readDynamicWorkflowRunNodeResult: async (input: {
            runId: string;
            siteId: string;
            ordinal: number;
            maxBytes: number;
          }) =>
            dynamicWorkflowRunPort.readWorkspaceNodeResult!(
              input.runId,
              input.siteId,
              input.ordinal,
              { maxBytes: input.maxBytes },
            ),
        }),
    // workflow run %1 of the session level + The consumer is the host provider registry
    // Safe Border: Sub-Agent shared session live adapter, in flight run Not during time replace registry. The absence conditions.
    ...(dynamicWorkflowRunPort === undefined ? {} : {}),
    // workflow run The height (rebound after the discovery query). the ability absence conditions are the same; the port listRunsForSession
    // It is optional member, the method is also not registered when the ability is absent.
    ...(dynamicWorkflowRunPort === undefined ||
    typeof dynamicWorkflowRunPort.listRunsForSession !== "function"
      ? {}
      : {
          listDynamicWorkflowRuns: async (input: { limit?: number }) =>
            dynamicWorkflowRunPort.listRunsForSession!(input.limit),
        }),
    // workflow run Cold return: the absence of capacity is the same.
    ...(dynamicWorkflowRunPort === undefined ||
    typeof dynamicWorkflowRunPort.replayProgressForSession !== "function"
      ? {}
      : {
          replayDynamicWorkflowRuns: async (input: { excludeRunIds: ReadonlySet<string> }) =>
            dynamicWorkflowRunPort.replayProgressForSession!(input),
        }),
    // Dynamic workflow run restoration capability check: if the port or resume method is missing
    // (e.g. a stub port without runtime capabilities), the method is omitted from registration;
    // to the renderer, port absence and method absence represent the same operational reality.
    ...(dynamicWorkflowRunPort === undefined ||
    typeof dynamicWorkflowRunPort.resume !== "function"
      ? {}
      : {
          resumeWorkflowRun: async (input: { workId: string; name?: string; turnOrigin?: TurnOrigin }) => {
            // A click in this window is the person's own; a relayed command carries its origin (row #3453).
            const result = await dynamicWorkflowRunPort.resume!(input.workId, { turnOrigin: input.turnOrigin ?? "human-interactive" });
            if (result.ok) {
              // Background work tracking must follow successful resume: register in registry (cancellation guard),
              // update backgroundWorks entry (cancellable), and emit completion notification.
              // port.resume replaces the registered item so waiters await the new promise.
              await getRuntime().trackResumedDynamicWorkflowRun({
                runId: result.runId,
                ...(result.toolCallId === undefined ? {} : { toolCallId: result.toolCallId }),
                ...(input.name === undefined ? {} : { name: input.name }),
                traceContext,
              });
            }
            return result;
          },
        }),
    // The center directly starts a stored workflow. capacity absence conditions and
    // resumeWorkflowRun the family consensus: dwf the total absence of the port stub / not registered at the time — GUI according to this
    // The ability does not support the errors and appears as it is, instead of misconducting “no supporting direct start” as a failure start.
    // and /goal Control wheel synchronization: first go to the unified user to execute the boundaries (or first to sustain) shell selection for the empty,
    // Cold recovery legacy fallback), again by runtime Analysis + validate + Compilation + Start the wheel + submit.
    ...(dynamicWorkflowRunPort === undefined
      ? {}
      : {
          startSavedWorkflow: async (input: {
            name: string;
            scope?: "project" | "global";
            args?: Record<string, unknown>;
            turnOrigin?: TurnOrigin;
          }) => {
            await prepareUserExecutionBoundary({ traceContext });
            return await getRuntime().startSavedWorkflowRun({ ...input, traceContext });
          },
        }),
    // GUI"“The configuration.” it
    // The front drive scripts, so the port must both be able to amend He can read the script, but he does not register GUI Capacity is not supported.
    // and startSavedWorkflow The same user executes the boundaries: the cold recovery session first recovers Session The boundary is set again.
    ...(dynamicWorkflowRunPort === undefined ||
    typeof dynamicWorkflowRunPort.amend !== "function" ||
    typeof dynamicWorkflowRunPort.getScript !== "function"
      ? {}
      : {
          amendWorkflowRunSettings: async (
            input: Omit<AmendWorkflowRunSettingsInput, "traceContext">,
          ) => {
            await prepareUserExecutionBoundary({ traceContext });
            return await getRuntime().amendWorkflowRunSettings({ ...input, traceContext });
          },
        }),
  };
}
