import {
  computePercentiles,
  resolveConservativeLatencyP99,
  summarizeLatencyWithFallback,
  type ConservativeLatencyP99Input,
  type ConservativeLatencyP99Result,
  type LatencySamples,
  type PercentileTriple,
} from "./harness-latency-p99.js";

export {
  computePercentiles,
  resolveConservativeLatencyP99,
  type ConservativeLatencyP99Input,
  type ConservativeLatencyP99Result,
  type PercentileTriple,
};

export type HarnessToolSurfacePresetId =
  | "structured-tools"
  | "minimal-shell"
  | "patch-centric";

export type ToolCallCategory =
  | "shell"
  | "search"
  | "read"
  | "write"
  | "viewImage"
  | "other";

export type RefusalOutcome = "none" | "blocked" | "silent_fallback";

export interface HarnessToolSurfacePreset {
  id: HarnessToolSurfacePresetId;
  label: string;
  referenceStyle: string;
  enabledTools: string[];
  allowSubagents: boolean;
  fullProsePromptGrammar: boolean;
  staticTokenZeroTools: true;
  recommendedFamilies: string[];
  cautionFamilies: string[];
}

export interface HarnessPresetRecommendation {
  preset: HarnessToolSurfacePreset;
  reason: string;
  affinityWarning: string | null;
}

export interface ToolCallEventRecord {
  toolName: string;
  scope: "main" | "subagent";
}

export interface CodingAgentTurnTelemetry {
  taskId: string;
  presetId: HarnessToolSurfacePresetId;
  passed: boolean;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  agentWallMs: number;
  agentWallMsMissing?: true;
  totalTaskWallMs: number;
  totalTaskWallMsMissing?: true;
  /** Optional trace-backed raw latency observations used when per-turn wall timing is missing (FM #79). */
  traceLatencySamplesMs?: readonly number[];
  /** Optional trace-backed conservative maximum latency fallback when raw samples are unavailable. */
  traceLatencyMaxMs?: number;
  /** Optional reported p95 and claimed p99 values checked to reject p95 aliasing under p99. */
  reportedP95Ms?: number;
  claimedP99Ms?: number;
  toolCalls: ToolCallEventRecord[];
  refusalOutcome: RefusalOutcome;
  requestedModel: string;
  servedModel: string;
}

export interface ToolTaxonomySummary {
  totalCalls: number;
  mainCalls: number;
  subagentCalls: number;
  subagentShare: number;
  byCategory: Record<ToolCallCategory, { main: number; subagent: number; total: number }>;
  subagentBloatWarning: boolean;
}

export interface RefusalTaxonomySummary {
  totalTurns: number;
  refusalBlockedCount: number;
  refusalFallbackCount: number;
  refusalBlockedRate: number;
  refusalFallbackRate: number;
  silentFallbackDetected: boolean;
  observedFallbackModels: string[];
}

export interface CodingAgentTelemetryReport {
  presetId: HarnessToolSurfacePresetId;
  taskCount: number;
  passRate: number;
  promptCacheHitRate: number;
  totalTokensPerSolvedTask: number | null;
  tokenPercentiles: PercentileTriple;
  agentWallMsPercentiles: PercentileTriple;
  totalTaskWallMsPercentiles: PercentileTriple;
  agentWallLatency: LatencySamples;
  totalTaskWallLatency: LatencySamples;
  agentWallLatencyP99: ConservativeLatencyP99Result;
  totalTaskWallLatencyP99: ConservativeLatencyP99Result;
  toolTaxonomy: ToolTaxonomySummary;
  refusalTaxonomy: RefusalTaxonomySummary;
}

export interface PresetShootoutComparison {
  recommendedPresetId: HarnessToolSurfacePresetId;
  maxPassRateSwingPct: number;
  rows: Array<{
    presetId: HarnessToolSurfacePresetId;
    passRate: number;
    promptCacheHitRate: number;
    p50TotalTokens: number;
    p50AgentWallMs: number;
    subagentShare: number;
    refusalFallbackRate: number;
  }>;
}

export const HARNESS_TOOL_SURFACE_PRESETS: Record<
  HarnessToolSurfacePresetId,
  HarnessToolSurfacePreset
> = {
  "structured-tools": {
    id: "structured-tools",
    label: "Structured Tools (OpenCode / Claude Code style)",
    referenceStyle: "Claude Code / OpenCode",
    enabledTools: ["read_file", "edit_file", "edit_files_batch", "repo_search", "run_shell", "run_tests"],
    allowSubagents: true,
    fullProsePromptGrammar: true,
    staticTokenZeroTools: true,
    recommendedFamilies: ["claude", "glm", "qwen", "deepseek", "gemini", "wisp", "mistral", "minimax"],
    cautionFamilies: [],
  },
  "minimal-shell": {
    id: "minimal-shell",
    label: "Minimal Shell (mini-swe-agent style)",
    referenceStyle: "mini-swe-agent",
    enabledTools: ["run_shell"],
    allowSubagents: false,
    fullProsePromptGrammar: true,
    staticTokenZeroTools: true,
    recommendedFamilies: ["glm", "qwen", "gpt", "deepseek", "wisp", "mistral", "llama"],
    cautionFamilies: [],
  },
  "patch-centric": {
    id: "patch-centric",
    label: "Patch-Centric (Codex style)",
    referenceStyle: "Codex",
    enabledTools: ["apply_patch", "run_shell", "view_image"],
    allowSubagents: false,
    fullProsePromptGrammar: false,
    staticTokenZeroTools: true,
    recommendedFamilies: ["gpt", "codex", "o1", "o3", "o4"],
    cautionFamilies: ["glm", "qwen", "deepseek", "wisp"],
  },
};

export function recommendHarnessPresetForModel(
  modelId: string,
  requestedPreset?: HarnessToolSurfacePresetId,
): HarnessPresetRecommendation {
  const normalized = modelId.trim().toLowerCase();

  if (requestedPreset) {
    const preset = HARNESS_TOOL_SURFACE_PRESETS[requestedPreset];
    const hasCaution = preset.cautionFamilies.some((fam) => normalized.includes(fam));
    return {
      preset,
      reason: `Explicitly selected preset '${requestedPreset}' for '${modelId}'.`,
      affinityWarning: hasCaution
        ? `Harness-affinity caution: '${requestedPreset}' has shown steep score/cache drops on '${modelId}'-family models (e.g., -11.1 pts on GLM-5.3-Flash); benchmark against 'structured-tools' or 'minimal-shell'.`
        : null,
    };
  }

  if (/(?:^|[-_/])(gpt|codex)/.test(normalized)) {
    return {
      preset: HARNESS_TOOL_SURFACE_PRESETS["patch-centric"],
      reason: "OpenAI/Codex-family models rank highest on patch-centric tool surfaces with minimal tool overhead.",
      affinityWarning: null,
    };
  }

  return {
    preset: HARNESS_TOOL_SURFACE_PRESETS["structured-tools"],
    reason:
      "Open-weight and non-Codex frontier families retain full-prose grammar and higher prompt-cache reuse on structured-tools (with minimal-shell as a zero-subagent baseline).",
    affinityWarning: null,
  };
}

export function classifyToolCallCategory(toolName: string): ToolCallCategory {
  const name = toolName.trim().toLowerCase();
  if (/^(?:bash|sh|zsh|shell|run_shell|run_command|run_pytest|run_tests|run_python|terminal|exec)$/.test(name) || name.includes("shell") || name.includes("command")) {
    return "shell";
  }
  if (/^(?:grep|rg|find|glob|search|repo_search|find_by_name|grep_search|code_search)$/.test(name) || name.includes("search") || name.includes("grep")) {
    return "search";
  }
  if (/^(?:view_image|read_image|screenshot|inspect_image)$/.test(name) || name.includes("image") || name.includes("screenshot")) {
    return "viewImage";
  }
  if (/^(?:read|read_file|view_file|cat|open_file|list_dir)$/.test(name) || name.includes("read") || name.includes("view_file")) {
    return "read";
  }
  if (/^(?:write|write_file|edit|edit_file|edit_files_batch|apply_patch|replace_file_content|multi_replace)$/.test(name) || name.includes("edit") || name.includes("write") || name.includes("patch")) {
    return "write";
  }
  return "other";
}

/**
 * Aggregates AA Coding Agent Index v2.1 telemetry dimensions for a single harness preset:
 * tool-call taxonomy (`main` vs `subagent`), prompt cache hit rate %, p05/p50/p95 token &
 * decoupled wall-time percentiles, and `refusalBlocked` vs `refusalFallback` outcomes.
 */
export function buildCodingAgentTelemetryReport(
  presetId: HarnessToolSurfacePresetId,
  turns: CodingAgentTurnTelemetry[],
): CodingAgentTelemetryReport {
  const byCategory: Record<ToolCallCategory, { main: number; subagent: number; total: number }> = {
    shell: { main: 0, subagent: 0, total: 0 },
    search: { main: 0, subagent: 0, total: 0 },
    read: { main: 0, subagent: 0, total: 0 },
    write: { main: 0, subagent: 0, total: 0 },
    viewImage: { main: 0, subagent: 0, total: 0 },
    other: { main: 0, subagent: 0, total: 0 },
  };

  let passedCount = 0;
  let totalInput = 0;
  let totalCachedInput = 0;
  let totalAllTokens = 0;
  let mainCalls = 0;
  let subagentCalls = 0;
  let refusalBlockedCount = 0;
  let refusalFallbackCount = 0;
  const fallbackModels = new Set<string>();

  const perTaskTokens: number[] = [];
  const agentWallValues: number[] = [];
  const totalTaskWallValues: number[] = [];
  const traceFallbackSamples: number[] = [];
  let traceFallbackMaxMs: number | null = null;
  let reportedP95Ms: number | null = null;
  let claimedP99Ms: number | null = null;

  for (const turn of turns) {
    if (turn.passed) passedCount += 1;
    const clampedCached = Math.max(0, Math.min(turn.inputTokens, turn.cachedInputTokens));
    totalInput += Math.max(0, turn.inputTokens);
    totalCachedInput += clampedCached;
    const taskTokens = Math.max(0, turn.inputTokens) + Math.max(0, turn.outputTokens);
    totalAllTokens += taskTokens;
    perTaskTokens.push(taskTokens);
    if (!turn.agentWallMsMissing) agentWallValues.push(Math.max(0, turn.agentWallMs));
    if (!turn.totalTaskWallMsMissing) totalTaskWallValues.push(Math.max(0, turn.totalTaskWallMs));
    if (turn.traceLatencySamplesMs) {
      for (const sample of turn.traceLatencySamplesMs) {
        if (typeof sample === "number" && Number.isFinite(sample) && sample >= 0) traceFallbackSamples.push(sample);
      }
    }
    if (typeof turn.traceLatencyMaxMs === "number" && Number.isFinite(turn.traceLatencyMaxMs) && turn.traceLatencyMaxMs >= 0) {
      traceFallbackMaxMs = traceFallbackMaxMs === null ? turn.traceLatencyMaxMs : Math.max(traceFallbackMaxMs, turn.traceLatencyMaxMs);
    }
    if (typeof turn.reportedP95Ms === "number" && Number.isFinite(turn.reportedP95Ms) && turn.reportedP95Ms >= 0) {
      reportedP95Ms = reportedP95Ms === null ? turn.reportedP95Ms : Math.max(reportedP95Ms, turn.reportedP95Ms);
    }
    if (typeof turn.claimedP99Ms === "number" && Number.isFinite(turn.claimedP99Ms) && turn.claimedP99Ms >= 0) {
      claimedP99Ms = claimedP99Ms === null ? turn.claimedP99Ms : Math.max(claimedP99Ms, turn.claimedP99Ms);
    }

    for (const call of turn.toolCalls) {
      const category = classifyToolCallCategory(call.toolName);
      if (call.scope === "subagent") {
        subagentCalls += 1;
        byCategory[category].subagent += 1;
      } else {
        mainCalls += 1;
        byCategory[category].main += 1;
      }
      byCategory[category].total += 1;
    }

    const modelMismatchFallback =
      turn.requestedModel.trim() !== "" &&
      turn.servedModel.trim() !== "" &&
      turn.requestedModel.trim() !== turn.servedModel.trim();

    if (turn.refusalOutcome === "blocked") {
      refusalBlockedCount += 1;
    } else if (turn.refusalOutcome === "silent_fallback" || modelMismatchFallback) {
      refusalFallbackCount += 1;
      if (turn.servedModel.trim()) {
        fallbackModels.add(turn.servedModel.trim());
      }
    }
  }

  const totalCalls = mainCalls + subagentCalls;
  const subagentShare = totalCalls > 0 ? subagentCalls / totalCalls : 0;
  const fallbackInput = {
    samples_ms: traceFallbackSamples,
    max_ms: traceFallbackMaxMs,
    p95_ms: reportedP95Ms,
    claimed_p99_ms: claimedP99Ms,
  };
  const agentWall = summarizeLatencyWithFallback(agentWallValues, fallbackInput);
  const totalTaskWall = summarizeLatencyWithFallback(totalTaskWallValues, fallbackInput);

  return {
    presetId,
    taskCount: turns.length,
    passRate: turns.length > 0 ? passedCount / turns.length : 0,
    promptCacheHitRate: totalInput > 0 ? totalCachedInput / totalInput : 0,
    totalTokensPerSolvedTask: passedCount > 0 ? totalAllTokens / passedCount : null,
    tokenPercentiles: computePercentiles(perTaskTokens),
    agentWallMsPercentiles: computePercentiles(agentWallValues),
    totalTaskWallMsPercentiles: computePercentiles(totalTaskWallValues),
    agentWallLatency: agentWall.summary,
    totalTaskWallLatency: totalTaskWall.summary,
    agentWallLatencyP99: agentWall.resolution,
    totalTaskWallLatencyP99: totalTaskWall.resolution,
    toolTaxonomy: {
      totalCalls,
      mainCalls,
      subagentCalls,
      subagentShare,
      byCategory,
      subagentBloatWarning: subagentShare >= 0.35 && totalCalls >= 20,
    },
    refusalTaxonomy: {
      totalTurns: turns.length,
      refusalBlockedCount,
      refusalFallbackCount,
      refusalBlockedRate: turns.length > 0 ? refusalBlockedCount / turns.length : 0,
      refusalFallbackRate: turns.length > 0 ? refusalFallbackCount / turns.length : 0,
      silentFallbackDetected: refusalFallbackCount > 0,
      observedFallbackModels: [...fallbackModels].sort(),
    },
  };
}

/**
 * Compares multiple harness presets head-to-head on the same model/task set and
 * quantifies cross-harness pass-rate swing (detecting affinity inversions).
 */
export function compareHarnessPresetReports(
  reports: CodingAgentTelemetryReport[],
): PresetShootoutComparison {
  if (reports.length === 0) {
    throw new Error("compareHarnessPresetReports requires at least one preset report.");
  }

  const ranked = [...reports].sort((a, b) => {
    if (b.passRate !== a.passRate) return b.passRate - a.passRate;
    if (a.tokenPercentiles.p50 !== b.tokenPercentiles.p50) {
      return a.tokenPercentiles.p50 - b.tokenPercentiles.p50;
    }
    return a.agentWallMsPercentiles.p50 - b.agentWallMsPercentiles.p50;
  });

  const best = ranked[0]!;
  const worst = ranked[ranked.length - 1]!;
  const maxPassRateSwingPct = Number(((best.passRate - worst.passRate) * 100).toFixed(2));

  return {
    recommendedPresetId: best.presetId,
    maxPassRateSwingPct,
    rows: ranked.map((r) => ({
      presetId: r.presetId,
      passRate: r.passRate,
      promptCacheHitRate: r.promptCacheHitRate,
      p50TotalTokens: r.tokenPercentiles.p50,
      p50AgentWallMs: r.agentWallMsPercentiles.p50,
      subagentShare: r.toolTaxonomy.subagentShare,
      refusalFallbackRate: r.refusalTaxonomy.refusalFallbackRate,
    })),
  };
}
