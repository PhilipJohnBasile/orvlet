// Labels for terminal agent states (specs/herdr-integration.md). Pure.
import type { HerdAgentStatus } from "@orvlet/services";

export function herdStatusLabel(status: HerdAgentStatus): string {
  switch (status) {
    case "working":
      return "Working";
    case "blocked":
      return "Needs you";
    case "done":
      return "Done";
    case "idle":
      return "Idle";
    case "failed":
      return "Failed";
    default:
      return "Unknown";
  }
}

/** Longest text sent at once (the Host refuses more), so the confirmation always shows all of it. */
export const HERD_MAX_SEND_TEXT = 2_000;
