/**
 * Pure logic for the workflow run detail page: cancel availability, result/failure panel decisions, and event logs.
 *
 * It is kept separate because the detail page's rules are hard to test, and it does not need to render a React Flow component —
 * it only places the result DOM at the top.
 */
import {
  readWorkflowRunStopReason,
  type WorkflowRunStopReason,
} from "@/components/workflow-graph/run-status-presentation.js";
import type { WorkflowRunActor, WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import { workflowRunConcurrencyEventLine } from "@/app-shell/workflowRunThrottle.js";

/** Unknown events: the event log is never fully written into the DOM. */
const UNKNOWN_PAYLOAD_MAX_LENGTH = 200;

/**
 * Cancel is only available when `running`.
 *
 * Cancellation reuses the existing v4 `cancelBackgroundWork {workId: runId}`(a single entry point, with no separate cancel RPC);
 * a completed task is a noop — the button is disabled in the terminal state so we never present a control that does nothing.
 * A run absent from the 8-run projection (evicted or not yet projected during cold start) is also non-cancellable:
 * its in-flight state is entirely unknown.
 */
export function isWorkflowRunCancellable(run: WorkflowRunState | undefined): boolean {
  return run?.status === "running";
}

/**
 * Resume availability. **Single source of truth**: the projected run's `resumable` state — the resume gate
 * loaded by the CLI on `run-settled` — and we use the same wording (keeping the same chain of custody; the UI never
 * derives it from status + failureCode itself, or the two would diverge: the button is lit but the command is rejected).
 *
 * A run missing from the 8-run projection cannot be resumed: better to omit a button than present a control that will be rejected.
 */
export function isWorkflowRunResumable(run: WorkflowRunState | undefined): boolean {
  return run?.resumable === true;
}

type WorkflowRunResultView =
  /** run not in the projection: there is no result to speak of. */
  | { kind: "absent" }
  /** pending / running: No result panel yet. */
  | { kind: "none" }
  /**
   * and completed. `preview` This phase is **absent** — the script only has `RunSettlement.artifact`; there is no longer
   * `run-settled` (it only carries status and error), and it is not in the journal, so completion only points to
   * the result wheel in the session, which never forms a result view. The schema field is kept, and it is filled in as shown.
   */
  | { kind: "completed"; preview?: string }
  /**
   * errored / stopped. `message` The projected fields are the
   * original (the schema is a single string); `stopReason` is present only when stopped, when the key is present.
   */
  | {
      kind: "error";
      status: "errored" | "stopped";
      stopReason?: WorkflowRunStopReason;
      message?: string;
    };

export function workflowRunResultView(run: WorkflowRunState | undefined): WorkflowRunResultView {
  if (!run) return { kind: "absent" };
  if (run.status === "errored" || run.status === "stopped") {
    const stopReason = readWorkflowRunStopReason(run);
    return {
      kind: "error",
      status: run.status,
      ...(stopReason === undefined ? {} : { stopReason }),
      ...(run.error ? { message: run.error } : {}),
    };
  }
  if (run.status === "completed") {
    return { kind: "completed", ...(run.resultPreview ? { preview: run.resultPreview } : {}) };
  }
  return { kind: "none" };
}

/** An entry in the event journal (= one of the v4 query results). */
export interface WorkflowRunEventItem {
  sequence: number;
  type: string;
  payload: Record<string, unknown>;
  truncated?: boolean;
}

export interface WorkflowRunEventLine {
  sequence: number;
  type: string;
  /** The main label is localized. */
  label: string;
  /** Identity and data (site instances, actor name, raw log text, raw error text); no localization is required. */
  detail?: string;
  /** failed/canceled color; the rest default (no new visual vocabulary is added except the four-value vocabulary table in the overview). */
  tone: "default" | "failed";
  truncated?: boolean;
}

type FormatMessage = (descriptor: { id: string }, values?: Record<string, string>) => string;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `{siteId, ordinal}` → `site@ordinal` (similar to the engine's `refToString`, easy to compare with the log). */
function refText(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const { siteId, ordinal } = value;
  if (typeof siteId !== "string" || siteId.length === 0) return undefined;
  return typeof ordinal === "number" ? `${siteId}@${ordinal}` : siteId;
}

/** Returns non-empty string or undefined (so joinDetail omits empty separators). */
function nonEmptyText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function errorMessage(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return typeof value.message === "string" && value.message.length > 0 ? value.message : undefined;
}

function joinDetail(...parts: (string | undefined)[]): string | undefined {
  const kept = parts.filter((part): part is string => part !== undefined && part.length > 0);
  return kept.length > 0 ? kept.join(" · ") : undefined;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * One in the event journal report The purpose**The short summary**(not Results The entire area is viewed).
 *
 * It is intentionally pressed here in a line: the event log is a wide line one, a lot of lines JSON It will keep the journal open to the second
 * Product View. full form ( string as originally / object pretty JSON)by CLI The side is well placed
 * `workflowRuns.reports[].preview` to the up, Results The area rendering is that.
 */
function reportItemSummary(item: unknown): string | undefined {
  if (item === undefined) return undefined;
  if (typeof item === "string") {
    return item.length > 0 ? truncate(item, UNKNOWN_PAYLOAD_MAX_LENGTH) : undefined;
  }
  try {
    const serialized = JSON.stringify(item);
    return serialized === undefined ? undefined : truncate(serialized, UNKNOWN_PAYLOAD_MAX_LENGTH);
  } catch {
    // The load is already CLI Standards are possible JSON The form of sequencing; it is not possible to hang a whole page of the log here.
    return undefined;
  }
}

/** Unknown types of clothes: type + Cut off JSON. Not to fall down, nor to pretend to know it. */
function unknownDetail(payload: Record<string, unknown>): string | undefined {
  let serialized: string;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    // The load is already CLI Standards are possible JSON The form of sequentialization; it is not possible to reach here and not allow a line of logs to hang the panel.
    return undefined;
  }
  if (serialized === undefined || serialized === "{}") return undefined;
  return truncate(serialized, UNKNOWN_PAYLOAD_MAX_LENGTH);
}

const EVENT_KEY_PREFIX = "chat.toolCall.workflow.run.event.";

/**
 * The engine incident → can read one line.
 *
 * The wordboard is**The engine is actually issued**Type of writing: run-started / actor-created / node-queued /
 * node-dispatched / node-repairing / node-nudged / node-settled / usage-updated / log /
 * import-cache-closed / report / escalation-raised / escalation-resolved / run-settled, and adapted
 * node-waiting / node-executing / concurrency-changed (default The branch is first assigned to the co-mode). the second two are driver in implementation ask
 * The boundary is issued (the engine core does not perceive upgrades), but it is going on the two routes completely the same, so here with the rest of the family.
 * `payload` The object of the incident is removed `type` The rest of the field ( run service The filming contract,
 * So here the reading method is the field name of the engine, not the second re-form.
 *
 * Each branch makes a defensive reading on the shape: the load is over-bordered, the deep fields may be cut off,
 * And an unreadable event can never hang the entire record of events.
 */
export function workflowRunEventLines(
  events: readonly WorkflowRunEventItem[],
  formatMessage: FormatMessage,
): WorkflowRunEventLine[] {
  return events.map((event) => {
    const { payload } = event;
    const base = {
      sequence: event.sequence,
      type: event.type,
      ...(event.truncated ? { truncated: event.truncated as true } : {}),
    };
    const key = (suffix: string) => ({ id: `${EVENT_KEY_PREFIX}${suffix}` });

    switch (event.type) {
      case "run-started":
        // caps Do not enter this line: the combination is not operable information.
        return { ...base, label: formatMessage(key("runStarted")), tone: "default" };

      case "actor-created": {
        const name = typeof payload.name === "string" ? payload.name : undefined;
        return {
          ...base,
          label: formatMessage(key("actorCreated")),
          ...(joinDetail(name, refText(payload.actor)) === undefined
            ? {}
            : { detail: joinDetail(name, refText(payload.actor))! }),
          tone: "default",
        };
      }

      case "node-queued": {
        const kind = typeof payload.kind === "string" ? payload.kind : undefined;
        const detail = joinDetail(refText(payload.instance), kind);
        return {
          ...base,
          label: formatMessage(key("nodeQueued")),
          ...(detail === undefined ? {} : { detail }),
          tone: "default",
        };
      }

      case "node-dispatched":
      case "node-nudged": {
        const detail = refText(payload.instance);
        return {
          ...base,
          label: formatMessage(key(event.type === "node-nudged" ? "nodeNudged" : "nodeDispatched")),
          ...(detail === undefined ? {} : { detail }),
          tone: "default",
        };
      }

      case "node-repairing": {
        const attempt = typeof payload.attempt === "number" ? String(payload.attempt) : "?";
        const detail = refText(payload.instance);
        return {
          ...base,
          label: formatMessage(key("nodeRepairing"), { attempt }),
          ...(detail === undefined ? {} : { detail }),
          tone: "default",
        };
      }

      case "node-settled": {
        const outcome =
          payload.outcome === "ok" ||
          payload.outcome === "failed" ||
          payload.outcome === "cancelled"
            ? payload.outcome
            : undefined;
        const outcomeLabel = outcome
          ? formatMessage({ id: `chat.toolCall.workflow.run.outcome.${outcome}` })
          : "";
        const detail = joinDetail(refText(payload.instance), errorMessage(payload.error));
        return {
          ...base,
          label: formatMessage(key(payload.cached === true ? "nodeSettledCached" : "nodeSettled"), {
            outcome: outcomeLabel,
          }),
          ...(detail === undefined ? {} : { detail }),
          // Highlight failure tone for failed or cancelled outcomes.
          tone: outcome === "failed" || outcome === "cancelled" ? "failed" : "default",
        };
      }

      case "usage-updated": {
        // The event directly carries the total amount spent; the authority value is on the use line of the state head.
        const spentTokens =
          typeof payload.spentTokens === "number" ? payload.spentTokens : undefined;
        return {
          ...base,
          label: formatMessage(key("usageUpdated")),
          ...(spentTokens === undefined
            ? {}
            : { detail: `${spentTokens.toLocaleString()} tokens` }),
          tone: "default",
        };
      }

      case "log": {
        const message = typeof payload.message === "string" ? payload.message : undefined;
        return {
          ...base,
          label: formatMessage(key("log")),
          ...(message === undefined ? {} : { detail: message }),
          tone: "default",
        };
      }

      /** The control flow passed one `phase("…")` Mark: Give the name and the number of entries (re-exporting still uses this format). */
      case "import-cache-closed": {
        // Import cache barrier: records which participant closed the import cache barrier.
        // Detail includes participant name and instance reference.
        const actorName = typeof payload.actorName === "string" ? payload.actorName : undefined;
        const detail = joinDetail(actorName, refText(payload.instance));
        return {
          ...base,
          label: formatMessage(key("importCacheClosed")),
          ...(detail === undefined ? {} : { detail }),
          tone: "default",
        };
      }

      case "phase-entered": {
        const name = typeof payload.name === "string" ? payload.name : undefined;
        const ordinal = typeof payload.ordinal === "number" ? payload.ordinal : 1;
        return {
          ...base,
          label: formatMessage(key("phaseEntered")),
          ...(name === undefined ? {} : { detail: ordinal >= 2 ? `${name} · ${ordinal}` : name }),
          tone: "default",
        };
      }

      /**
       * report and log All of fire-and-forget, but report **There is site Identity**(`report#N@k` entered journal),
       * This is the case of the article. The original article is another
       * home site (results: the full preview of the area), here is only a
       * short summary — the responsibility of the event journal is "when
       * and what the engine is", not the second product view.
       */
      case "report": {
        const detail = joinDetail(refText(payload.instance), reportItemSummary(payload.item));
        return {
          ...base,
          label: formatMessage(key("report")),
          ...(detail === undefined ? {} : { detail }),
          tone: "default",
        };
      }

      /**
       * Escalation question: subagent escalated a question upward to the orchestrator.
       * Execution pauses until the question is answered; the qid links to the subsequent response.
       *
       * Both sides are keyed by qid. In the timeline log, this links the escalation event
       * to its eventual resolution.
       */
      case "escalation-raised": {
        const question = typeof payload.question === "string" ? payload.question : undefined;
        // actor Anonymous absence (Anonymous absence) actor)Time back to the site example: this line is better to say `actor#1@1`, I cannot not say who.
        const actorName = typeof payload.actorName === "string" ? payload.actorName : undefined;
        const detail = joinDetail(
          nonEmptyText(payload.qid),
          actorName ?? refText(payload.actor),
          question === undefined ? undefined : truncate(question, UNKNOWN_PAYLOAD_MAX_LENGTH),
        );
        return {
          ...base,
          label: formatMessage(key("escalationRaised")),
          ...(detail === undefined ? {} : { detail }),
          // Upgrading is not failure: actor No mistake, it is waiting for a answer. coloring leaves to those lines that are not really done.
          tone: "default",
        };
      }

      case "escalation-resolved": {
        const answer = typeof payload.answer === "string" ? payload.answer : undefined;
        const detail = joinDetail(
          nonEmptyText(payload.qid),
          answer === undefined ? undefined : truncate(answer, UNKNOWN_PAYLOAD_MAX_LENGTH),
        );
        return {
          ...base,
          label: formatMessage(key("escalationResolved")),
          ...(detail === undefined ? {} : { detail }),
          tone: "default",
        };
      }

      case "run-settled": {
        const status =
          typeof payload.status === "string" && payload.status.length > 0
            ? payload.status
            : undefined;
        const statusLabel = status
          ? formatMessage({ id: `chat.toolCall.workflow.run.status.${status}` })
          : "";
        const detail = errorMessage(payload.error);
        return {
          ...base,
          label: formatMessage(key("runSettled"), { status: statusLabel }),
          ...(detail === undefined ? {} : { detail }),
          tone: status === "errored" || status === "stopped" ? "failed" : "default",
        };
      }

      default: {
        // Three observations from the adjustment of events ( node-waiting / node-executing / concurrency-changed)
        // Living in the family workflowRunThrottle.ts (max-lines The door).
        const concurrencyLine = workflowRunConcurrencyEventLine(event, formatMessage);
        if (concurrencyLine !== undefined) return concurrencyLine;
        // For instance, the engine is committed to the upper-to-down compression `compaction`(v1 It will appear in the future,
        // There must still be an informative line, not a blank.
        const detail = unknownDetail(payload);
        return {
          ...base,
          label: formatMessage(key("unknown"), { type: event.type }),
          ...(detail === undefined ? {} : { detail }),
          tone: "default",
        };
      }
    }
  });
}

// ── Transcript The entrance: step The card → actor Examples──

/**
 * One can open actor The example.
 *
 * Subagent instance reference: `siteId` + `ordinal` identify the instance in the journal.
 * `sessionId` is the persistent session ID required by the read-only SessionPane.
 *
 * `sessionId` may be absent before the subagent session is provisioned.
 * Tab identity is keyed by (runId, siteId, ordinal).
 */
export interface WorkflowActorInstance {
  siteId: string;
  ordinal: number;
  name?: string;
  sessionId?: string;
  status: WorkflowRunActor["status"];
}

// ── Actor Not Opened Gate ──

/**
 * Three possible start states for an actor transcript tab relative to session existence.
 *
 * `unknown` is not an error; tabs are not garbage collected and runs may be evicted from memory.
 */
type WorkflowActorStartState = "notStarted" | "started" | "unknown";

/** Actor transcript tab slot reference: slot identity plus optional actorSessionId known at opening. */
interface WorkflowActorSlotRef {
  runId: string;
  siteId: string;
  ordinal: number;
  actorSessionId?: string;
}

/** Gate resolution: start state plus target sessionId to subscribe to. */
interface WorkflowActorGate {
  state: WorkflowActorStartState;
  sessionId?: string;
}

/**
 * Resolves whether a subagent actor session has been created and which session to subscribe to.
 *
 * Actor sessions are lazily provisioned when the subagent receives its first task.
 * Subscribing beforehand leads to sessionNotFound errors, so this gate prevents premature subscriptions.
 *
 * Once dispatched in the projection, the backing session is guaranteed to exist.
 *
 * Resolving by (runId, siteId, ordinal):
 * - If run is absent from live projection but tab has sessionId -> unknown, allow subscription.
 * - If run is absent and tab has no sessionId -> notStarted (display pending state).
 * - If actor has active nodes in projection -> started, use projected sessionId.
 * - Otherwise -> notStarted.
 */
export function workflowActorStartState(
  runs: readonly WorkflowRunState[] | undefined,
  slot: WorkflowActorSlotRef,
): WorkflowActorGate {
  const run = runs?.find((candidate) => candidate.runId === slot.runId);
  const actor = run?.actors.find(
    (candidate) => candidate.siteId === slot.siteId && candidate.ordinal === slot.ordinal,
  );
  const sessionId = actor?.sessionId ?? slot.actorSessionId;
  const withSession = sessionId === undefined ? {} : { sessionId };
  if (run === undefined || actor === undefined) {
    return { state: sessionId === undefined ? "notStarted" : "unknown", ...withSession };
  }
  // It belongs to `siteId` + `ordinal`(journal the key) comparison: the sequence number is wrong is another instance, and
  // world-read The nodes are both fields absent, so they never open the door to anyone.
  const started = run.nodes.some(
    (node) =>
      node.actorSiteId === actor.siteId &&
      node.actorOrdinal === actor.ordinal &&
      // `queued` is the only**No**Proves that session exists in a phase. Complement instead of listing dispatched/repairing/
      // nudged/settled, it is for the future to open new premises — and
      // `unknown` not to stop the same direction.
      node.phase !== "queued",
  );
  return { state: started ? "started" : "notStarted", ...withSession };
}
