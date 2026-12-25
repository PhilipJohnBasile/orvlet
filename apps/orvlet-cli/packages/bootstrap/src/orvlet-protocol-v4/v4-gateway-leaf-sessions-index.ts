import { SessionsIndexPublisher } from "./sessions-index-publisher.js";
import { ConversationV4GatewayEventIngestion2Methods } from "./v4-gateway-leaf-event-ingestion-2.js";
import type { V4SubscribeDispatchResult } from "./v4-gateway-leaf-types.js";
import { type SessionEvent, SessionEventType } from "@orvlet/contracts";
import {
  type SessionsIndexTopicFrame,
  parseSessionsIndexTopic,
  v4ConversationSubscribeParamsSchema,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationV4GatewaySessionsIndexMethods extends ConversationV4GatewayEventIngestion2Methods {

  /**
   * Advances an updated summary of a session to its workspace of sessions-index publisher, and flush to task-list subscribers.
   * projection It must continue to advance even when no list subscribers, guaranteeing the next time snapshot Read the current status of authority;
   * High frequency flow ( ModelStreaming)Do not trigger the list re-calculation, avoid trembling (preview in turn receiving/Updated during other events).
   * No old host getSessionWorkspaceId → The whole no-op.
   */
  protected override fanOutToIndex(sessionId: string, event: SessionEvent): void {
    if (event.type === SessionEventType.ModelStreaming) return;
    // Workflow progress is also a high-frequency stream, but the task list must keep moving, so it
    // is throttled rather than dropped: merged per window, with the last state within one window.
    if (event.type === SessionEventType.DynamicWorkflowRunProgress) {
      this.indexFanoutThrottle.request(sessionId);
      return;
    }
    this.publishCurrentSummaryToIndex(sessionId);
  }

  /**
   * Complete the current projection Published to sessions-index.
   *
   * fork child of resume Use a small amount first live event Building a temporary draft publisher,
   * The following synthesized hydration The history is inherited, only in ingest(event) when fan-out If that,
   * hydration If no one is finished runtime event, child Stop forever draft The base line,
   * task-index syncer not observed draft→visible, They will not create a side bar task row.
   */
  protected override publishCurrentSummaryToIndex(sessionId: string): void {
    // This publish carries the merged current summary, so a pending throttled publish is satisfied.
    this.indexFanoutThrottle.notePublished(sessionId);
    const getWorkspaceId = this.host.getSessionWorkspaceId;
    if (!getWorkspaceId) return;
    try {
      const workspaceId = getWorkspaceId.call(this.host, sessionId);
      if (!workspaceId) return;
      if (this.host.isDraftSession?.(sessionId)) return;
      const indexPublisher = this.indexPublishers.get(workspaceId);
      if (!indexPublisher) return;
      const conversationPublisher = this.publishers.get(sessionId);
      if (!conversationPublisher) return;
      const snapshot = conversationPublisher.getSnapshot();
      const changed = indexPublisher.ingestConversation(snapshot, this.resolveIndexMeta(sessionId));
      this.host.onSessionPhase?.(sessionId, snapshot.control.phase);
      if (changed) this.flushIndex(workspaceId);
    } catch (error) {
      this.host.onError?.("v4.sessionsIndex.ingest", error);
    }
  }

  /** Session List Meta Info (host) hook Lack of time: createdAt=0, lastActivityAt=now). */
  protected override resolveIndexMeta(sessionId: string): {
    createdAt: number;
    lastActivityAt: number;
    parentSessionId?: string;
  } {
    const meta = this.host.getSessionIndexMeta?.(sessionId);
    return {
      createdAt: meta?.createdAt ?? 0,
      lastActivityAt: meta?.lastActivityAt ?? this.now(),
      ...(meta?.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}),
    };
  }

  /** Give some workspace index publisher push unsent incremental frames to all task-list subscribers. */
  protected override flushIndex(workspaceId: string, onlyConnectionId?: string): void {
    const publisher = this.indexPublishers.get(workspaceId);
    if (!publisher) return;
    for (const subscriptionId of publisher.subscriptionIds()) {
      const connectionId = publisher.connectionIdForSubscription(subscriptionId);
      if (
        connectionId === null ||
        this.pausedConnections.has(connectionId) ||
        (onlyConnectionId !== undefined && connectionId !== onlyConnectionId)
      ) {
        continue;
      }
      const reservation = publisher.reserveFlush(subscriptionId);
      if (!reservation) continue;
      try {
        this.emitReservation(reservation);
      } catch (error) {
        this.host.onError?.("v4.sessionsIndex.emit", error);
      }
    }
  }

  /**
   * sessions-index Subscribe to: Subscribe to workspace and Session List conversation subscribe side by side,
   * the same RPC Method of topic Cold start: store Summary of seeds + Loaded session live Projects covered.
   */
  override async subscribeSessionsIndex(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<SessionsIndexTopicFrame>> {
    const dispatch = await this.subscribeSessionsIndexReserved(rawParams);
    dispatch.commit();
    return dispatch;
  }

  override async subscribeSessionsIndexReserved(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<SessionsIndexTopicFrame>> {
    const params = v4ConversationSubscribeParamsSchema.parse(rawParams);
    const workspaceId = parseSessionsIndexTopic(params.topic);
    if (workspaceId === null) {
      throw new Error(`Not a sessions-index topic: ${params.topic}`);
    }
    const publisher = await this.ensureIndexPublisher(workspaceId, params.legacyTaskIds);
    // ensure Internal may be transversal store/claim; dispose occurring in await It is forbidden to continue registration before returning.
    this.indexPublishers.ensureActive();
    const result = publisher.subscribeReserved(params.connectionId, params.base);
    try {
      return this.subscribeDispatch(
        {
          subscriptionId: result.subscriptionId,
          mode: result.mode,
          logEpoch: publisher.logEpoch,
        },
        result.reservation,
        () => this.flushIndex(workspaceId),
      );
    } catch (error) {
      // initial logical frame in physical encode The stage is due to 16MiB The limit failure;
      // Registered subscription/in-flight reservation Failure must be rollback, Otherwise, there will be a ghost that will never be removed owner.
      result.rollback();
      throw error;
    }
  }

  /** Building/Take something workspace of index publisher; The time of construction store Summary of seeds + live Projects covered. */
  protected override async ensureIndexPublisher(
    workspaceId: string,
    legacyTaskIds?: readonly string[],
  ): Promise<SessionsIndexPublisher> {
    const existing = this.indexPublishers.get(workspaceId);
    const shouldRefreshLegacy =
      Boolean(legacyTaskIds?.length) && Boolean(this.host.refreshLegacySessionSummaries);
    if (existing && !shouldRefreshLegacy) return existing;

    return this.indexPublishers.runExclusive(workspaceId, () =>
      this.ensureIndexPublisherExclusive(workspaceId, legacyTaskIds),
    );
  }

  /** same workspace Area: can be tested again claim/Re-read and publisher The structure must observe the same final quick picture. */
  protected override async ensureIndexPublisherExclusive(
    workspaceId: string,
    legacyTaskIds?: readonly string[],
  ): Promise<SessionsIndexPublisher> {
    const refreshed =
      legacyTaskIds && legacyTaskIds.length > 0
        ? ((await this.host.refreshLegacySessionSummaries?.(workspaceId, legacyTaskIds)) ?? null)
        : null;
    const existing = this.indexPublishers.get(workspaceId);
    if (existing) {
      // claim Not connected to the first structure: empty seeds once entered Map Stop the repetition testing permanently.
      // Re-read only supplement the defects, avoid cold storage default coverage already exists live projection.
      if (refreshed && existing.mergeMissingStoredSummaries(refreshed)) {
        this.flushIndex(workspaceId);
      }
      return existing;
    }
    const publisher = new SessionsIndexPublisher(
      workspaceId,
      this.createLogEpoch(`sessions-index/${workspaceId}`),
      this.now,
    );
    // the seed 1: store A light summary of all the sessions (not uploaded by it to the list).
    const stored = refreshed ?? (await this.host.getStoredSessionSummaries?.(workspaceId)) ?? [];
    for (const summary of stored) publisher.seed(summary);
    // the seed 2: Loaded session with live Coverage of the project (more accurate) phase/preview/backgroundWork).
    const liveIds = this.host.listWorkspaceSessionIds?.(workspaceId) ?? [...this.publishers.keys()];
    for (const sessionId of liveIds) {
      const conversationPublisher = this.publishers.get(sessionId);
      if (!conversationPublisher) continue;
      // draft (deferred before the first message) is excluded from the cold-start seed, together with fanOutToIndex Filter is consistent.
      if (this.host.isDraftSession?.(sessionId)) continue;
      publisher.ingestConversation(
        conversationPublisher.getSnapshot(),
        this.resolveIndexMeta(sessionId),
      );
    }
    this.indexPublishers.set(workspaceId, publisher);
    return publisher;
  }
}
