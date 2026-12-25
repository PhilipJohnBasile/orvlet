// Switching the agent that carries out a task (specs/external-agents.md, "Switching agents in a
// task"). The runtime owns the binding: it refuses a switch during a turn, closes the previous
// agent, persists the task's single `external_agent` entry and records ExternalAgentChanged for the
// projection. The first prompt to a newly bound external agent carries a hand-over of the earlier
// conversation (memory only).
import {
  EXTERNAL_AGENT_SESSION_ENTRY_TYPE,
  SessionEventType,
  type ExternalAgentBindingData,
  type ExternalAgentChangedPayload,
  type ExternalAgentPort,
  type MessageWithParts,
  type TraceContext,
} from "@orvlet/contracts";
import {
  PrivacyRedactionMap,
  privacyFilterEgressGuards,
  type PrivacyFilterDetectorOptions,
} from "@orvlet/shared/privacy-filter";
import { redactSecretText, SECRET_REDACTION_MARKER } from "@orvlet/shared/secret-text-redaction";
import { activeSessionMessages } from "../../agent/session-history-hydrator.js";
import { modelVisibleMessages } from "../../session-context/private-messages.js";
import { hydrateMessageHistoryFromSession, MessageHistoryImpl } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { publishCurrentAi } from "./ai-runs.js";
import { refuseAiEgressIfNotAllowed, rememberPreviousAi } from "./ai-egress-gate.js";
import { AI_HANDOFF_DEFAULT_CHARS, AI_HANDOFF_HEADER, selectAiHandoff, type AiHandoffRecord } from "./ai-handoff-selection.js";
import {
  attachExternalAgentCommandProjection,
  detachExternalAgentCommandProjection,
  rememberExternalAgentCommandsForPublish,
  externalAgentOptionsOf,
  rememberExternalAgentOptions,
  queueExternalAgentPublication,
} from "./external-agent-commands.js";

export const EXTERNAL_AGENT_HANDOFF_MAX_CHARS = AI_HANDOFF_DEFAULT_CHARS;
export const EXTERNAL_AGENT_HANDOFF_HEADER = AI_HANDOFF_HEADER;

/**
 * A menu re-selection of the agent already carrying out the task is not a new binding. It must not
 * restart an ACP process and lose its session; a port that names a different session/thread/server,
 * title or durable choice is a real replacement and does install a new generation (row 3096).
 */
function isSameAgentReselection(
  previous: ExternalAgentPort,
  port: ExternalAgentPort,
): boolean {
  if (previous.agentId !== port.agentId) return false;
  const before = previous.binding();
  const after = port.binding();
  if (after.acpSessionId || after.aguiThreadId || after.openCodeServerUrl || after.openCodeTarget) {
    return false;
  }
  if (after.cwd !== undefined && after.cwd !== before.cwd) return false;
  if (after.worktree && (
    after.worktree.path !== before.worktree?.path ||
    after.worktree.branch !== before.worktree?.branch ||
    after.worktree.baseCommit !== before.worktree?.baseCommit
  )) return false;
  if (before.title !== after.title) return false;
  if ((before.integration ?? before.agentId) !== (after.integration ?? after.agentId)) return false;
  return before.useWorktree === after.useWorktree;
}

/** Instances of one integration share a task only when their threads live in the same folder (rows 3066, 3067). */
function assertSameThreadHome(from: ExternalAgentBindingData, to: ExternalAgentBindingData): void {
  const sameIntegration = (from.integration ?? from.agentId) === (to.integration ?? to.agentId);
  if (!sameIntegration && from.agentId !== to.agentId) return;
  // A saved task without a recorded home remains compatible. Reusing its id cannot override a known home.
  if (from.accountHome === undefined || (sameIntegration && from.accountHome === to.accountHome)) return;
  throw new Error(
    `${to.title} keeps its threads in a different folder from ${from.title}, so this task cannot continue there. Pick an instance that uses the same configuration folder.`,
  );
}

export async function switchExternalAgent(
  this: AgentRuntimeInternal,
  port: ExternalAgentPort | undefined,
  options: { traceContext?: TraceContext; resume?: { coveredThroughMessageId: string } } = {},
): Promise<void> {
  const currentRole = this.externalAgent?.binding().executionRole;
  if ((currentRole === "text-only" || currentRole === "read-only") && port !== this.externalAgent) {
    throw new Error(
      currentRole === "read-only"
        ? "A read-only task cannot switch agents or models."
        : "A text-only participant cannot switch agents or models.",
    );
  }
  if (this.activeTurn) throw new Error("Stop the running turn before switching agents.");
  // A phone-local conversation is never handed to an external or CLI agent (row 1706).
  if (port && this.config.phoneControl?.localOnly) {
    throw new Error("This conversation used Phone control; it cannot be handed to an external agent.");
  }
  const previous = this.externalAgent;
  if (previous === port) return;
  // Work offline and the restricted profile apply to a switch (row 3230); a refusal binds nothing.
  if (port && previous?.agentId !== port.agentId) refuseAiEgressIfNotAllowed(this, port, previous);
  if (previous && port) assertSameThreadHome(previous.binding(), port.binding());
  if (previous && port && isSameAgentReselection(previous, port)) {
    // Keep the existing process and its session; the incoming equivalent port owns nothing.
    await port.close();
    return;
  }
  // A different port is a new binding even when it carries the same agent id: the previous
  // session's options, commands and callbacks must not survive a same-id replacement (row 3096).
  const trace = options.traceContext ?? this.rootTraceContext;
  if (this.sessionPersisted && this.sessionStore?.saveSessionEntry) {
    const data = port ? port.binding() : previous ? { ...previous.binding(), active: false as const } : undefined;
    if (data) {
      const now = Date.now();
      await this.sessionStore.saveSessionEntry({
        id: `${this.sessionId}:${EXTERNAL_AGENT_SESSION_ENTRY_TYPE}`,
        sessionID: this.sessionId,
        type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE,
        touchSession: false,
        time: { created: now, updated: now },
        data,
      });
    }
  }
  rememberPreviousAi(this, previous);
  detachExternalAgentCommandProjection(this);
  this.externalAgent = port;
  this.externalAgentBindingGeneration += 1;
  const bindingGeneration = this.externalAgentBindingGeneration;
  const commands = rememberExternalAgentCommandsForPublish(this, port);
  const reportedOptions = externalAgentOptionsOf(port);
  rememberExternalAgentOptions(this, reportedOptions);
  this.externalAgentHandoffPending = Boolean(port) && this.sessionPersisted;
  this.externalAgentResumeCovered = undefined;
  if (port && options.resume) {
    // Going back to an AI used earlier (row 3227): its own session resumes with only what changed since. A rollback or
    // fork that removed the last message it saw makes that session wrong for this branch, so it starts fresh instead.
    const visible = await activeMessageIds(this);
    if (visible.has(options.resume.coveredThroughMessageId)) {
      this.externalAgentResumeCovered = { coveredThroughMessageId: options.resume.coveredThroughMessageId };
    } else {
      await port.rollbackSession?.();
    }
  }
  // Orvlet's model history did not follow the external agent's turns: rebuild it from the store,
  // where those turns are ordinary messages of the task.
  if (!port && previous) {
    await rehydrateHistory(this);
    // MCP startup was skipped while the agent ran the task; the next Orvlet step starts it, and the
    // tool list is rebuilt with the servers' tools.
    this.cachedTools = null;
  }
  const binding = port?.binding();
  const payload: ExternalAgentChangedPayload = {
    externalAgent: binding
      ? {
          id: binding.agentId,
          ...(binding.executionRole ? { executionRole: binding.executionRole } : {}),
          title: binding.title,
          ...(binding.worktree ? { worktree: { path: binding.worktree.path, branch: binding.worktree.branch } } : {}),
          ...(binding.idleCompactionMode ? { idleCompactionMode: binding.idleCompactionMode } : {}),
          ...(binding.lastPromptAt ? { lastPromptAt: binding.lastPromptAt } : {}),
          ...(binding.lastTurnEndedAt ? { lastTurnEndedAt: binding.lastTurnEndedAt } : {}),
          ...(binding.compactionHandledForPromptAt
            ? { compactionHandledForPromptAt: binding.compactionHandledForPromptAt }
            : {}),
          bindingGeneration,
          commands,
          options: reportedOptions,
          selectedOptions: { ...binding.selectedOptions },
        }
      : null,
  };
  await previous?.close().catch((error: unknown) => {
    this.logger?.warn("Closing the previous external agent failed", {
      agentId: previous.agentId,
      error: error instanceof Error ? error.message : String(error),
      event: "external_agent.switch.close_failed",
      module: "core.runtime",
    });
  });
  await queueExternalAgentPublication(this, port, bindingGeneration, async () => {
    await this.appendEvent(this.createEvent(SessionEventType.ExternalAgentChanged, payload, trace), trace);
  });
  if (port) attachExternalAgentCommandProjection(this, port, bindingGeneration);

  await publishCurrentAi(this, trace);
  this.logger?.info("Task agent switched", {
    event: "external_agent.switched",
    from: previous?.agentId ?? "orvlet",
    to: port?.agentId ?? "orvlet",
    module: "core.runtime",
  });
}

/**
 * The hand-over text for a newly bound external agent, or undefined when there is nothing to hand
 * over (specs/external-agents.md, "What the hand-over contains"): the task's active branch (a rewind
 * or branch cut is honored as for Orvlet's own history), then the privacy filter's placeholders and
 * the shared secret redaction.
 */
export async function buildExternalAgentHandoff(runtime: AgentRuntimeInternal): Promise<string | undefined> {
  return (await buildAiHandoff(runtime)).text;
}

export interface AiHandoffPrivacyCounts {
  excludedPrivateMessages: number;
  redactedSecrets: number;
}

type AiHandoffOptions = { newMessageChars?: number; targetContextTokens?: number | null; budgetChars?: number };

/**
 * The budgeted selection handed to a newly bound AI, with the record of what was and was not carried
 * (specs/multi-ai-chat.md, row 3178): the task's active branch (a rewind or branch cut is honored as for
 * Orvlet's own history), the original request pinned, the newest whole messages that fit, command outcomes and
 * the partial work of failed turns, then the privacy filter's placeholders and the shared secret redaction.
 * `newMessageChars` is the user's new message, which is sent whole outside this budget.
 */
export async function buildAiHandoff(
  runtime: AgentRuntimeInternal,
  options: AiHandoffOptions = {},
): Promise<{ text: string | undefined; record: AiHandoffRecord }> {
  // Private shell messages are for the user only; the hand-over is model input.
  return selectProtectedHandoff(runtime, modelVisibleMessages(await readActiveMessages(runtime)), options);
}

/**
 * The hand-over for the next external prompt. `full` is the budgeted selection for a fresh session, with its
 * `record`. When the agent was re-bound to its own earlier session (`externalAgentResumeCovered`), `delta` holds
 * only the messages after the last one it saw, and `deltaCount` how many that is (row 3227).
 */
export async function buildExternalAgentResumeHandoff(
  runtime: AgentRuntimeInternal,
  options: AiHandoffOptions = {},
): Promise<{ full?: string; record: AiHandoffRecord; delta?: string; deltaCount: number; privacy: AiHandoffPrivacyCounts }> {
  const active = await readActiveMessages(runtime);
  const visible = modelVisibleMessages(active);
  const full = await selectProtectedHandoff(runtime, visible, options, true);
  const covered = runtime.externalAgentResumeCovered?.coveredThroughMessageId;
  const position = covered === undefined ? -1 : visible.findIndex((message) => String(message.info.id) === covered);
  const later = position >= 0 ? visible.slice(position + 1) : [];
  const delta =
    position >= 0
      ? (await selectProtectedHandoff(runtime, later, { ...options, header: EXTERNAL_AGENT_DELTA_HEADER })).text
      : undefined;
  return {
    ...(full.text === undefined ? {} : { full: full.text }),
    record: full.record,
    ...(delta === undefined ? {} : { delta }),
    deltaCount: later.length,
    privacy: { excludedPrivateMessages: active.length - visible.length, redactedSecrets: full.redactedSecrets },
  };
}

async function selectProtectedHandoff(
  runtime: AgentRuntimeInternal,
  messages: readonly MessageWithParts[],
  options: AiHandoffOptions & { header?: string },
  offerReader = false,
): Promise<{ text: string | undefined; record: AiHandoffRecord; redactedSecrets: number }> {
  const choose = (readTool: boolean) => selectAiHandoff(messages, {
    budgetChars: options.budgetChars ?? runtime.aiHandoffMaxChars?.() ?? runtime.config?.compact?.handoffMaxChars,
    ...(options.targetContextTokens !== undefined ? { targetContextTokens: options.targetContextTokens } : {}),
    ...(options.newMessageChars !== undefined ? { newMessageChars: options.newMessageChars } : {}),
    ...(options.header !== undefined ? { header: options.header } : {}),
    taskId: String(runtime.sessionId),
    readTool,
  });
  let selection = choose(false);
  // Row 3178: when history is left out, offer the receiving agent a read-only tool for exactly those messages (this
  // task only); the hint is worded only if the agent's connection will really carry it.
  if (offerReader && selection.omittedLines?.length && runtime.externalAgent?.offerHandoffTranscript) {
    const offered = await runtime.externalAgent
      .offerHandoffTranscript({
        taskId: String(runtime.sessionId),
        title: "Earlier messages of this task",
        messages: selection.omittedLines.map((line) => protectExternalAgentHandoff(String(runtime.sessionId), line, runtime.externalAgentHandoffPrivacy?.())),
      })
      .catch(() => false);
    if (offered) selection = choose(true);
  }
  const text =
    selection.text === undefined
      ? undefined
      : protectExternalAgentHandoff(String(runtime.sessionId), selection.text, runtime.externalAgentHandoffPrivacy?.());
  const markers = (value: string | undefined) => (value ? value.split(SECRET_REDACTION_MARKER).length - 1 : 0);
  return {
    text,
    record: selection.record,
    redactedSecrets: Math.max(0, markers(text) - markers(selection.text)),
  };
}

async function activeMessageIds(runtime: AgentRuntimeInternal): Promise<Set<string>> {
  const active = await readActiveMessages(runtime);
  return new Set(active.map((message) => String(message.info.id)));
}

async function readActiveMessages(runtime: AgentRuntimeInternal): Promise<MessageWithParts[]> {
  const store = runtime.sessionStore;
  if (!store) return [];
  let messages: MessageWithParts[] = [];
  let session: Awaited<ReturnType<typeof store.getSession>> | undefined;
  try {
    [session, messages] = await Promise.all([
      store.getSession(runtime.sessionId),
      store.messages({ sessionID: runtime.sessionId }),
    ]);
  } catch {
    return [];
  }
  return activeSessionMessages(messages, {
    branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: session?.revert?.createdMessageID,
    rewindKeptMessageIds: session?.revert?.keptMessageIDs,
    rewindTargetMessageId: session?.revert?.targetMessageID,
  });
}

/**
 * Privacy filter placeholders for every value the filter protected in this task (the in-memory
 * mapping), then — whenever a provider has the filter on — the filter's detectors with those
 * providers' categories and terms (the mapping is empty after a restart), then secret redaction.
 */
export function protectExternalAgentHandoff(
  sessionId: string,
  text: string,
  privacy?: PrivacyFilterDetectorOptions,
): string {
  let protectedText = text;
  for (const guard of privacyFilterEgressGuards()) {
    const result = guard.protect(sessionId, protectedText);
    if (result && typeof result.input === "string") protectedText = result.input;
  }
  if (privacy) protectedText = new PrivacyRedactionMap().mask(protectedText, privacy).text;
  return redactSecretText(protectedText);
}

export const EXTERNAL_AGENT_DELTA_HEADER =
  "Messages in this task since you were last active (messages after the last one you saw, for reference only):";

export function formatExternalAgentHandoff(
  messages: readonly MessageWithParts[],
  header?: string,
): string | undefined {
  return selectAiHandoff(messages, header === undefined ? {} : { header }).text;
}

async function rehydrateHistory(runtime: AgentRuntimeInternal): Promise<void> {
  const store = runtime.sessionStore;
  if (!store || !runtime.sessionPersisted) return;
  const session = await store.getSession(runtime.sessionId);
  const messages = await store.messages({ sessionID: runtime.sessionId });
  const history = new MessageHistoryImpl();
  await hydrateMessageHistoryFromSession({
    artifactStore: runtime.artifactStore,
    branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
    history,
    messages,
    rewindCreatedMessageId: session?.revert?.createdMessageID,
    rewindKeptMessageIds: session?.revert?.keptMessageIDs,
    rewindTargetMessageId: session?.revert?.targetMessageID,
  });
  runtime.messageHistory = history;
}
