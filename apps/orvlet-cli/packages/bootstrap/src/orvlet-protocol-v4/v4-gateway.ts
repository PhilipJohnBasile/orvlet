import { AttachmentUploadRegistry } from "./attachment-upload-registry.js";
import { ColdSessionResumeCoordinator } from "./cold-session-resume.js";
import { CommandInbox } from "./command-inbox.js";
import { ConversationTopicPublisher } from "./conversation-topic-publisher.js";
import { SessionsIndexFanoutThrottle } from "./sessions-index-fanout-throttle.js";
import { SessionsIndexPublisherRegistry } from "./sessions-index-publisher-registry.js";
import type { V4GatewayHost } from "./v4-gateway-leaf-host-contract.js";
import type {
  BinaryReadCacheEntry,
  ConversationV4GatewayOptions,
  FlushState,
  HydrationBuffer,
  ProjectionEventCommitWaiter,
  RawSequenceState,
} from "./v4-gateway-leaf-types.js";
import { defaultLogEpoch, rowTargetActionForCommand } from "./v4-gateway-leaf-wire-helpers.js";
import { ConversationV4GatewayWireReservationsMethods } from "./v4-gateway-leaf-wire-reservations.js";
import { WorkspaceConfigPublisher } from "./workspace-config-publisher.js";
import { type CommandEnvelope, type ConversationRowTarget, PROTOCOL_V4_LIMITS } from "@orvlet/shared/orvlet-protocol-v4";


export class ConversationV4Gateway extends ConversationV4GatewayWireReservationsMethods {
  protected override readonly publishers = new Map<string, ConversationTopicPublisher>();
  /** sessions-index: workspaceId → List of publisher (and conversation Independence, Independence seq/logEpoch). */
  protected override readonly indexPublishers = new SessionsIndexPublisherRegistry();
  /** workspace-config: workspaceId → Configuration of catalogue publisher (conflated The total replacement). */
  protected override readonly configPublishers = new Map<string, WorkspaceConfigPublisher>();
  /** Finished for the first time hydration of session (Avoid recurring reconstruction / Double and see hydratePublisher). */
  protected override readonly hydratedSessions = new Set<string>();
  /** first hydration by session Single flight; parallel flight pane Sharing the same reconstruction results. */
  protected override readonly hydrationInFlight = new Map<string, Promise<ConversationTopicPublisher>>();
  /** cold activation to hydration of READY water level; only blocked during this recovery command/query. */
  protected override readonly readyFlights = new Map<string, Promise<ConversationTopicPublisher>>();
  /** load await inside the window raw accepted events; After rebuilding cursor/eventId to replace. */
  protected override readonly hydrationBuffers = new Map<string, HydrationBuffer>();
  /** transcript Synthesis of sequence and runtime raw Between the series per-session The single shooting. */
  protected override readonly rawSequenceStates = new Map<string, RawSequenceState>();
  /** connection-independent; command admission and transport subscription The life cycle is dissolved. */
  protected override readonly projectionEventCommitWaiters = new Map<
    string,
    Map<string, Set<ProjectionEventCommitWaiter>>
  >();
  /** No independence bootstrap record, But by Father runtime Continuous transmission raw events of live child. */
  protected override readonly detachedLiveSessions = new Set<string>();
  /**
   * detached subagent child The Father record Time and end time. child No own record, publisher Only with Dad record to release,
   * or in turn Ended and no subscribers, more than grace After low frequency tick Release; otherwise it will remain until the process leaves.
   */
  protected override readonly detachedChildParent = new Map<string, string>();
  protected override readonly detachedChildrenByParent = new Map<string, Set<string>>();
  protected override readonly detachedTerminalAt = new Map<string, number>();
  /** Cold Recovery Coordinator (Today) activation Single flight + The error type). */
  protected override readonly coldResume: ColdSessionResumeCoordinator;
  /** Subscribe to → flush The condition ( publisher Not a fixing timer inside, the switch to the network gate). */
  protected override readonly flushStates = new Map<string, FlushState>();
  /** ACK/outbox not yet admission of control reservation Prohibited by online flush Send them first. */
  protected override readonly controlReservations = new WeakSet<object>();
  /** transport high-water pause Only by trusted connectionId Separation, not change ingest/publisher The real value. */
  protected override readonly pausedConnections = new Set<string>();
  /** A cross-border cycle triggers only once runtime stop; The final event is dismissed after arrival. */
  protected override readonly projectionFaultedSessions = new Set<string>();
  protected override readonly inbox: CommandInbox;
  protected override readonly attachmentUploads: AttachmentUploadRegistry;
  protected override readonly binaryReadCache = new Map<string, BinaryReadCacheEntry>();
  protected override binaryReadCacheBytes = 0;
  /** Throttle for the tasks-index fan-out of workflow progress events (specs/dynamic-workflows.md). */
  protected override readonly indexFanoutThrottle = new SessionsIndexFanoutThrottle({
    publish: (sessionId) => this.publishCurrentSummaryToIndex(sessionId),
  });
  protected override readonly attachmentPruneTimer: ReturnType<typeof setInterval>;
  protected override readonly now: () => number;
  protected override readonly createLogEpoch: (sessionId: string) => string;
  protected override disposed = false;

  constructor(
    protected readonly host: V4GatewayHost,
    options: ConversationV4GatewayOptions = {},
  ) {
    super();
    this.now = options.now ?? Date.now;
    this.createLogEpoch = options.createLogEpoch ?? defaultLogEpoch;
    this.coldResume = new ColdSessionResumeCoordinator(host);
    this.inbox = new CommandInbox({
      getRevision: (sessionId) => {
        if (!this.host.sessionExists(sessionId)) return null;
        // The session is known, but no incident yet → The project is not built revision considered as 0 (draft The starting point).
        return this.publishers.get(sessionId)?.getSnapshot().revision ?? 0;
      },
      getLogEpoch: (sessionId) => this.publishers.get(sessionId)?.getSnapshot().logEpoch ?? null,
      validateRowTarget: (envelope) => {
        const action = rowTargetActionForCommand(envelope.type);
        if (!action || envelope.sessionId === null) return { verdict: "allow" };
        const target = (envelope.payload as { target?: ConversationRowTarget }).target;
        if (!target) return { verdict: "reject", reasonCode: "proto.invalidPayload" };
        const resolution = this.publishers
          .get(envelope.sessionId)
          ?.resolveRowActionTarget(target, action);
        if (!resolution) return { verdict: "stale", reasonCode: "proto.staleTarget" };
        if (resolution.ok) return { verdict: "allow" };
        return resolution.status === "stale"
          ? { verdict: "stale", reasonCode: resolution.reasonCode }
          : { verdict: "reject", reasonCode: resolution.reasonCode };
      },
      lookupScheduledCommand: (key) => this.host.lookupScheduledCommand?.(key) ?? null,
      lookupTranscriptCommand: (key) => this.host.lookupTranscriptCommand?.(key) ?? null,
      lookupTimelineCommand: (key) => this.host.lookupTimelineCommand?.(key) ?? null,
      lookupChildCommand: (key) => this.host.lookupChildCommand?.(key) ?? null,
      lookupDiscardedCommand: (key) => this.host.lookupDiscardedCommand?.(key) ?? null,
      ...(this.host.admitRun ? { admitRun: (envelope: CommandEnvelope) => this.host.admitRun!(envelope) } : {}),
      ...(this.host.claimUnstartedRunRetry
        ? { claimUnstartedRunRetry: (retry) => this.host.claimUnstartedRunRetry!(retry) }
        : {}),
      now: this.now,
    });
    this.attachmentUploads = new AttachmentUploadRegistry({
      now: this.now,
      putSessionAttachment: async (sessionId, input) => {
        if (!this.host.putSessionAttachment) {
          throw new Error("fault.attachment.putUnsupported");
        }
        return this.host.putSessionAttachment(sessionId, input);
      },
    });
    this.attachmentPruneTimer = setInterval(
      () => this.attachmentUploads.pruneExpired(),
      Math.min(30_000, PROTOCOL_V4_LIMITS.attachmentUploadTtlMs),
    );
    (
      this.attachmentPruneTimer as ReturnType<typeof setInterval> & { unref?: () => void }
    ).unref?.();
  }


}

export type { V4GatewayHost } from "./v4-gateway-leaf-host-contract.js";

export { V4CommandNotImplementedError } from "./v4-gateway-leaf-errors.js";

export { V4CommandNoopError } from "./v4-gateway-leaf-errors.js";
