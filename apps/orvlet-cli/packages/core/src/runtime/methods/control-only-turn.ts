import {
  SessionEventType,
  createChildTraceContext,
  createMessageId,
  createPartId,
  createTurnId,
} from "../deps.js";
import type {
  MessageId,
  SyntheticUserMessageSource,
  TraceContext,
  TurnInputIntentMetadata,
  WorkflowLaunchMeta,
} from "../deps.js";
import { buildUserContentFromTurn } from "../helpers/index.js";
import { realUserRuntimeMetadata } from "../../agent/message-history.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ControlOnlyTurnRuntimeCommand } from "../command-queue.js";
import { buildProjectionAnchor } from "./projection-anchor.js";
import { maybeStartGoalSummaryTitleGeneration } from "./goal-summary-title.js";
import { maybeStartSessionTitleGeneration } from "./session-title.js";

/**
 * The public boundary of controlOnly (the external `/goal` query shares the workflow directly with the center).
 *
 * Neither entry is a normal `executeTurn`, but one lands as a **user-visible, role=user** persistent message, feeding it into
 * runtime history (visible to the model next round), and adds a full turn boundary with no model output
 * (`TurnStarted{executionKind:"controlOnly"}` + `TurnComplete{response:""}`)—otherwise live
 * ProductProjection does not receive TurnStarted, and the query must wait until a cold replay of the 0ms round's controlled modelChange
 * marker reports "worked"—the only substantial difference is how this message **lands** (actual user prompt vs. using
 * `workflowLaunch` data to synthesize a user message and title/other side effects, each returned by `persistMessage`
 * and injected by the return of `afterTurnBoundary`.
 */
export async function emitControlOnlyUserTurn(
  this: AgentRuntimeInternal,
  options: {
    messageId: MessageId;
    /** The first-input title seed for `ensureSessionPersisted` (for `/goal`, the normalized objective or work name). */
    titleInput: string;
    /** Text entered into runtime history and visible to the model on its next read. */
    historyText: string;
    /** `TurnStarted.input` (fallback presentation for old clients / TUI). */
    turnInput: string;
    traceContext: TraceContext;
    inputId?: string;
    inputSource?: SyntheticUserMessageSource;
    workflowLaunch?: WorkflowLaunchMeta;
    intent?: TurnInputIntentMetadata;
    /** Emit this user message (real or synthetic)—the only substantial difference between the two routes. */
    persistMessage: () => Promise<void>;
    /** After the first turn, turnNumber optionally applies side effects before advancing (titles, sidecar, and similar cases). */
    afterTurnBoundary?: () => void;
  },
): Promise<void> {
  const { messageId, traceContext } = options;
  // /goal entry may occur before the first turn writes runtime history; if addUser comes first,
  // The subsequent lazy context initialization will reconstruct messageHistory, removing this real user query.
  await this.ensureContextInitialized(traceContext);
  await this.ensureSessionPersisted(options.titleInput, traceContext);
  // This entry does not go through normal submitPrompt, but it carries the user's real intent. Here it is written simultaneously
  // runtime history and session store, making the model context continuous and the Phone snapshot replayable
  // Use the same visible user intent.
  this.messageHistory.addUser(
    buildUserContentFromTurn(options.historyText, []),
    realUserRuntimeMetadata(),
  );
  await options.persistMessage();
  // Does not enter executeTurn; only the entry passed the transcript lock, and live ProductProjection was not received
  // TurnStarted causes query to wait for cool recovery to appear. Here is the full no-model output for this real user input
  // The following turn (/goal continuation / notification-driven cycle) will still open a turn, with no second user bubble.
  const turnId = createTurnId();
  const turnTraceContext = createChildTraceContext(traceContext, {
    turnId,
    attributes: { turnNumber: this.turnNumber },
  });
  await this.appendEvent(
    this.createEvent(
      SessionEventType.TurnStarted,
      {
        turnNumber: this.turnNumber,
        input: options.turnInput,
        messageId,
        ...(options.inputId ? { inputId: options.inputId } : {}),
        // Seeed query needs an independent turn; it can be displayed in real time, but it does not execute the Agent itself. It lacks the state
        // when modelChange marker will give UI the 0ms Control wheel errors displayed as “worked” 1 Seconds and short coverage
        // session running/activeWorks.
        executionKind: "controlOnly",
        ...(options.inputSource ? { inputSource: options.inputSource } : {}),
        ...(options.workflowLaunch ? { workflowLaunch: options.workflowLaunch } : {}),
        ...(options.intent ? { intent: options.intent } : {}),
      },
      turnTraceContext,
    ),
    turnTraceContext,
  );
  await this.appendEvent(
    this.createEvent(
      SessionEventType.TurnComplete,
      {
        response: "",
        tokenCount: 0,
        toolCallCount: 0,
        duration: 0,
        resultType: "success",
        ...(options.inputId ? { inputId: options.inputId } : {}),
      },
      turnTraceContext,
    ),
    turnTraceContext,
  );
  options.afterTurnBoundary?.();
  this.turnNumber += 1;
  this.messageHistory.setCacheMiss();
}

/**
 * Start the workflow row directly user The news.
 *
 * It is one **synthetic But literally belongs to the user’s real action** The news:`synthetic: true` + New
 * `source: "workflow_launch"`, But bringing `origin: "real_user"` / `kind: "user_prompt"` and
 * ui/provider/transcript three sides are visible — the user pointed “run” in the center, that’s his real intention, just GUI
 * using `metadata.workflowLaunch` Painting the wheel run Card instead of displaying this text. metadata enters simultaneously message metadata (Cold recovery
 * Source and TurnStarted payload (Live source of projection, written by the calling party), two places the same.
 */
export async function persistWorkflowLaunchUserMessage(
  this: AgentRuntimeInternal,
  options: {
    messageID: MessageId;
    text: string;
    meta: WorkflowLaunchMeta;
    traceContext: TraceContext;
  },
): Promise<void> {
  this.latestConversationMessageId = options.messageID;
  if (!this.sessionStore) return;

  const created = Date.now();
  await this.persistMessage(
    {
      id: options.messageID,
      sessionID: this.sessionId,
      role: "user",
      time: { created },
      agent: this.config.agentName ?? "orvlet-agent",
      // The source of cold recovery: transcript-hydration According to source === "workflow_launch" + metadata.workflowLaunch
      // Restore the start card.
      metadata: { workflowLaunch: options.meta },
      modelSelection: this.getSessionModelSelection(),
      semantics: {
        // User Real Action: No agent_runtime of system remind the model to use the actual value in the next turn user prompt Read it .
        origin: "real_user",
        kind: "user_prompt",
        source: "workflow_launch",
        uiVisibility: "visible",
        providerVisibility: "visible",
        transcriptVisibility: "visible",
      },
      anchor: buildProjectionAnchor(options.traceContext, "realUser"),
      source: "workflow_launch",
      system: this.config.systemPrompt,
      synthetic: true,
      tools: Object.fromEntries(this.getTools().map((tool) => [tool.name, true])),
      visibility: "user-visible",
    },
    options.traceContext,
  );
  await this.persistPart(
    {
      id: createPartId(),
      sessionID: this.sessionId,
      messageID: options.messageID,
      type: "text",
      text: options.text,
      synthetic: true,
      time: { start: created, end: created },
      metadata: { source: "workflow_launch", visibility: "user-visible" },
    },
    options.traceContext,
  );
}

/**
 * Run a line controlOnly the wheel ({@link ControlOnlyTurnRuntimeCommand}): start the same round with the center —
 * synthetic `workflow_launch` user message + by data + Complete turn The boundary is only time determined by the team.
 */
export async function runControlOnlyTurnCommand(
  this: AgentRuntimeInternal,
  command: ControlOnlyTurnRuntimeCommand,
): Promise<void> {
  const messageId = createMessageId();
  await emitControlOnlyUserTurn.call(this, {
    messageId,
    titleInput: command.titleInput,
    historyText: command.text,
    turnInput: command.text,
    traceContext: command.traceContext,
    ...(command.inputId === undefined ? {} : { inputId: command.inputId }),
    inputSource: "workflow_launch",
    workflowLaunch: command.workflowLaunch,
    persistMessage: () =>
      persistWorkflowLaunchUserMessage.call(this, {
        messageID: messageId,
        text: command.text,
        meta: command.workflowLaunch,
        traceContext: command.traceContext,
      }),
  });
}

export async function recordExternalUserPrompt(
  this: AgentRuntimeInternal,
  input: string,
  options?: {
    goalSummaryTargetID?: string;
    titleInput?: string;
    traceContext?: TraceContext;
    intent?: TurnInputIntentMetadata;
  },
): Promise<MessageId> {
  const traceContext = options?.traceContext ?? this.rootTraceContext;
  // A goal's titles come from its objective without budget flags (specs/model-cost-and-budgets.md).
  const canonicalInput =
    options?.titleInput?.trim() || options?.intent?.text?.trim() || input;
  const messageId = createMessageId();
  await emitControlOnlyUserTurn.call(this, {
    messageId,
    titleInput: canonicalInput,
    historyText: input,
    turnInput: input,
    traceContext,
    inputId: options?.intent?.sourceCommandId,
    intent: options?.intent,
    // /goal The order itself does not go normal submitPrompt, First setup goal of objective The user is real
    // query; Automatic running reminder Still by runtime Tagged as model-only.
    persistMessage: () =>
      this.persistUserPrompt(messageId, input, undefined, traceContext, {
        intent: options?.intent,
        sessionInputId: options?.intent?.queueItemId,
        executionKind: "controlOnly",
      }),
    afterTurnBoundary: () => {
      // The first article query must be in turnNumber Still for 0 Start the title sidecar, Otherwise the first round gate sets
      // It is wrong to follow turn, Only created goal summaryTitle and retain first_input session title.
      const titleGenerationStarted = maybeStartSessionTitleGeneration.call(
        this,
        canonicalInput,
        messageId,
        traceContext,
        { goalSummaryTargetID: options?.goalSummaryTargetID },
      );
      if (!titleGenerationStarted && options?.goalSummaryTargetID) {
        maybeStartGoalSummaryTitleGeneration.call(
          this,
          canonicalInput,
          options.goalSummaryTargetID,
          { traceContext },
        );
      }
    },
  });
  return messageId;
}
