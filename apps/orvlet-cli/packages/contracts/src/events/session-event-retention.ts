import type { SessionEvent } from "./session.events.js";
import { SessionEventType } from "./session.events.js";

/**
 * Instant events with the same cadence as the message stream.
 * They are still appended to the event store distribution seq and delivered to the live sink, but once the turn has ended and the next turn has started they can be removed from memory:
 * The completed turn's text is re-synthesized from permanent messages; reducer / rewind / fork / checkpoint do not consume these types.
 */
export const TRANSIENT_SESSION_EVENT_TYPES: ReadonlySet<SessionEventType> = new Set([
  SessionEventType.ModelStreaming,
  SessionEventType.ToolCallProgress,
  SessionEventType.StreamingToolLedgerUpdated,
  SessionEventType.ModelNetworkStatus,
]);

/**
 * A sealed turn has no following turn before the shutdown time.
 * A subagent child session has only one turn and never waits for the next turn_started,
 * so in real time the last session retains up to 1,000 deltas until the record is recycled by the pool;
 * for example, calling `collectExpired` every 60s eliminates sealed turns older than the grace period.
 */
export const SEALED_TURN_TRANSIENT_GRACE_MS = 120_000;

export function isTransientSessionEvent(event: Pick<SessionEvent, "type">): boolean {
  return TRANSIENT_SESSION_EVENT_TYPES.has(event.type);
}

export type SessionEventRetentionMode = "unbounded" | "turn-window";

export interface SessionEventRetentionPolicy {
  /**
   * Each `append` returns the list of turnIds of its instant events to be evicted from memory; an empty list means nothing is evicted.
   * The strategy only looks at the sequence of events itself and does not rely on persisted results.
   */
  onAppend(event: Pick<SessionEvent, "type" | "turnId">, nowMs: number): readonly string[];
  /**
   * Look-back: returns the list of sealed turnIds that were already past `nowMs - graceMs` and have had no follow-up turn until now,
   * and removes them from the collection awaiting eviction. Called by a low-frequency tick.
   */
  collectExpired(nowMs: number, graceMs: number): readonly string[];
}

const NO_EVICTION: readonly string[] = [];

function createUnboundedRetention(): SessionEventRetentionPolicy {
  return { onAppend: () => NO_EVICTION, collectExpired: () => NO_EVICTION };
}

/**
 * Turn window strategy: `turn_complete` / `turn_error` are only taken when the turn is finished (sealed),
 * waiting for the next `turn_started` to evict all of these sealed turn events together (one turn of delay).
 * Reason for the delay: the messages at the end of a turn may not be finished yet, and cold recovery still relies on the in-memory instant event text;
 * the next turn means the user has sent the message again and the turn will be permanent.
 */
function createTurnWindowRetention(): SessionEventRetentionPolicy {
  const openTurns = new Set<string>();
  const sealedAt = new Map<string, number>();
  return {
    onAppend(event, nowMs) {
      const turnId = event.turnId;
      if (!turnId) {
        return NO_EVICTION;
      }
      switch (event.type) {
        case SessionEventType.TurnStarted: {
          const evict = [...sealedAt.keys()].filter((sealed) => sealed !== turnId);
          sealedAt.clear();
          openTurns.add(turnId);
          return evict;
        }
        case SessionEventType.TurnComplete:
        case SessionEventType.TurnError: {
          openTurns.delete(turnId);
          if (!sealedAt.has(turnId)) {
            sealedAt.set(turnId, nowMs);
          }
          return NO_EVICTION;
        }
        default:
          return NO_EVICTION;
      }
    },
    collectExpired(nowMs, graceMs) {
      const expired: string[] = [];
      for (const [turnId, at] of sealedAt) {
        if (nowMs - at >= graceMs) {
          expired.push(turnId);
        }
      }
      for (const turnId of expired) {
        sealedAt.delete(turnId);
      }
      return expired;
    },
  };
}

export function createSessionEventRetentionPolicy(
  mode: SessionEventRetentionMode,
): SessionEventRetentionPolicy {
  return mode === "unbounded" ? createUnboundedRetention() : createTurnWindowRetention();
}
