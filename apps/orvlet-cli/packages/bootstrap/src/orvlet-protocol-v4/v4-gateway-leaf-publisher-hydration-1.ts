import { ConversationTopicPublisher } from "./conversation-topic-publisher.js";
import { ConversationV4GatewayLifetimeMethods } from "./v4-gateway-leaf-lifetime.js";
import type { HydrationBuffer } from "./v4-gateway-leaf-types.js";
import type { MessageWithParts } from "@orvlet/contracts";
import type { OrvletWorkspaceRef } from "@orvlet/shared";
import type { ConversationTopicFrame } from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationV4GatewayPublisherHydration1Methods extends ConversationV4GatewayLifetimeMethods {

  /** Test detector: immediately discharge a subscription (outsourcing the timer). */
  override flushNow(subscriptionId: string): ConversationTopicFrame | null {
    const match = [...this.flushStates.entries()].find(
      ([, state]) => state.subscriptionId === subscriptionId,
    );
    const state = match?.[1];
    if (!state) return null;
    if (this.pausedConnections.has(state.connectionId)) return null;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const publisher = this.publishers.get(state.sessionId);
    if (!publisher) return null;
    const reservation = publisher.reserveFlush(state.subscriptionId);
    if (!reservation || !reservation.commit()) return null;
    return reservation.frame;
  }

  protected override ensurePublisher(sessionId: string): ConversationTopicPublisher {
    let publisher = this.publishers.get(sessionId);
    if (!publisher) {
      publisher = new ConversationTopicPublisher(sessionId, this.createLogEpoch(sessionId), {
        now: this.now,
      });
      this.publishers.set(sessionId, publisher);
      // config Seed: Create and Injection runtime Real value (not produced) delta / No bump revision).
      this.seedPublisherConfig(sessionId, publisher);
    }
    return publisher;
  }

  /**
   * config Seed injection (defence: seed failure does not interrupt) conversation The main path).
   * Preference and priority ( seedConfig to the field that the incident has touched, therefore publisher Created and
   * hydration finally, both are called — the time may be earlier record it is completely (createSessionRecord
   * During the incident connection, hydration Take the window once.
   */
  protected override seedPublisherConfig(sessionId: string, publisher: ConversationTopicPublisher): void {
    const getSeed = this.host.getSessionConfigSeed;
    if (!getSeed) return;
    try {
      const seed = getSeed.call(this.host, sessionId);
      if (seed) publisher.seedConfig(seed);
    } catch (error) {
      this.host.onError?.("v4.configSeed", error);
    }
  }

  /**
   * Cold recovery READY Only in clear need activation the entrance is created; hydratePublisher preserve projection-only.
   * Registered promise earlier than activation, avoid record Submitted in advance after registration command/query Over the water level.
   */
  protected override ensureColdReadyPublisher(
    sessionId: string,
    resumeThoughtLevel?: string,
    workspace?: OrvletWorkspaceRef,
  ): Promise<ConversationTopicPublisher> {
    const existingFlight = this.readyFlights.get(sessionId);
    if (existingFlight) return existingFlight;
    // First register the same READY, Start all time-consuming work.
    const operation = Promise.resolve().then(async () => {
      const persistedMessages = await this.coldResume.ensureResumed(
        sessionId,
        resumeThoughtLevel,
        workspace,
      );
      const publisher = await this.hydratePublisher(sessionId, persistedMessages);
      // An accepted run that never started is retried once, inside this READY window: commands and
      // queries for the task wait for it, so they are admitted behind the retried run
      // (specs/interrupted-turns.md, "Accepted runs that never started", row 3177).
      await this.retryUnstartedRuns(sessionId);
      // The restored queue is projected now; let the host re-evaluate its drain gate
      // (specs/session-auto-reconnect.md, row 2555). Detached: READY must not wait on it.
      try {
        this.host.onSessionResumed?.(sessionId);
      } catch (error) {
        this.host.onError?.("v4.sessionResumed", error, { sessionId });
      }
      return publisher;
    });
    this.readyFlights.set(sessionId, operation);
    // Success and failure are released by the same cleaning function; not creating is repeated to spread rejection The origin promise.
    const clear = () => {
      if (this.readyFlights.get(sessionId) === operation) this.readyFlights.delete(sessionId);
    };
    void operation.then(clear, clear);
    return operation;
  }

  /**
   * Recovery of the first subscription ( hydration). The word sees subscribe the note;
   * synthesized The incident according to sequenceNumber The weight ( publisher already ingest passed live The incident is not re-established).
   */
  protected override hydratePublisher(
    sessionId: string,
    persistedMessages?: MessageWithParts[],
    forceRebuild = false,
  ): Promise<ConversationTopicPublisher> {
    const existing = this.publishers.get(sessionId);
    // already hydrate passed live publisher: Direct recovery (evit recovery) / The double number).
    if (existing && this.hydratedSessions.has(sessionId)) return Promise.resolve(existing);

    const inFlight = this.hydrationInFlight.get(sessionId);
    if (inFlight) return inFlight;
    const buffer: HydrationBuffer = {
      cancelled: false,
      eventIds: new Set<string>(),
      rawEvents: [],
    };
    this.hydrationBuffers.set(sessionId, buffer);
    const hydration = this.performHydration(
      sessionId,
      buffer,
      persistedMessages,
      forceRebuild,
    ).finally(() => {
      if (this.hydrationBuffers.get(sessionId) === buffer) {
        this.hydrationBuffers.delete(sessionId);
      }
      if (this.hydrationInFlight.get(sessionId) === hydration) {
        this.hydrationInFlight.delete(sessionId);
      }
    });
    this.hydrationInFlight.set(sessionId, hydration);
    return hydration;
  }
}
