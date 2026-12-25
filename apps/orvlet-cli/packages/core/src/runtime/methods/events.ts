import { observeCompletionAudit } from "./live-completion-audit.js";
import { recordAuditFromEvent } from "./audit-recording.js";
import { observeTaskLifecycleEvent } from "./task-lifecycle-recording.js";
import { observeAiRunEvent } from "./ai-runs.js";
import { observeUrlProvenanceEvent } from "./url-provenance-recording.js";
import type { CreateSessionInput, WorkspaceId } from "@orvlet/contracts";
import { buildExecutionStateEntry, readRuntimeExecutionState } from "../execution-state.js";
import {
  SessionEventType,
  createSessionEvent,
  traceContextToLogContext,
  type SessionEvent,
  type TraceContext,
} from "../deps.js";
import {
  titleFromInput,
  slugify,
  projectIdFromDirectory,
} from "../helpers/index.js";
import { isPrivateShellComposerMessage } from "./composer-context.js";
import { PRIVATE_SHELL_SESSION_TITLE } from "../../session-context/private-messages.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { recordToolUsageFromEvent } from "./usage-observability.js";
import { persistSessionShellEnvironmentSnapshot } from "./session-shell-environment.js";
import { persistRuntimeModelSelection } from "./turn-model.js";
import { createTaskServiceTierEntry, TaskServiceTierPersistenceUnavailableError } from "../fast-mode.js";
import {
  LIFECYCLE_SESSION_EVENT_TYPES,
  recordSessionEventAppendAggregate,
  flushSessionEventAppendAggregates,
} from "./event-append-aggregates.js";
import { persistDurableSessionEvent } from "./event-durable-persistence.js";



export function createEvent(
  this: AgentRuntimeInternal,
  type: SessionEventType,
  payload: unknown,
  traceContext: TraceContext,
): SessionEvent {
  return createSessionEvent(type, this.sessionId, payload, {
    turnId: traceContext.turnId,
    traceId: traceContext.traceId,
  });
}

export async function appendEvent(
  this: AgentRuntimeInternal,
  event: SessionEvent,
  traceContext: TraceContext,
  canPublish?: () => boolean,
): Promise<void> {
  // The live sink previously received createSessionEvent with default sequenceNumber=0,
  // while the replay/read path gets events after eventStore, so the same session has two orderings of facts.
  // This applies only to published events, so that live, replay, and snapshot eventSeq all come from the same event store.
  const shouldLogLifecycle = LIFECYCLE_SESSION_EVENT_TYPES.has(event.type);
  const startedAt = Date.now();
  if (shouldLogLifecycle) {
    this.logger?.info("Session event persistence started", {
      ...traceContextToLogContext(traceContext),
      event: "session.event.persistence.started",
      module: "core.runtime",
      sessionEventType: event.type,
      status: "started",
    });
  }

  let phase = "event_store.append";
  try {
    const storedEvent = await this.eventStore.append(event);
    phase = "session_event.persist_durable";
    await persistDurableSessionEvent.call(this, storedEvent, traceContext);
    phase = "session_event.record_usage";
    await recordToolUsageFromEvent(this, storedEvent, traceContext);
    phase = "session_event.record_audit";
    await recordAuditFromEvent(this, storedEvent);
    phase = "session_event.notify_sinks";
    // A deferred receipt may have lost its owner while the durable append was in flight.
    if (canPublish && !canPublish()) return;
    observeCompletionAudit(this, storedEvent);
    await this.notifyEventSinks(storedEvent, traceContext, canPublish);
    if (canPublish && !canPublish()) return;
    observeTaskLifecycleEvent(this, storedEvent, traceContext);
    await observeAiRunEvent(this, storedEvent, traceContext);
    observeUrlProvenanceEvent(this, storedEvent);
    if (shouldLogLifecycle) {
      this.logger?.info("Session event persistence completed", {
        ...traceContextToLogContext(traceContext),
        durationMs: Date.now() - startedAt,
        event: "session.event.persistence.completed",
        module: "core.runtime",
        sessionEventSequenceNumber: storedEvent.sequenceNumber,
        sessionEventType: storedEvent.type,
        status: "completed",
      });
    }
    if (recordSessionEventAppendAggregate.call(this, storedEvent, traceContext)) {
      return;
    }
    flushSessionEventAppendAggregates.call(this, traceContext, "low_frequency_event");
    this.logger?.debug("Session event appended", {
      ...traceContextToLogContext(traceContext),
      event: "event_store.appended",
      module: "core.runtime",
      sessionEventSequenceNumber: storedEvent.sequenceNumber,
      sessionEventType: storedEvent.type,
    });
  } catch (error) {
    if (shouldLogLifecycle) {
      this.logger?.warn("Session event persistence failed", {
        ...traceContextToLogContext(traceContext),
        durationMs: Date.now() - startedAt,
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session.event.persistence.failed",
        module: "core.runtime",
        phase,
        sessionEventType: event.type,
        status: "failed",
      });
    }
    throw error;
  }
}

export async function notifyEventSinks(
  this: AgentRuntimeInternal,
  event: SessionEvent,
  traceContext: TraceContext,
  canPublish?: () => boolean,
): Promise<void> {
  for (const sink of this.eventSinks) {
    // Each preceding sink can yield to shutdown or a new turn.
    if (canPublish && !canPublish()) return;
    try {
      await sink.onSessionEvent(event);
    } catch (error) {
      this.logger?.warn("Session event sink failed", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_event_sink.failed",
        module: "core.runtime",
        sessionEventType: event.type,
        status: "failed",
      });
    }
  }
}

/**
 * session whether to enter store (The first entry / external activities / Direct Starting Wheel / Cold recovery is on the way down).
 * level of agreement session record by it to draft The source of the fact ( bootstrap `onSessionEvent` align once per event),
 * No more commands handler each turn `record.persistence`.
 */
export function isSessionPersisted(this: AgentRuntimeInternal): boolean {
  return this.sessionPersisted;
}

export async function ensureSessionPersisted(
  this: AgentRuntimeInternal,
  input: string,
  traceContext: TraceContext,
): Promise<void> {
  if (this.sessionPersisted) return;
  if (!this.sessionStore) {
    if (this.config.serviceTierSelection !== undefined) {
      throw new TaskServiceTierPersistenceUnavailableError();
    }
    return;
  }

  const startedAt = Date.now();
  let phase = "session_store.create";
  this.logger?.info("Session persistence started", {
    ...traceContextToLogContext(traceContext),
    event: "session.persistence.started",
    module: "core.runtime",
    sessionId: this.sessionId,
    status: "started",
  });

  try {
    const directory = this.workingDirectory;
    // bootstrap will be used path.resolve Normalized implementation cwd; In the past, we wrote the same value
    // session.path/directory, leading to local workspacePath The end `/` Cold recovery then correctly
    // workspaceKey checked provider registry The time will fall to another identity. sustainability must retain the protocol entrance path.
    const persistedWorkspacePath = this.config.workspacePath ?? directory;
    // A private `!!` command never becomes the title (specs/composer-context-references.md).
    const title = isPrivateShellComposerMessage(input)
      ? PRIVATE_SHELL_SESSION_TITLE
      : titleFromInput(input);
    const workspaceIdentity = this.config.memory?.workspaceIdentity?.trim();
    const sessionInput: CreateSessionInput = {
      id: this.sessionId,
      projectID: projectIdFromDirectory(directory),
      // Memory workspaceIdentity It’s a non-transparent isolation key provided up there. It’s just branding
      // Not to call to write the string ID Generator, otherwise after recovery Memory root There will be shifts.
      workspaceID: this.config.workspaceIdentity ?? (workspaceIdentity as WorkspaceId | undefined),
      parentID: this.config.parentSessionId,
      traceID: traceContext.traceId,
      origin: this.config.sessionOrigin ?? "app",
      taskType: this.config.taskType,
      slug: slugify(this.sessionId),
      directory: persistedWorkspacePath,
      path: persistedWorkspacePath,
      title,
      titleSource: "first_input",
      version: this.appVersion,
      permission: {
        mode: this.config.mode ?? "build",
      },
    };
    const stagedTier = this.config.serviceTierSelection;
    let executionStatePersistedWithSession = false;
    let sessionCreatedAt: number;
    if (stagedTier !== undefined) {
      if (!this.sessionStore.createSessionWithEntries) {
        throw new TaskServiceTierPersistenceUnavailableError();
      }
      try {
        const createdSession = await this.sessionStore.createSessionWithEntries({
          session: sessionInput,
          entries: [
            createTaskServiceTierEntry(this.sessionId, stagedTier),
            buildExecutionStateEntry(this.sessionId, readRuntimeExecutionState(this)),
          ],
        });
        sessionCreatedAt = createdSession.time.created;
        executionStatePersistedWithSession = true;
      } catch (error) {
        throw new TaskServiceTierPersistenceUnavailableError({ cause: error });
      }
    } else {
      sessionCreatedAt = (await this.sessionStore.createSession(sessionInput)).time.created;
    }
    // The original model was only written in the first user message, No stable writing session selection.
    // Cold recovery from the end assistant Repressions can only be received provider/model, must be chosen reasoning will be lost,
    // Subagent Therefore in hydration It could not be rebuilt before Model. Synchronize a fixed full selection mode when the session is created,
    // The subsequent clear cut remains the same stability entry and cover.
    phase = "session_model_selection";
    const initialSelection = this.getSessionModelSelection();
    if (initialSelection) await persistRuntimeModelSelection(this, initialSelection);
    phase = "session_shell_snapshot";
    await persistSessionShellEnvironmentSnapshot(this, traceContext);
    phase = "session_execution_state";
    if (!executionStatePersistedWithSession) {
      await this.sessionStore.saveSessionEntry?.(
        buildExecutionStateEntry(this.sessionId, readRuntimeExecutionState(this)),
      );
    }
    this.sessionPersisted = true;
    this.logger?.debug("Session persisted", {
      ...traceContextToLogContext(traceContext),
      event: "session.persisted",
      module: "core.runtime",
      status: "completed",
    });
    // Only before first_input title Write in sessionStore But not appendEvent,
    // Caused down (the Orvlet services-layer task index sqlite syncer) not waiting session.titleUpdated,
    // The side bar is always displayed "New session" until the back LLM produced title. Add one here source="first_input"
    // The event, the desktop/web/mobile Three ends syncer Go the same steering path.
    phase = "session_title_event";
    await this.appendEvent(
      this.createEvent(
        SessionEventType.SessionTitleUpdated,
        {
          previousTitle: "",
          source: "first_input",
          sessionCreatedAt,
          title,
        },
        traceContext,
      ),
      traceContext,
    );
    this.logger?.info("Session persistence completed", {
      ...traceContextToLogContext(traceContext),
      durationMs: Date.now() - startedAt,
      event: "session.persistence.completed",
      module: "core.runtime",
      sessionId: this.sessionId,
      status: "completed",
    });
  } catch (error) {
    this.logger?.warn("Session persistence failed", {
      ...traceContextToLogContext(traceContext),
      durationMs: Date.now() - startedAt,
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "session.persistence.failed",
      module: "core.runtime",
      phase,
      sessionId: this.sessionId,
      status: "failed",
    });
    throw error;
  }
}
