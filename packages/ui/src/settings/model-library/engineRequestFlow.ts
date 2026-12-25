/**
 * Pure helpers for the measured request flow on Settings → Model library → Engine
 * (specs/orvlet-engine-request-flow-row-1591.md): stage labels, waterfall geometry, the stage
 * breakdown, the span table and the evidence export. Every number comes from the engine's flow;
 * nothing here estimates a value. No I/O.
 */
import type {
  OrvletEngineRequestFlow,
  OrvletEngineRequestFlowPass,
  OrvletEngineRequestFlowSpan,
} from "@orvlet/shared";

export const STAGE_LABELS: Record<string, string> = {
  embedding: "Embedding",
  normalization: "Normalization and residuals",
  attention: "Attention with KV cache",
  router: "Router",
  expertCompute: "Expert compute",
  mlp: "MLP",
  outputHead: "Output head",
};

export const STAGE_FILL: Record<string, string> = {
  embedding: "bg-accent-foreground",
  normalization: "bg-foreground-subtlest",
  attention: "bg-icon-blue",
  router: "bg-warning-foreground",
  expertCompute: "bg-primary",
  mlp: "bg-primary",
  outputHead: "bg-success-foreground",
};

export function stageLabel(stage: string): string {
  return STAGE_LABELS[stage] ?? stage;
}

/** A bar on the waterfall: its position and width as percentages of the request's duration. */
export interface WaterfallRow {
  id: string;
  label: string;
  kind: "request" | "pass";
  startMs: number;
  durationMs: number;
  leftPercent: number;
  widthPercent: number;
  tokens?: number | null;
  cacheOffset?: number | null;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/** Request spans and measured passes on the request's own time scale, in start order. */
export function waterfallRows(flow: OrvletEngineRequestFlow): WaterfallRow[] {
  const total = flow.durationMs > 0 ? flow.durationMs : 1;
  return flow.spans
    .filter((span) => span.kind !== "stage" && span.id !== "request")
    .slice()
    .sort((a, b) => a.startMs - b.startMs || (a.kind === "request" ? -1 : 1))
    .map((span) => {
      const left = clampPercent((span.startMs / total) * 100);
      return {
        id: span.id,
        label: span.name,
        kind: span.kind === "pass" ? "pass" : "request",
        startMs: span.startMs,
        durationMs: span.durationMs,
        leftPercent: left,
        widthPercent: Math.min(100 - left, clampPercent((span.durationMs / total) * 100)),
        tokens: span.tokens,
        cacheOffset: span.cacheOffset,
      };
    });
}

/** One lane of the measured decode pass: every boundary of one stage at its position in the pass. */
export interface StageLane {
  stage: string;
  label: string;
  fill: string;
  segments: Array<{ leftPercent: number; widthPercent: number; layer: number | null; durationMs: number }>;
  totalMs: number;
}

export function decodeLanes(pass: OrvletEngineRequestFlowPass): StageLane[] {
  const spans = pass.spans ?? [];
  const duration = pass.durationMs > 0 ? pass.durationMs : 1;
  const lanes = new Map<string, StageLane>();
  for (const span of spans) {
    let lane = lanes.get(span.stage);
    if (!lane) {
      lane = { stage: span.stage, label: stageLabel(span.stage), fill: STAGE_FILL[span.stage] ?? "bg-foreground-subtle", segments: [], totalMs: 0 };
      lanes.set(span.stage, lane);
    }
    const left = clampPercent(((span.startMs - pass.startMs) / duration) * 100);
    lane.segments.push({
      leftPercent: left,
      widthPercent: Math.min(100 - left, clampPercent((span.durationMs / duration) * 100)),
      layer: span.layer ?? null,
      durationMs: span.durationMs,
    });
    lane.totalMs += span.durationMs;
  }
  return [...lanes.values()];
}

/** The stage breakdown of one pass: each stage's time and its share of the pass's stage time. */
export function stageRows(pass: OrvletEngineRequestFlowPass): Array<{ stage: string; label: string; ms: number; share: number; boundaries: number }> {
  const sum = pass.stages.reduce((total, stage) => total + stage.ms, 0);
  return pass.stages.map((stage) => ({
    stage: stage.stage,
    label: stageLabel(stage.stage),
    ms: stage.ms,
    share: sum > 0 ? stage.ms / sum : 0,
    boundaries: stage.boundaries,
  }));
}

/** Prompt passes summed into one breakdown (a long prompt runs several chunks). */
export function promptStageTotals(flow: OrvletEngineRequestFlow): OrvletEngineRequestFlowPass | null {
  const prompt = (flow.stages?.passes ?? []).filter((pass) => pass.phase === "prompt");
  if (prompt.length === 0) return null;
  const totals = new Map<string, { ms: number; boundaries: number }>();
  for (const pass of prompt) {
    for (const stage of pass.stages) {
      const entry = totals.get(stage.stage) ?? { ms: 0, boundaries: 0 };
      entry.ms += stage.ms;
      entry.boundaries += stage.boundaries;
      totals.set(stage.stage, entry);
    }
  }
  return {
    index: prompt[0]!.index,
    phase: "prompt",
    tokens: prompt.reduce((total, pass) => total + pass.tokens, 0),
    cacheOffset: prompt[0]!.cacheOffset,
    startMs: prompt[0]!.startMs,
    durationMs: prompt.reduce((total, pass) => total + pass.durationMs, 0),
    stages: [...totals.entries()].map(([stage, value]) => ({ stage, ms: value.ms, boundaries: value.boundaries })),
    spans: null,
  };
}

export function decodePass(flow: OrvletEngineRequestFlow): OrvletEngineRequestFlowPass | null {
  return flow.stages?.passes.find((pass) => pass.phase === "decode") ?? null;
}

/** The request and pass spans for the span table, in start order. */
export function tableSpans(flow: OrvletEngineRequestFlow): OrvletEngineRequestFlowSpan[] {
  return flow.spans.filter((span) => span.kind !== "stage").slice().sort((a, b) => a.startMs - b.startMs);
}

export function stageSpans(flow: OrvletEngineRequestFlow): OrvletEngineRequestFlowSpan[] {
  return flow.spans.filter((span) => span.kind === "stage");
}

const NOT_REPORTED_LABELS: Record<string, string> = {
  timeToFirstTokenMs: "Time to first token",
  decodeTokensPerSecond: "Decode tokens per second",
  storageBytesRead: "Storage bytes read",
  stages: "Model stages",
};

/** Every value the engine did not report, with its reason, as label and reason. */
export function notReportedRows(flow: OrvletEngineRequestFlow): Array<{ key: string; label: string; reason: string }> {
  const rows = Object.entries(flow.notReported).map(([key, reason]) => ({
    key,
    label: NOT_REPORTED_LABELS[key] ?? (key.startsWith("span.") ? `Span ${key.slice(5)}` : key),
    reason,
  }));
  if (flow.stages?.unavailable) rows.push({ key: "stages.unavailable", label: "Model stages", reason: flow.stages.unavailable });
  if (flow.stages && !flow.stages.expertCache && flow.stages.expertCacheUnavailable) {
    rows.push({ key: "stages.expertCache", label: "Expert cache", reason: flow.stages.expertCacheUnavailable });
  }
  return rows;
}

/** The evidence export: the engine's flow object exactly as it reported it, pretty-printed. */
export function flowExportText(flow: OrvletEngineRequestFlow): string {
  return `${JSON.stringify(flow, null, 2)}\n`;
}

export function flowExportFileName(flow: OrvletEngineRequestFlow): string {
  const stamp = new Date(flow.time * 1000).toISOString().replace(/[:.]/gu, "-").slice(0, 19);
  return `orvlet-request-flow-${stamp}-${flow.requestId.slice(0, 8)}.json`;
}

/** "1.24 GB" style storage text, "0 B" for a measured zero. */
export function formatStorageBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** Milliseconds with enough precision for stage times (sub-millisecond stages are common). */
export function formatFlowMs(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value >= 1000) return `${(value / 1000).toFixed(2)} s`;
  if (value >= 10) return `${value.toFixed(1)} ms`;
  return `${value.toFixed(2)} ms`;
}
