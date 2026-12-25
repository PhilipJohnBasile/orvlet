/** Pure presentation helpers for the Orvlet Engine card (specs/orvlet-engine.md). */
import {
  isOrvletEngineLoadActive,
  type OrvletEngineLoadProgress,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared/orvlet-engine";
import type { StatusDotTone } from "@/settings/StatusDot.js";

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

export function formatBinaryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MiB";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MiB`;
}

export function formatTokens(tokens: number): string {
  return tokens >= 1024 ? `${Math.round(tokens / 1024)}K` : String(tokens);
}

/** One line describing the engine process, and the status dot's tone. Pure. */
export function engineHeadline(state: OrvletEngineSupervisorState | undefined): { text: string; tone: StatusDotTone } {
  if (!state) return { text: "Checking…", tone: "subtle" };
  switch (state.process) {
    case "unavailable":
      return { text: state.detail ?? "Not included in this build.", tone: "subtle" };
    case "stopped":
      return { text: "Not running. It starts when a request or you need it.", tone: "subtle" };
    case "starting":
      return { text: "Starting…", tone: "amber" };
    case "failed":
      return { text: state.detail ?? "Stopped with an error.", tone: "red" };
    case "running": {
      const status = state.status;
      const busy = status?.state === "busy" ? " · answering a request" : "";
      const waiting = status && status.requestsWaiting > 0 ? ` · ${status.requestsWaiting} waiting` : "";
      const running = status?.batching && status.batching.running > 1 ? ` · ${status.batching.running} requests together` : "";
      return {
        text: `Running on this Mac only (127.0.0.1:${state.port ?? "?"})${busy}${running}${waiting}`,
        tone: "green",
      };
    }
  }
}

/** What the Orvlet Engine card shows for a chat-model load (specs/orvlet-engine-load-progress.md). Pure. */
export interface EngineLoadView {
  readonly active: boolean;
  /** The loading model; Cancel load names it so a stale view never cancels another model's load. */
  readonly model: string;
  /** "Loading Qwen3-8B-4bit", "Loading … cancelled", or the failure. */
  readonly title: string;
  /** 0–100 for a determinate bar, null for an indeterminate one. */
  readonly percent: number | null;
  /** "42%", "about 42%" (estimated), or null. */
  readonly percentLabel: string | null;
  readonly evicted: string | null;
  readonly error: string | null;
}

export function describeEngineLoad(event: OrvletEngineLoadProgress | undefined): EngineLoadView | null {
  if (!event) return null;
  const active = isOrvletEngineLoadActive(event);
  const percent = event.phase === "progress" && event.fraction !== undefined ? Math.round(event.fraction * 100) : null;
  const percentLabel = percent === null ? null : `${event.estimated ? "about " : ""}${percent}%`;
  const evicted = event.evictedModel ?? null;
  if (event.phase === "succeeded") return null;
  if (event.phase === "cancelled") {
    return { active, model: event.model, title: `Loading ${event.model} was cancelled.`, percent: null, percentLabel: null, evicted: null, error: null };
  }
  if (event.phase === "failed") {
    return {
      active,
      model: event.model,
      title: `Loading ${event.model} failed.`,
      percent: null,
      percentLabel: null,
      evicted: null,
      error: event.error?.message ?? null,
    };
  }
  return { active, model: event.model, title: `Loading ${event.model}`, percent, percentLabel, evicted, error: null };
}

