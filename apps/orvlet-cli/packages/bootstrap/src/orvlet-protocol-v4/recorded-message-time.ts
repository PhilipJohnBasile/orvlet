import type { SessionEvent } from "@orvlet/contracts";
import { HYDRATION_TRACE_ID } from "./projection-state.js";

/** Hydration ordering clocks are not message facts. Only explicit source instants qualify. */
export function recordedMessageTime(event: SessionEvent): number | undefined {
  const payload = event.payload;
  const value = String(event.traceId) === HYDRATION_TRACE_ID
    ? typeof payload === "object" && payload !== null && "hydratedRecordedAt" in payload
      ? payload.hydratedRecordedAt
      : undefined
    : event.timestamp.getTime();
  return typeof value === "number" && Number.isFinite(value) && value > 0 && !Number.isNaN(new Date(value).getTime())
    ? value : undefined;
}
