// Delegation controls of one task (specs/subagent-delegation-controls.md): the delegation mode
// (rows 1787), runaway caps on subagents and web searches (row 1788) and the nesting depth
// (row 1838). One `SubagentBudget` belongs to a task; its subagents at every depth share it, so a
// cap counts the whole task and not each runtime. Runtime-only, never persisted.

import { isTerminalRuntimeTask, type RuntimeTaskRegistry } from "../runtime-task/registry.js";

/** Whether the agent may start subagents: never, only when the user asks, or on its own judgment. */
export type SubagentDelegationMode = "off" | "on_request" | "proactive";

export const SUBAGENT_DELEGATION_MODES: readonly SubagentDelegationMode[] = ["off", "on_request", "proactive"];
export const DEFAULT_SUBAGENT_DELEGATION_MODE: SubagentDelegationMode = "proactive";

/** 3 levels of subagents by default; 1 allows the task's own subagents only (nesting off). */
export const DEFAULT_SUBAGENT_MAX_DEPTH = 3;
export const MAX_SUBAGENT_MAX_DEPTH = 8;
export const DEFAULT_SUBAGENT_MAX_CONCURRENT = 8;
export const DEFAULT_SUBAGENT_MAX_SPAWNS = 50;
export const DEFAULT_TASK_MAX_WEB_SEARCHES = 100;

export interface SubagentCapsConfig {
  /** Subagents of the task running at the same time. */
  maxConcurrent?: number;
  /** Subagents the task may start in total, until it is cleared. */
  maxSpawns?: number;
  /** Web searches the task and its subagents may run in total, until it is cleared. */
  maxWebSearches?: number;
}

export interface ResolvedSubagentCaps {
  maxConcurrent: number;
  maxSpawns: number;
  maxWebSearches: number;
}

export function isSubagentDelegationMode(value: unknown): value is SubagentDelegationMode {
  return typeof value === "string" && (SUBAGENT_DELEGATION_MODES as readonly string[]).includes(value);
}

function positiveInteger(value: unknown, fallback: number, max = 100_000): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? Math.min(value, max) : fallback;
}

export function resolveSubagentCaps(config: SubagentCapsConfig | undefined): ResolvedSubagentCaps {
  return {
    maxConcurrent: positiveInteger(config?.maxConcurrent, DEFAULT_SUBAGENT_MAX_CONCURRENT),
    maxSpawns: positiveInteger(config?.maxSpawns, DEFAULT_SUBAGENT_MAX_SPAWNS),
    maxWebSearches: positiveInteger(config?.maxWebSearches, DEFAULT_TASK_MAX_WEB_SEARCHES),
  };
}

export function resolveSubagentMaxDepth(value: unknown): number {
  return positiveInteger(value, DEFAULT_SUBAGENT_MAX_DEPTH, MAX_SUBAGENT_MAX_DEPTH);
}

/**
 * A runtime at `nestingDepth` (0 = the task itself, 1 = its subagents, ...) may start subagents when
 * the children it would start (depth + 1) are within `maxDepth`.
 */
export function mayStartSubagents(nestingDepth: number, maxDepth: number): boolean {
  return nestingDepth + 1 <= maxDepth;
}

export type CapKind = "concurrent" | "spawns" | "webSearches";

export interface CapRefusal {
  kind: CapKind;
  limit: number;
  message: string;
}

export interface SubagentAdmission {
  /** Tracks the started subagent until its task is terminal. */
  track(agentId: string, registry: RuntimeTaskRegistry): void;
  /** The launch failed or ended without leaving a running task. */
  release(): void;
}

interface Slot {
  registry?: RuntimeTaskRegistry;
  agentId?: string;
  reserved: boolean;
}

export class SubagentBudget {
  private caps: ResolvedSubagentCaps;
  private spawns = 0;
  private webSearches = 0;
  private slots = new Set<Slot>();
  private onRefusal?: (refusal: CapRefusal) => void;

  constructor(caps?: SubagentCapsConfig, onRefusal?: (refusal: CapRefusal) => void) {
    this.caps = resolveSubagentCaps(caps);
    this.onRefusal = onRefusal;
  }

  /** Called when a cap is hit, so the host can show a notice; set by the owning runtime. */
  setRefusalListener(listener: ((refusal: CapRefusal) => void) | undefined): void {
    this.onRefusal = listener;
  }

  setCaps(caps: SubagentCapsConfig | undefined): void {
    this.caps = resolveSubagentCaps(caps);
  }

  /** Counts reset when the task is cleared. */
  reset(): void {
    this.spawns = 0;
    this.webSearches = 0;
  }

  running(): number {
    let count = 0;
    for (const slot of [...this.slots]) {
      const alive =
        slot.reserved ||
        (slot.registry !== undefined &&
          slot.agentId !== undefined &&
          (() => {
            const task = slot.registry.get(slot.agentId);
            return task !== undefined && !isTerminalRuntimeTask(task);
          })());
      if (alive) count += 1;
      else this.slots.delete(slot);
    }
    return count;
  }

  snapshot(): { running: number; spawns: number; webSearches: number } & ResolvedSubagentCaps {
    return { ...this.caps, running: this.running(), spawns: this.spawns, webSearches: this.webSearches };
  }

  /** Admits one subagent launch, or says which cap refuses it. Counts the spawn on admission. */
  admitSubagent(): { ok: true; admission: SubagentAdmission } | { ok: false; refusal: CapRefusal } {
    if (this.spawns >= this.caps.maxSpawns) {
      return this.refuse({
        kind: "spawns",
        limit: this.caps.maxSpawns,
        message: `Subagent limit reached: this task has already started ${this.spawns} subagents (limit ${this.caps.maxSpawns}). Do the remaining work yourself, or ask the user to raise the limit or clear the task.`,
      });
    }
    if (this.running() >= this.caps.maxConcurrent) {
      return this.refuse({
        kind: "concurrent",
        limit: this.caps.maxConcurrent,
        message: `Subagent limit reached: ${this.caps.maxConcurrent} subagents are already running (limit ${this.caps.maxConcurrent}). Wait for one to finish before starting another.`,
      });
    }
    this.spawns += 1;
    const slot: Slot = { reserved: true };
    this.slots.add(slot);
    return {
      ok: true,
      admission: {
        track: (agentId, registry) => {
          slot.reserved = false;
          slot.agentId = agentId;
          slot.registry = registry;
        },
        release: () => {
          slot.reserved = false;
          this.slots.delete(slot);
        },
      },
    };
  }

  /** Admits one web search, or says that the cap refuses it. */
  admitWebSearch(): CapRefusal | undefined {
    if (this.webSearches >= this.caps.maxWebSearches) {
      return this.refuse({
        kind: "webSearches",
        limit: this.caps.maxWebSearches,
        message: `Web search limit reached: this task has already run ${this.webSearches} web searches (limit ${this.caps.maxWebSearches}). Answer from what you have found, or ask the user to raise the limit or clear the task.`,
      }).refusal;
    }
    this.webSearches += 1;
    return undefined;
  }

  private refuse(refusal: CapRefusal): { ok: false; refusal: CapRefusal } {
    try {
      this.onRefusal?.(refusal);
    } catch {
      // A notice listener must never turn a refusal into a crash.
    }
    return { ok: false, refusal };
  }
}

/** The line a delegation mode adds to the Agent tool's description. */
export function delegationModeDescription(mode: SubagentDelegationMode): string | undefined {
  switch (mode) {
    case "off":
      return undefined;
    case "on_request":
      return "Delegation is set to on request: start a subagent only when the user explicitly asks for one (for example \"use a subagent\" or \"in parallel\"). Otherwise do the work yourself.";
    case "proactive":
      return "Delegation is set to proactive: start subagents on your own whenever independent or parallel work would finish sooner, without waiting to be asked.";
  }
}

interface BudgetOwner {
  config: { subagents?: { budget?: SubagentBudget; caps?: SubagentCapsConfig } };
}

const budgets = new WeakMap<object, SubagentBudget>();

/**
 * The caps of the task this runtime belongs to: the parent's shared budget for a subagent, a new
 * one for the task itself. The same object serves the runtime's Agent tool and web searches.
 */
export function taskBudgetFor(runtime: BudgetOwner): SubagentBudget {
  const known = budgets.get(runtime);
  if (known) return known;
  const budget = runtime.config.subagents?.budget ?? new SubagentBudget(runtime.config.subagents?.caps);
  budgets.set(runtime, budget);
  return budget;
}

const DELEGATION_TOOL_NAMES: ReadonlySet<string> = new Set(["Agent", "Task", "TeamDispatch", "CsvFanout"]);

/**
 * The tools the model is offered under a delegation mode (specs/subagent-delegation-controls.md):
 * `off` removes every tool that starts a subagent; the other modes keep them and say, in the Agent
 * tool's description, when to use them.
 */
export function applyDelegationMode<T extends { name: string; description?: string }>(
  tools: readonly T[],
  mode: SubagentDelegationMode,
): T[] {
  if (mode === "off") return tools.filter((tool) => !DELEGATION_TOOL_NAMES.has(tool.name));
  const line = delegationModeDescription(mode);
  if (!line) return [...tools];
  return tools.map((tool) =>
    (tool.name === "Agent" || tool.name === "Task") && typeof tool.description === "string"
      ? { ...tool, description: `${tool.description}\n\n${line}` }
      : tool,
  );
}

export function effectiveDelegationMode(
  turnMode: SubagentDelegationMode | undefined,
  taskMode: SubagentDelegationMode | undefined,
): SubagentDelegationMode {
  return turnMode ?? taskMode ?? DEFAULT_SUBAGENT_DELEGATION_MODE;
}

/** What the tool layer needs of the task's caps. */
export interface TaskCapsPort {
  admitWebSearch(): CapRefusal | undefined;
  snapshot(): { running: number; spawns: number; webSearches: number } & ResolvedSubagentCaps;
}
