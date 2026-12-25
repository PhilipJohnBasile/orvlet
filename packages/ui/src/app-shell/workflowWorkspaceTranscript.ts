// ============================================================
// Workflow run transcript data model
// ============================================================
// Converts journal workspace node records into display models for workspace tool cards:
// operation category (read, search, git, terminal, step), command details, phase/round information,
// execution status, and timing. Pure functions without DOM or React dependencies.

import type { WorkflowRunState, WorkflowRunWorkspaceNode } from "@orvlet/shared/orvlet-protocol-v4";
import type { WorkflowCausalityGraphData } from "@/components/workflow-graph/types.js";
import type { PhaseNaming } from "@/components/workflow-graph/phase-name.js";

export type WorkspaceCardKind = "read" | "search" | "git" | "terminal" | "step";

/** Static card model data (excluding dynamic execution status). */
export interface WorkspaceCardModel {
  /** React key and ToolLayout's toolId / open-memory key. */
  key: string;
  node: WorkflowRunWorkspaceNode;
  kind: WorkspaceCardKind;
  op: string | undefined;
  /** Read: the path; Search: the pattern (glob / grep); Git: the subcommand + the arguments; Terminal: the command; Step: the step label. */
  primary: string;
  /** Search's second parameter (grep's glob scope; Git diff's path). */
  secondary?: string;
  /** Terminal: `cmd arg…` (the line after the panel's `$`). */
  command?: string;
  /** Phase information resolved from causality graph. */
  phase?: PhaseNaming;
  /** Iteration counter for this phase (displays ⟳n badge when > 1). */
  round: number;
}

interface WorkspaceCardStatus {
  status: WorkflowRunWorkspaceNode["status"];
  /** The projection indicates that the step is a resume cache hit (the `replayed` chip). */
  replayed: boolean;
}

function argString(args: readonly unknown[] | undefined, index: number): string | undefined {
  const value = args?.[index];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function argList(args: readonly unknown[] | undefined, index: number): string[] {
  const value = args?.[index];
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === "string" && value.startsWith("[")) return [value];
  return [];
}

/** Format command and arguments with shell quoting for display in the terminal view. */
function formatCommandLine(cmd: string, args: readonly string[]): string {
  const quote = (part: string) => (/[\s"']/.test(part) ? JSON.stringify(part) : part);
  return [cmd, ...args].map(quote).join(" ");
}

function workspaceCardKindOf(op: string | undefined): WorkspaceCardKind {
  if (op === undefined) return "step";
  if (op === "read") return "read";
  if (op === "glob" || op === "grep") return "search";
  if (op.startsWith("git-")) return "git";
  if (op === "run") return "terminal";
  return "step";
}

/** Strip prefix: `git-changed-files` -> `changed-files`. */
function gitSubcommand(op: string): string {
  return op.slice("git-".length);
}

/**
 * The site → Stage search table. static chart step with `phase`; `source ?? id` It is the site id (may-set opened
 * Copy of Belt `source`). none `phase()` No scripts marked phases, The table is empty and all cards do not have a source chip.
 */
function phaseBySiteId(graph: WorkflowCausalityGraphData | undefined): Map<string, PhaseNaming> {
  const table = new Map<string, PhaseNaming>();
  if (graph === undefined) return table;
  const phases = new Map((graph.phases ?? []).map((phase) => [phase.id, phase] as const));
  for (const step of graph.steps) {
    if (step.phase === undefined) continue;
    const phase = phases.get(step.phase);
    if (phase === undefined) continue;
    table.set(step.source ?? step.id, { id: phase.id, name: phase.name });
  }
  return table;
}

/** The site → Statistical step labels (historical line headline text). */
function stepLabelBySiteId(graph: WorkflowCausalityGraphData | undefined): Map<string, string> {
  const table = new Map<string, string>();
  for (const step of graph?.steps ?? []) table.set(step.source ?? step.id, step.label);
  return table;
}

export function buildWorkspaceCards(
  nodes: readonly WorkflowRunWorkspaceNode[],
  graph: WorkflowCausalityGraphData | undefined,
): WorkspaceCardModel[] {
  const phases = phaseBySiteId(graph);
  const labels = stepLabelBySiteId(graph);
  return nodes.map((node) => {
    const op = node.op;
    const kind = workspaceCardKindOf(op);
    const phase = phases.get(node.siteId);
    const base = {
      key: `${node.siteId}@${node.ordinal}`,
      node,
      kind,
      op,
      round: node.ordinal,
      ...(phase === undefined ? {} : { phase }),
    };
    const fallback = labels.get(node.siteId) ?? node.siteId;
    switch (kind) {
      case "read":
        return { ...base, primary: argString(node.args, 0) ?? fallback };
      case "search": {
        const scope = argString(node.args, 1);
        return {
          ...base,
          primary: argString(node.args, 0) ?? fallback,
          ...(scope === undefined ? {} : { secondary: scope }),
        };
      }
      case "git": {
        const sub = gitSubcommand(op!);
        const target = argString(node.args, 0);
        const shown = node.args?.map((arg) =>
          typeof arg === "string" ? arg : JSON.stringify(arg),
        );
        return {
          ...base,
          primary: `git ${formatCommandLine(sub, shown ?? [])}`,
          ...(target === undefined ? {} : { secondary: target }),
        };
      }
      case "terminal": {
        const cmd = argString(node.args, 0) ?? fallback;
        const command = formatCommandLine(cmd, argList(node.args, 1));
        return { ...base, primary: command, command };
      }
      default:
        return { ...base, primary: fallback };
    }
  });
}

/**
 * Live projection overlap: only supplement `cached` (replayed the state
 * of the chip journal behavior is — in the project settled while
 * journal or running This is the post, the next time `lastEventSequence` The rise will follow; on the contrary
 * journal It is a project ( admission When the project is simply without this nod.
 */
export function workspaceCardStatus(
  node: WorkflowRunWorkspaceNode,
  run: WorkflowRunState | undefined,
): WorkspaceCardStatus {
  const live = run?.nodes.find(
    (candidate) => candidate.siteId === node.siteId && candidate.ordinal === node.ordinal,
  );
  return { status: node.status, replayed: live?.cached === true };
}

/** Point: the first card of the stage; the stage has not yet arrived (no card)→ -1 (The panel rolls to the end). */
export function firstCardIndexOfPhase(
  cards: readonly WorkspaceCardModel[],
  phaseId: string,
): number {
  return cards.findIndex((card) => card.phase?.id === phaseId);
}

/** `1.3s` / `840ms` / `2m 05s`: One step takes time. */
export function formatWorkspaceDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/** Formats byte counts into human-readable strings (B, KB, MB). */
export function formatWorkspaceBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Check whether an error corresponds to a timeout failure. */
export function isTimeoutError(error: { code: string; message: string } | undefined): boolean {
  if (error === undefined) return false;
  return /timeout|timed ?out/i.test(error.code) || /timed out|timeout/i.test(error.message);
}
