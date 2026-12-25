import { ProjectionEventCommitWaitError } from "./v4-gateway-leaf-errors.js";
import { ConversationV4GatewayQueueRowQueriesMethods } from "./v4-gateway-leaf-queue-row-queries.js";


export abstract class ConversationV4GatewayLifetimeMethods extends ConversationV4GatewayQueueRowQueriesMethods {
  /** A durable workspace move can remove the old index after the resident record was released. */
  override async removeSessionFromWorkspaceIndex(sessionId: string, workspaceId: string): Promise<void> {
    await this.indexPublishers.runExclusive(workspaceId, async () => {
      const publisher = await this.ensureIndexPublisherExclusive(workspaceId);
      if (publisher.removeSession(sessionId)) this.flushIndex(workspaceId);
      return publisher;
    });
  }

  /** Merge authoritative stored rows into the existing destination publisher without resuming a task. */
  override async refreshStoredSessionsInWorkspaceIndex(workspaceId: string, sessionIds: readonly string[]): Promise<void> {
    if (!sessionIds.length) return;
    await this.indexPublishers.runExclusive(workspaceId, async () => {
      const publisher = await this.ensureIndexPublisherExclusive(workspaceId);
      const stored = await this.host.getStoredSessionSummaries?.(workspaceId) ?? [];
      this.indexPublishers.ensureActive();
      const ids = new Set(sessionIds);
      if (publisher.mergeMissingStoredSummaries(stored.filter(summary => ids.has(summary.sessionId)))) this.flushIndex(workspaceId);
      return publisher;
    });
  }


  /** Session Close: Clear publisher with all its subscriptions; hydration Signed equalization (reboot to cool start restructuring);
   *  and from it workspace index Remove this session session.removed push to task-list subscribers). */
  override disposeSession(sessionId: string): void {
    this.cleanupSessionRuntime(sessionId, {
      clearCommandInbox: false,
      notifyIndexRemoved: true,
    });
  }

  /**
   * Resident Capacity to activate: with disposeSession The same memory operating mode is cleaned, but**No**from sessions-index
   * Remove Session (no launch) session.removed) — to activate is pure memory optimization, the side bar list items must be the same
   * Save, re-abonnement through cold recovery and transparent rebuilding.
   */
  override deactivateSession(sessionId: string): void {
    this.cleanupSessionRuntime(sessionId, {
      clearCommandInbox: true,
      notifyIndexRemoved: false,
    });
  }

  /**
   * Resident Recycling purely pre-examination: callers can be dissolved runtime event subscription Refusing unsafe recycling.
   * deactivateSession The same test remains in use to prevent future new callers from overcoming the execution side preflight.
   */
  override assertSessionRuntimeDeactivatable(sessionId: string): void {
    if (!this.inbox.hasPinnedSessionState(sessionId)) return;
    throw new Error(`Session command inbox is still pinned: ${sessionId}`);
  }

  /** Resident Recovery determination: Is the session still available conversation Members of the table (Desktop) tab / The Phone remote). */
  override hasConversationSubscribers(sessionId: string): boolean {
    return this.publishers.get(sessionId)?.hasSubscribers() ?? false;
  }

  /**
   * Memory Diagnostic Calculator. read only size, Not touching the state.
   * detachedLive Used for observers session publisher Is it with Dad? session to release.
   */
  override collectMemoryDiagnostics(): Record<string, number> {
    return {
      publishers: this.publishers.size,
      detachedLive: this.detachedLiveSessions.size,
      detachedTerminal: this.detachedTerminalAt.size,
      rawSeqStates: this.rawSequenceStates.size,
    };
  }

  protected override cleanupSessionRuntime(
    sessionId: string,
    options: { clearCommandInbox: boolean; notifyIndexRemoved: boolean },
  ): void {
    if (options.clearCommandInbox) {
      // Cleaning it in-flight/live The command will destroy the and FIFO. resident facts before recycling
      // Stop; if there is still a fate, it must be dismantled publisher Before failure, we cannot leave half-clean.
      this.assertSessionRuntimeDeactivatable(sessionId);
    }
    this.rejectProjectionEventWaiters(
      sessionId,
      new ProjectionEventCommitWaitError(
        "fault.projectionEventCommit.disposed",
        `conversation session disposed while waiting for projection event commit: ${sessionId}`,
      ),
    );
    this.attachmentUploads.clearSession(sessionId);
    for (const [key, entry] of this.binaryReadCache) {
      if (entry.sessionId === sessionId) this.deleteBinaryReadCacheEntry(key);
    }
    if (options.notifyIndexRemoved) {
      // Take first workspaceId (session record When it is still, take session.removed push to task-list subscribers.
      try {
        const workspaceId = this.host.getSessionWorkspaceId?.(sessionId) ?? null;
        if (workspaceId !== null) {
          const indexPublisher = this.indexPublishers.get(workspaceId);
          // No subscribers must be updated projection, Avoid already publisher The next time
          // subscribe of snapshot The session has been deleted from the resurrection; flushIndex for an empty subscription, naturally no-op.
          if (indexPublisher?.removeSession(sessionId)) {
            this.flushIndex(workspaceId);
          }
        }
      } catch (error) {
        this.host.onError?.("v4.sessionsIndex.remove", error);
      }
    }
    this.indexFanoutThrottle.clearSession(sessionId);
    for (const [routeKey, state] of this.flushStates) {
      if (state.sessionId !== sessionId) continue;
      if (state.timer) clearTimeout(state.timer);
      this.flushStates.delete(routeKey);
    }
    this.publishers.delete(sessionId);
    this.hydratedSessions.delete(sessionId);
    const hydrationBuffer = this.hydrationBuffers.get(sessionId);
    if (hydrationBuffer) hydrationBuffer.cancelled = true;
    this.hydrationBuffers.delete(sessionId);
    this.hydrationInFlight.delete(sessionId);
    this.readyFlights.delete(sessionId);
    this.rawSequenceStates.delete(sessionId);
    if (options.clearCommandInbox) this.inbox.clearSession(sessionId);
    this.detachedLiveSessions.delete(sessionId);
    this.projectionFaultedSessions.delete(sessionId);
    // detached child Cleaning: Yourself as child The father was removed from the table; as father, the band was released record of child.
    this.detachedTerminalAt.delete(sessionId);
    const parentId = this.detachedChildParent.get(sessionId);
    if (parentId !== undefined) {
      this.detachedChildParent.delete(sessionId);
      const siblings = this.detachedChildrenByParent.get(parentId);
      siblings?.delete(sessionId);
      if (siblings && siblings.size === 0) this.detachedChildrenByParent.delete(parentId);
    }
    const children = this.detachedChildrenByParent.get(sessionId);
    if (children) {
      this.detachedChildrenByParent.delete(sessionId);
      for (const childId of children) {
        this.detachedChildParent.delete(childId);
        if (this.host.sessionExists(childId)) continue;
        this.releaseDetachedChild(childId);
      }
    }
  }

  override dispose(): void {
    this.disposed = true;
    for (const sessionId of this.projectionEventCommitWaiters.keys()) {
      this.rejectProjectionEventWaiters(
        sessionId,
        new ProjectionEventCommitWaitError(
          "fault.projectionEventCommit.gatewayDisposed",
          "conversation gateway disposed while waiting for projection event commit",
        ),
      );
    }
    clearInterval(this.attachmentPruneTimer);
    this.indexFanoutThrottle.clear();
    this.attachmentUploads.clear();
    this.binaryReadCache.clear();
    this.binaryReadCacheBytes = 0;
    for (const state of this.flushStates.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    this.flushStates.clear();
    this.publishers.clear();
    this.hydratedSessions.clear();
    for (const buffer of this.hydrationBuffers.values()) buffer.cancelled = true;
    this.hydrationBuffers.clear();
    this.hydrationInFlight.clear();
    this.readyFlights.clear();
    this.rawSequenceStates.clear();
    this.detachedLiveSessions.clear();
    this.detachedChildParent.clear();
    this.detachedChildrenByParent.clear();
    this.detachedTerminalAt.clear();
    this.projectionFaultedSessions.clear();
    this.coldResume.clear();
    this.indexPublishers.dispose();
    this.configPublishers.clear();
    this.pausedConnections.clear();
  }
}
