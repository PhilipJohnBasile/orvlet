import { AgentRuntime, turnOriginStampFor } from "@orvlet/core";
import { createDynamicWorkflowActorWorktreePort } from "./dynamic-workflow-actor-worktree.js";
import {
  createDynamicWorkflowRunService,
  isDynamicWorkflowTaskLinkStore,
} from "./dynamic-workflow-run-service.js";
import { createDynamicWorkflowSnippetService } from "./dynamic-workflow-snippet-service.js";
import { createDynamicWorkflowRunProgressSink } from "./dynamic-workflow-run-progress-sink.js";
import { createScriptWorkflowAgentRuntime } from "./script-workflow-child-runtime.js";
import { parsePersonaModelPin, workflowActorModelPolicy } from "./workflow-actor-model.js";
import { resolveWorkflowActorRoleSelection } from "./model-role-defaults.js";
import { workflowActorToolPolicy } from "./workflow-actor-tools.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";

export function createAppDynamicWorkflowRunPort(ports: AppConstructionAccessors): ReturnType<typeof createDynamicWorkflowRunService> | undefined {
  const dynamicWorkflowJournal = ports.dynamicWorkflowJournal();
  const workflowConcurrencyGovernor = ports.workflowConcurrencyGovernor();
  const getRuntime = ports.getRuntime();
  const options = ports.options();
  const sessionId = ports.sessionId();
  const runtimeConfig = ports.runtimeConfig();
  const logger = ports.logger();
  const appVersion = ports.appVersion();
  const artifactStore = ports.artifactStore();
  const configResult = ports.configResult();
  const fileSystemPort = ports.fileSystemPort();
  const httpClientPort = ports.httpClientPort();
  const imageProcessorPort = ports.imageProcessorPort();
  const mcpPort = ports.mcpPort();
  const modelFactory = ports.modelFactory();
  const permissionService = ports.permissionService();
  const sessionStore = ports.sessionStore();
  const storageRoot = ports.storageRoot();
  const workingDirectory = ports.workingDirectory();
  const traceContext = ports.traceContext();
  const executionPort = ports.executionPort();
  const dynamicWorkflowRunPort =
    dynamicWorkflowJournal === undefined
      ? undefined
      : createDynamicWorkflowRunService({
          concurrency: workflowConcurrencyGovernor,
          // model.decide: one typed decision with the parent task's current model
          // (specs/typed-decisions.md).
          decide: (request) =>
            getRuntime().decide(request as Parameters<AgentRuntime["decide"]>[0]),
          // model.classify: a user policy decision with the same model
          // (specs/content-policy-classification.md).
          classify: (policy, content) => getRuntime().classifyWithPolicy(policy, content),
          // world.gate: a person releases a step's output through the task's approval panel
          // (specs/workflow-approval-gates.md); only a person's allow resolves true.
          gate: ({ step, summary }) => getRuntime().requestHumanRelease({ step, summary }),
          ...(options.workflowWorktreePort
            ? {
                actorWorktrees: createDynamicWorkflowActorWorktreePort(
                  options.workflowWorktreePort,
                  sessionId,
                ),
              }
            : {}),
          createActorRuntime: ({
            persona,
            pinnedModel,
            runSubagentModel,
            sessionId: actorSessionId,
            submitPort,
            submitProfile,
            escalatePort,
            modelRequestAdmission,
            actorsFullAccess,
            parentTurnOrigin,
            workingDirectory: actorWorkingDirectory,
          }) =>
            createScriptWorkflowAgentRuntime({
              childSessionId: actorSessionId,
              // The origin of what started or resumed the run (row #3453).
              ...(parentTurnOrigin === undefined ? {} : { parentTurnOrigin }),
              // Full access only with the user's explicit choice for this run and while the
              // parent task is in Full access (specs/dynamic-workflows.md, "Permission mode").
              actorsFullAccess: actorsFullAccess === true,
              configOverrides: {
                // persona Identity (valid name) + system)→ context builder Workflow agency path.
                // Anonymous / none system The absence of the field, builder This is ignored named From the word and persona The section.
                workflowActor: {
                  ...(persona.name === undefined ? {} : { name: persona.name }),
                  ...(persona.system === undefined ? {} : { persona: persona.system }),
                },
                // actor The tool is to reduce the law (the whole set of reduction will be hanging)/The interaction of power is only possible configOverrides
                // The expression ( request.opts.tools only allowlist).
                // Includes the script's per-actor tool list (`agent(name, { tools })`); the
                // child runtime intersects it with the parent's ceiling (specs/dynamic-workflows.md).
                ...workflowActorToolPolicy(persona),
                // The model:`runSubagentModel` It is Ben run Your own choice (`subagent_model`), The whole time
                // Covered and covered pin above — the master agency is not affected by it. without it and without it pin not covered — child runtime
                // The baseline is the current model of the father’s session script-workflow-child-runtime.ts).
                // resume brought to pin The last model of the real run ( persona Freezing the constant persistence that half, see you
                // workflow-actor-model.ts the priority table; parentSelection Father Session**current**The choice,
                // The source of the factory, pin It is not moving right.
                ...workflowActorModelPolicy(
                  {
                    parentSelection: getRuntime().getSessionModelSelection(),
                    ...(runSubagentModel === undefined ? {} : { runSelection: runSubagentModel }),
                    // The persona's own provider pin (`agent(name, { model })`, row 1526).
                    ...(persona.model === undefined ? {} : { actorSelection: parsePersonaModelPin(persona.model) }),
                    ...resolveWorkflowActorRoleSelection(runtimeConfig, options, logger),
                  },
                  pinnedModel,
                ).configOverrides,
              },
              deps: {
                appOptions: options,
                appVersion,
                artifactStore,
                configResult,
                fileSystemPort,
                httpClientPort,
                imageProcessorPort,
                logger,
                mcpPort,
                // The father’s session model factory: actor with the Lord turn From the same part Registry The view creation Model,
                // They don’t freeze one of each.
                modelFactory,
                permissionService,
                runtime: getRuntime(),
                runtimeConfig,
                sessionId,
                sessionStore,
                storageRoot,
                // An isolated actor works in its own worktree (specs/worktrees.md).
                workingDirectory: actorWorkingDirectory ?? workingDirectory,
              },
              // persona No more request.opts.systemPrompt The whole system replaces the sub-agent, instead of
              // workflowActor Upper to the base.
              // request Here is only the factory signature occupation: opts It means “not covering anything.”
              request: { opts: {} } as never,
              traceContext,
              // submit profile → submit_result The form:
              // `untyped` not to enter the port core the registration gate is the port present, so there is no tool — all of untyped of the subsidiary
              // There is no place to submit);`mono` Injection of port + typed the statement;`generic` Only inject the port (General Declaration).
              ...(submitProfile.kind === "untyped" ? {} : { workflowSubmitPort: submitPort }),
              // to start: dwf of JsonSchema No index signing interface, contracts It is Record;
              // The letter volume is open to get a hidden index signature, and there is no need to create a conversion function between the two packages.
              ...(submitProfile.kind === "mono"
                ? { workflowSubmitSchema: { ...submitProfile.schema } }
                : {}),
              // Upgrade port and submit The port is in: both are actor Conversation control channel, while port is present
              // It is core the port is on the side of the registration gate run service Rihanna is built, not done opt-in —
              // The most likely to hit the unpredictable wall actor It is the one that the author has not been labeled.
              workflowEscalatePort: escalatePort,
              // Request level access port: driver when the governor is present, runner Every time I try to go through the door.
              ...(modelRequestAdmission === undefined ? {} : { modelRequestAdmission }),
            }),
          // Border accounting and transfer cuts are read actor The news of the meeting must be the same store.
          actorTranscriptStore: sessionStore,
          // User face product byte point: meeting with the head, workflow The child
          // share the same agent tool-artifact store, Therefore, the product and other big results fall under the same directory tree.
          artifactStore,
          executionPort,
          fileSystemPort,
          journal: dynamicWorkflowJournal,
          logger,
          // Progress projections: a motor event → A parent session session event → v4 of workflowRuns The state key.
          // go to runtime of append Link (not direct push) eventSink)It’s necessary: it’s the only thing that does the persistence,
          // Added sequenceNumber with ventilation, cold recovery and replayable Re-connect is free of charge.
          //
          // The identity door, runtime Not prepared and append Three failure downstream routes are all in this turn (along with their single test),
          // see dynamic-workflow-run-progress-sink.ts The document head.
          onRunEvent: createDynamicWorkflowRunProgressSink({
            // and inertia : run service in runtime It was built before it was built AgentRuntime one of the dependencies).
            getRuntime,
            logger,
            sessionId,
          }),
          // Influence of the orphanage: Ben app The session**This session**stayed journal Unfinished in
          // run (The remains of the death process) failed; Brother, the session’s flying run Therefore, they will never be misguided.
          parentSessionId: sessionId,
          // In the flying engine, the session is fixed to a regular place.
          // Inertia to take runtime same onRunEvent: run service is AgentRuntime Dependency, building earlier;
          // Starting only from the tool call or v4 Ordination, then runtime It will be ready.
          registerResidencyBlockingWork: (work) => {
            void getRuntime().trackResidencyBlockingWork(work);
          },
          // Start the point: CreateWorkflow In the father’s session, the event was carried out on a rotational basis
          // that round inputId is a child agent agent_step to hang message. trace.turnId Not on the activity wheel
          // (Theoretically, it should not happen submit It is the side of the bottom, never putting any other wheel id Note the point.
          // The origin of the turn that submitted a run (row #3453); unknown fails closed.
          resolveTurnOrigin: (trace) => turnOriginStampFor(getRuntime(), trace.turnId)?.origin,
          resolveLaunchInputId: (trace) => {
            const active = getRuntime().getActiveTurnInfo();
            return active !== undefined && active.turnId === trace.turnId
              ? active.inputId
              : undefined;
          },
          ...(isDynamicWorkflowTaskLinkStore(sessionStore)
            ? { taskLinkStore: sessionStore }
            : {}),
        });
  return dynamicWorkflowRunPort;
}

export function createAppDynamicWorkflowSnippetPort(ports: AppConstructionAccessors) {
  const executionPort = ports.executionPort();
  const fileSystemPort = ports.fileSystemPort();
  const logger = ports.logger();
  const dynamicWorkflowSnippetPort = createDynamicWorkflowSnippetService({
    executionPort,
    fileSystemPort,
    logger,
  });
  return dynamicWorkflowSnippetPort;
}
