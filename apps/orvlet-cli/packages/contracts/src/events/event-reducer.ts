// ============================================================
// Event Reducer - State projection from events
// ============================================================

import type { SessionEvent } from "./session.events.js";
import type { SessionProjection } from "../interfaces/session.port.js";
import { initialSessionProjection } from "./event-reducer-helpers.js";
import type { EventReducerHandlers } from "./event-reducer-handlers.js";
import { createLifecycleEventHandlers } from "./event-reducer-lifecycle-handlers.js";
import { createSteerEventHandlers } from "./event-reducer-steer-handlers.js";
import { createToolEventHandlers } from "./event-reducer-tool-handlers.js";

export class EventReducer {
  reduce(events: SessionEvent[]): SessionProjection {
    return events.reduce((projection, event) => this.apply(projection, event), {
      ...initialSessionProjection,
      id: events[0]?.sessionId ?? ("unknown" as any),
    } as SessionProjection);
  }

  apply(projection: SessionProjection, event: SessionEvent): SessionProjection {
    const handler = this.handlers[event.type];
    if (handler) {
      return handler(projection, event);
    }
    return {
      ...projection,
      updatedAt: event.timestamp,
    };
  }

  private handlers: EventReducerHandlers = {
    ...createLifecycleEventHandlers(),
    ...createSteerEventHandlers(),
    ...createToolEventHandlers(),
  };
}

// -----------------------------------------------
// Utility Functions
// -----------------------------------------------

export function reduce(events: SessionEvent[]): SessionProjection {
  return new EventReducer().reduce(events);
}

export function apply(projection: SessionProjection, event: SessionEvent): SessionProjection {
  return new EventReducer().apply(projection, event);
}
