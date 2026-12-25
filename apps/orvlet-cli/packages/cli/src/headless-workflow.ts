import {
  SessionEventType,
  type DynamicWorkflowRunProgressPayload,
  type SessionEvent,
} from "@orvlet/contracts";
import { createDenyPermissionBroker } from "@orvlet/core";
import type { GlobalOptions } from "@orvlet/shared-types";
import type { OrvletAppOptions } from "@orvlet/bootstrap";
import type { CliPermissionMode } from "./cli-types.js";
import { readRuntimeFunction } from "./runtime-event-subscriber.js";

/**
 * The permission broker of every headless run (`orvlet -p`, `--target`, `orvlet exec`;
 * specs/headless-cli.md): anything that would ask the user is denied, and the model sees the denial
 * as the tool result. Nothing is approved on the user's behalf, CreateWorkflow and AmendWorkflow
 * included (their `alwaysAsk` gate applies in every mode, so a headless run can never start or amend
 * a workflow). The PermissionRequest hook still runs before the broker (`permission-flow.ts`), and
 * permission events are emitted as usual.
 *
 * With an explicit `--mode yolo` the broker says that the person chose Full access for this run, so
 * tools that Full access allows run; what still asks is denied.
 *
 * Until wave 8, `-p` used a broker that approved CreateWorkflow and AmendWorkflow; the owner decided
 * `-p` must be as strict as `exec`.
 */
export const createHeadlessPermissionBroker = (
  mode?: CliPermissionMode,
): NonNullable<OrvletAppOptions["permissionBroker"]> => createDenyPermissionBroker({ fullAccessChosen: mode === "yolo" });

/**
 * stream-json by R dwf Progress to `type`.
 *
 * intentionally**No**entered `orvletSessionEventTypeSchema`(`shared/src/orvlet-protocol/index.ts`):
 * It is a closed collection `z.enum` and feed them `orvletSessionEventSchema` of discriminated union, The value is equal to the
 * v3 app-server An event that it never announces on the type. stream-json is CLI The private output format
 * Without agreement strict schema and restrictions.
 */
const WORKFLOW_RUN_PROGRESS_STREAM_TYPE = "workflow.run.progress";

/**
 * A line of type dwf Progress NDJSON. The cover field and `mapSessionEvent` The same group (the same group) key, the same
 * `String()`/`getTime()` Normalized), so the reader does not need to change a set of cover interpretation rules for this practice;
 * `payload` is contracts bounded payload**as originally**, Not re-forming the field name.
 */
interface WorkflowRunProgressStreamLine {
  type: typeof WORKFLOW_RUN_PROGRESS_STREAM_TYPE;
  eventId: string;
  sessionId: string;
  seq: number;
  timestamp: number;
  traceId: string;
  payload: DynamicWorkflowRunProgressPayload;
}

/** This session is dwf The progress? stream-json and stderr Progress to share this judgment. */
const isDynamicWorkflowRunProgressEvent = (event: SessionEvent): boolean =>
  event.type === SessionEventType.DynamicWorkflowRunProgress;

const progressPayloadOf = (event: SessionEvent): DynamicWorkflowRunProgressPayload =>
  event.payload as DynamicWorkflowRunProgressPayload;

/**
 * dwf Progress events → Type of NDJSON and yeah.
 *
 * Replacement of today’s naked:`mapSessionEventType` of default Put this type into catch-all
 * `session.updated`(`session-mapper.ts`), So the stream-json The consumer receives a line
 * “There’s something that’s changed” is the same name, but it’s brought
 * run the internal load — no distinction, nor can only subscribe to it.
 *
 * Note dwf The incident is**The Round**The (`turnId` It is not in the cover, therefore
 * `turnId`: Write a permanent undefined The key only makes the reader think it is sometimes worth it.
 */
const mapWorkflowRunProgressStreamLine = (event: SessionEvent): WorkflowRunProgressStreamLine => ({
  type: WORKFLOW_RUN_PROGRESS_STREAM_TYPE,
  eventId: String(event.id),
  sessionId: String(event.sessionId),
  seq: event.sequenceNumber,
  timestamp: event.timestamp.getTime(),
  traceId: String(event.traceId),
  payload: progressPayloadOf(event),
});

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const instanceLabel = (payload: Record<string, unknown>): string | undefined => {
  const instance = asRecord(payload.instance);
  const siteId = instance.siteId;
  if (typeof siteId !== "string") return undefined;
  const ordinal = instance.ordinal;
  return typeof ordinal === "number" ? `${siteId}@${ordinal}` : siteId;
};

/**
 * Type of motor event**state of migration**The face (`text` Models stderr Just tell these + `log`).
 *
 * Words are from `toProtocolEvent` the contract comment (`bootstrap/src/app/dynamic-workflow-run-launch.ts`):
 * run-started / actor-created / node-queued / node-dispatched / node-repairing /
 * node-nudged / node-settled / usage-updated / log / run-settled.
 * `usage-updated` and `actor-created` Intended not to print: the first is pure number, the latter is not migratory.
 */
const describeProgress = (payload: DynamicWorkflowRunProgressPayload): string | undefined => {
  const inner = asRecord(payload.payload);
  switch (payload.eventType) {
    case "run-started":
      return "started";
    case "run-settled": {
      // The final word completed / errored / stopped;
      // stopped With the cause:`stopped/provider: …`.
      const rawStatus = typeof inner.status === "string" ? inner.status : "settled";
      const status =
        typeof inner.stopReason === "string" ? `${rawStatus}/${inner.stopReason}` : rawStatus;
      const error = asRecord(inner.error).message;
      return typeof error === "string" ? `${status}: ${error}` : status;
    }
    case "log":
      return typeof inner.message === "string" ? `log: ${inner.message}` : undefined;
    case "node-queued":
    case "node-dispatched":
    case "node-repairing":
    case "node-nudged": {
      const label = instanceLabel(inner);
      return label ? `${payload.eventType.slice("node-".length)} ${label}` : undefined;
    }
    case "node-settled": {
      const label = instanceLabel(inner);
      const outcome = typeof inner.outcome === "string" ? inner.outcome : "settled";
      return label ? `settled ${label} (${outcome})` : undefined;
    }
    default:
      return undefined;
  }
};

/**
 * Migration belongs to**must beat**faced . run start and settlement are the two endpoints of this progress stream; throttling must not drop either
 * — otherwise `text` the pattern may not touch a word throughout the
 * waiting period, and then suddenly print the final answer.
 * `log` The script is written by the author (`log()` facade), The same is not flowing: its frequency is determined by the script,
 * The author wrote it to be seen.
 */
const isUnthrottledProgress = (eventType: string): boolean =>
  eventType === "run-started" || eventType === "run-settled" || eventType === "log";

interface WorkflowProgressReporterInput {
  /** Progress is written stderr — stdout the result (`text` the model is
   * stderr the short progress). */
  write: (line: string) => void;
  /** Injection of the clock, so that the flow can be reduced without sleep. */
  now?: () => number;
  /** the minimum interval of nodal position migration;`log` and run The end point is not bound by it. */
  throttleMs?: number;
}

/** The default flow interval for the nod position migration. one 100 The nodes run The deal 5×100 The incident. */
const DEFAULT_WORKFLOW_PROGRESS_THROTTLE_MS = 400;

/**
 * `--output-format text` below stderr The progress printer.
 * Only recognize dwf Progress events, the remaining session events are directly ignored (no side effects upon return).
 */
const createWorkflowProgressReporter = (
  input: WorkflowProgressReporterInput,
): ((event: SessionEvent) => void) => {
  const now = input.now ?? Date.now;
  const throttleMs = input.throttleMs ?? DEFAULT_WORKFLOW_PROGRESS_THROTTLE_MS;
  let lastThrottledAt: number | undefined;
  return (event) => {
    if (!isDynamicWorkflowRunProgressEvent(event)) return;
    const payload = progressPayloadOf(event);
    const description = describeProgress(payload);
    if (description === undefined) return;
    if (!isUnthrottledProgress(payload.eventType)) {
      const at = now();
      if (lastThrottledAt !== undefined && at - lastThrottledAt < throttleMs) return;
      lastThrottledAt = at;
    }
    input.write(`workflow ${payload.runId}: ${description}\n`);
  };
};

interface HeadlessWriteStream {
  write: (chunk: string) => unknown;
}

interface HeadlessSessionObserverInput {
  options: Pick<GlobalOptions, "json" | "outputFormat">;
  stderr: HeadlessWriteStream;
  stdout: HeadlessWriteStream;
  /** only `--output-format stream-json` The absence is not writing NDJSON. */
  mapSessionEvent?: (event: SessionEvent) => unknown;
}

interface HeadlessSessionObserver {
  /** The only session consumer **a** sink on — two of sink each writing
   * is repeated. */
  observe: (event: SessionEvent) => void;
  /**
   * have observed dwf This is “ waiting for the settlement”**The narrow trigger**Judgment: No dwf Operation of Activity
   * One time without waiting, the behavior is the same as the bits before the change.
   */
  hasWorkflowActivity: () => boolean;
  /**
   * Start recording the text round. must be in `submitPrompt` After returning**synchronous**Calling: The first moment await
   * There is no event between which can be intertwined, so the first event of the notification drive cycle will not be missing.
   * `excludeTurnId` it was the first round id — the text has been made by
   * `submitPrompt` the return value is given,
   * If it is `turn_complete` arrives late; rely on this id Stop the repeated counting.
   */
  beginWaitPhase: (excludeTurnId?: string) => void;
  /** In the waiting period, the text of each round is completed, according to the arrival order. */
  waitPhaseTurnResponses: () => readonly string[];
}

/**
 * headless session-event observer: centralize output-format behavior and the information needed while waiting.
 *
 * Three forms of work:
 *   stream-json → Each incident is one NDJSON to stdout, dwf Progress in the line; stderr Not to repeat.
 *   text        → only dwf progress, and only to stderr (stdout It is the result).
 *   json        → Not to write any event (the contract is"Just one object").
 *
 * Three formats **all of** to observe the incident — even though json a
 * word is not striking, waiting is still on here dwf provoking judgment
 * So this function always returns to an observer, no longer returns undefined.
 */
export const createHeadlessSessionObserver = (
  input: HeadlessSessionObserverInput,
): HeadlessSessionObserver => {
  const { mapSessionEvent, options, stderr, stdout } = input;
  const writeStreamEvent = mapSessionEvent
    ? (event: SessionEvent) => {
        // One event per line, written as it happens. Deliberately not formatJson:
        // that pretty-prints with an indent, which would spread a single event
        // over several lines and break every line-oriented reader downstream.
        //
        // dwf Progress in the line: mapSessionEvent of default It will put it into catch-all
        // `session.updated`(session-mapper.ts), The reader can not, nor can
        // Only subscribe to it.
        const line = isDynamicWorkflowRunProgressEvent(event)
          ? mapWorkflowRunProgressStreamLine(event)
          : mapSessionEvent(event);
        stdout.write(`${JSON.stringify(line)}\n`);
      }
    : undefined;
  const reportProgress =
    mapSessionEvent === undefined && wantsWorkflowProgress(options)
      ? createWorkflowProgressReporter({ write: (line) => void stderr.write(line) })
      : undefined;

  let workflowActivity = false;
  let waiting = false;
  let excludedTurnId: string | undefined;
  const turnResponses: string[] = [];

  return {
    hasWorkflowActivity: () => workflowActivity,
    beginWaitPhase: (excludeTurnId) => {
      waiting = true;
      excludedTurnId = excludeTurnId;
    },
    waitPhaseTurnResponses: () => turnResponses,
    observe: (event) => {
      writeStreamEvent?.(event);
      reportProgress?.(event);
      if (isWorkflowActivityEvent(event)) workflowActivity = true;
      if (!waiting || event.type !== SessionEventType.TurnComplete) return;
      // The first round of text comes from submitPrompt The return value; it turn_complete If it is late, the number will be repeated.
      if (event.turnId !== undefined && String(event.turnId) === excludedTurnId) return;
      const response = (event.payload as { response?: unknown }).response;
      if (typeof response === "string" && response.trim().length > 0) turnResponses.push(response);
    },
  };
};

/**
 * This proves that the process is dwf The activity?
 *
 * Two evidences, not one: the progress event is the most direct evidence, but it’s append It is an abnormal, theoretically may be late
 * The round is arriving sink.`BackgroundTaskStarted` And in tool executor emit synchronously when registering the background task,
 * **inevitably** falling within the start of it — so it’s earlier and
 * harder evidence; both are taken, triggering only one.
 */
const isWorkflowActivityEvent = (event: SessionEvent): boolean => {
  if (isDynamicWorkflowRunProgressEvent(event)) return true;
  return (
    event.type === SessionEventType.BackgroundTaskStarted &&
    (event.payload as { taskKind?: unknown }).taskKind === "workflow"
  );
};

/** Runtime the two busy authority facts: the narrow interface rather
 * than the whole AgentRuntime — just wait to read these two bullets. */
interface HeadlessWorkflowRuntimeFacts {
  hasActiveOrQueuedTurnWork: () => boolean;
  hasRunningBackgroundTasks: () => boolean;
}

/** The waiting period is a minute-level, the spending of this particle can be ignored, and it determines the response rate of the retreat. */
const HEADLESS_WORKFLOW_POLL_INTERVAL_MS = 100;

/**
 * Waiting for flying workflow run The settlement **+ Finished the notification drive round**.
 *
 * Why the two bullets are enough to turn (no competition window, this is the key argument of this mechanism): the background task turns to the end
 * (`background-tasks.ts` of `updateRuntimeBackgroundTask`)With the notification order
 * (`runtime-command-queue.ts`, by `maybeEnqueueBackgroundTaskNotification` →
 * `enqueueBackgroundTaskNotification` → `enqueueRuntimeCommand`)between**No one await**,
 * while `drainRuntimeCommandQueue` Also the first await Before you take `runtimeCommandDrainActive` to be true.
 * The task is no longer running"“The round of work has been pending"Turn within the same synchronic block, the query cannot fall in the middle.
 *
 * The word intentionally**The width dwf**: The coexisting background Bash/subagent The tasks will also be waiting. their notification cycles and workflows
 * The same group is mixed on the same line, separated and so on is no meaning**to provoke**(`hasWorkflowActivity`),
 * Therefore no dwf The operation of the activity is completely uninterrupted.
 *
 * No time, no time env The way to control is Cancel and Ctrl-C, The latter was a orphan
 * the run recorded `stopped(interrupted)`(The failure code `Interrupted`, can resume). signal once abort Return immediately and never smell the signal.
 */
export const waitForHeadlessWorkflowSettle = async (input: {
  intervalMs?: number;
  runtime: HeadlessWorkflowRuntimeFacts;
  signal: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> => {
  const intervalMs = input.intervalMs ?? HEADLESS_WORKFLOW_POLL_INTERVAL_MS;
  const sleep =
    input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  while (!input.signal.aborted) {
    if (!input.runtime.hasRunningBackgroundTasks() && !input.runtime.hasActiveOrQueuedTurnWork()) {
      return;
    }
    await sleep(intervalMs);
  }
};

/**
 * This is app of runtime can provide busy is the fact?
 *
 * Motivation for dynamic reading `runtime-event-subscriber.ts` of `readRuntimeFunction`(The same
 * `RunDependencies.createOrvletApp` Injection of the limit).
 *
 * **No silence down**: not getting busy the truth is not waiting — "this
 * host has no capacity" the honest answer,
 * Not to pretend to wait.
 */
export const readHeadlessRuntimeFacts = (
  runtime: unknown,
): HeadlessWorkflowRuntimeFacts | undefined => {
  const turnWork = readRuntimeFunction(runtime, "hasActiveOrQueuedTurnWork");
  const backgroundTasks = readRuntimeFunction(runtime, "hasRunningBackgroundTasks");
  if (!turnWork || !backgroundTasks) return undefined;
  return {
    hasActiveOrQueuedTurnWork: () => turnWork.call(runtime) === true,
    hasRunningBackgroundTasks: () => backgroundTasks.call(runtime) === true,
  };
};

/**
 * whether this run should occur in stderr Fighting workflow The progress?
 *
 * only `text` There is this location:`json` The contract is just an object`stream-json` We have made every progress
 * Formed to stdout The above line. missing (no) --output-format, none --json)It is text, So it also strikes.
 */
const wantsWorkflowProgress = (options: Pick<GlobalOptions, "json" | "outputFormat">): boolean =>
  options.outputFormat === undefined ? !options.json : options.outputFormat === "text";
