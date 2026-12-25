import { isDeepStrictEqual } from "node:util";
import { createAgentEpisodeGuard, repositoryTestVerdict } from "@orvlet/shared/agent-harness-guards";
import type { ModelToolContract, TraceContext } from "@orvlet/contracts";
import { nestedRunCodeFileMutations } from "./executor/run-code-auto-rollback-row-1165.js";
import { z } from "zod";
import type { ToolExecutionResult } from "./types.js";

export interface RepositoryEpisodePolicy {
  maxDispatches: number;
  toolCaps: Readonly<Record<string, number>>;
}

const policies = new WeakMap<object, RepositoryEpisodePolicy>();
const active = new WeakMap<object, RepositoryToolEpisode>();
const editors = new Set(["Edit", "Write", "ApplyPatch", "HashlineEdit", "ast_edit", "edit_files_batch"]);
const argumentsSchema = z.record(z.string(), z.json());
const pytestReceipt = z.object({ ran: z.int().nonnegative(), failed: z.int().nonnegative(), exitCode: z.int() });
/** A trusted repository harness sets its caps before starting a user turn. */
export function configureRepositoryToolEpisode(runtime: { executeTurn(prompt: string): Promise<unknown> }, policy: RepositoryEpisodePolicy) {
  policies.set(runtime, structuredClone(policy));
  return () => active.get(runtime)?.state();
}

export function beginRepositoryToolEpisode(runtime: object, executor: object, turnId: string, requested?: readonly string[]): void {
  const policy = policies.get(runtime);
  active.get(runtime)?.close();
  active.delete(executor);
  active.delete(runtime);
  if (!policy && !requested?.some(name => name === "run_pytest" || name === "edit_files_batch")) return;
  const episode = new RepositoryToolEpisode(turnId, policy);
  active.set(runtime, episode);
  active.set(executor, episode);
}

export function repositoryToolEpisode(executor: object): RepositoryToolEpisode | undefined {
  return active.get(executor);
}

function appliedMutation(output: unknown): boolean {
  if (nestedRunCodeFileMutations(output).some(file => file.originalFile !== file.content)) return true;
  const edit = z.object({ oldString: z.string(), newString: z.string(), originalFile: z.string(), structuredPatch: z.array(z.unknown()).min(1) }).safeParse(output);
  return edit.success && edit.data.oldString !== edit.data.newString;
}

export class RepositoryToolEpisode {
  private guard?: ReturnType<typeof createAgentEpisodeGuard>;
  private bytes = "";
  private closed = false;
  private editing = false;
  private requestSpan?: string;
  private modelTurn = -1;
  private lastDuplicateTurn = -1;
  private duplicateSteps = 0;
  private productiveTurn = -1;
  private consecDedupedZeroEdit = 0;
  private verdict = repositoryTestVerdict(0, 0, 1);

  constructor(readonly turnId: string, private readonly policy?: RepositoryEpisodePolicy) {}

  close(): void { this.closed = true; }

  toolsForRequest(
    tools: readonly ModelToolContract[],
    trace: TraceContext,
    authoritativeModelTurn?: number,
  ): ModelToolContract[] {
    if (trace.turnId !== this.turnId) throw new Error("Stale repository episode request.");
    if (this.state().aborted) throw new Error("Repository episode stopped after repeated zero-edit refusals.");
    if (!this.guard) {
      const caps = this.policy?.toolCaps;
      const selected = caps ? tools.filter(tool => Object.hasOwn(caps, tool.name)) : tools;
      if (selected.some(tool => tool.execute || tool.executionMode === "providerNative" || tool.providerNative)) {
        throw new Error("Repository episode tools must dispatch through the local executor.");
      }
      const names = selected.map(tool => tool.name);
      this.bytes = JSON.stringify(selected);
      const policy = this.policy ?? { maxDispatches: 4096, toolCaps: Object.fromEntries(names.map(name => [name, 4096])) };
      this.guard = createAgentEpisodeGuard(this.bytes, [{ name: "repository", ...policy }],
        names.filter(name => editors.has(name)), "model-turn");
    }
    if (trace.spanId !== this.requestSpan) {
      const nextTurn =
        typeof authoritativeModelTurn === "number" && Number.isSafeInteger(authoritativeModelTurn) && authoritativeModelTurn >= 0
          ? Math.max(authoritativeModelTurn, this.modelTurn + 1)
          : this.modelTurn + 1;
      this.bytes = this.guard.toolsForTurn(this.bytes, nextTurn);
      this.modelTurn = nextTurn;
      this.requestSpan = trace.spanId;
    }
    return JSON.parse(this.bytes) as ModelToolContract[];
  }

  /** Bind nested calls to their originating model request even when they run asynchronously. */
  bind(trace: TraceContext | undefined) {
    const turn = trace?.turnId === this.turnId && trace?.spanId === this.requestSpan ? this.modelTurn : -1;
    return (name: string, input: unknown) => this.admit(turn, name, input);
  }

  private admit(turn: number, name: string, input: unknown) {
    const guard = this.guard;
    if (!guard || turn !== this.modelTurn || this.state().aborted) {
      return { status: "refused" as const, notice: "Repository episode is stopped or the tool call is stale." };
    }
    if (this.editing) return { status: "refused" as const, notice: "A repository edit is already in progress." };
    const epoch = guard.state().editEpoch;
    let raw: string;
    try { raw = JSON.stringify(input); }
    catch { raw = ""; }
    const permit = guard.dispatch(name, raw, argumentsSchema, turn);
    if (permit.status !== "admitted") {
      if (permit.notice.startsWith("Repeated tool call")) {
        this.consecDedupedZeroEdit++;
        if (this.lastDuplicateTurn !== turn && this.productiveTurn !== turn) {
          this.duplicateSteps = this.lastDuplicateTurn === turn - 1 ? this.duplicateSteps + 1 : 1;
          this.lastDuplicateTurn = turn;
        }
      } else {
        this.consecDedupedZeroEdit = 0;
      }
      return this.state().aborted ? { ...permit, status: "aborted" as const } : permit;
    }
    this.consecDedupedZeroEdit = 0;
    this.duplicateSteps = 0;
    this.productiveTurn = turn;
    const editor = editors.has(name);
    if (editor) this.editing = true;
    let settled = false;
    return {
      status: "admitted" as const,
      check: (actualInput: unknown) => {
        if (this.state().aborted || this.modelTurn !== turn || guard.state().editEpoch !== epoch || !isDeepStrictEqual(actualInput, permit.value)) {
          throw new Error("The admitted repository tool arguments or model turn changed.");
        }
      },
      complete: (result?: Pick<ToolExecutionResult, "success" | "output">) => {
        if (settled) return;
        settled = true;
        if (editor) this.editing = false;
        const edited = result?.success && editor && appliedMutation(result.output);
        if (!guard.complete(permit.ticket, edited ? "edited" : result?.success ? "success" : "failed")) return;
        if (edited) {
          this.consecDedupedZeroEdit = 0;
          this.lastDuplicateTurn = -1;
          this.verdict = repositoryTestVerdict(0, 0, 1);
        } else if (name === "run_pytest") {
          const parsed = pytestReceipt.safeParse(result?.output);
          this.verdict = parsed.success && parsed.data.failed <= parsed.data.ran
            ? repositoryTestVerdict(parsed.data.ran, parsed.data.failed, result?.success ? parsed.data.exitCode : 1)
            : repositoryTestVerdict(0, 0, 1);
        }
      },
    };
  }

  state() {
    const guard = this.guard?.state();
    return {
      editEpoch: guard?.editEpoch ?? 0,
      repoTestsRan: this.verdict.repo_tests_ran,
      repoTestsOk: this.verdict.repo_tests_ok,
      consecDedupedZeroEdit: this.consecDedupedZeroEdit,
      aborted: this.closed || guard?.aborted === true || ((guard?.editEpoch ?? 0) > 0 && this.duplicateSteps >= 3),
    };
  }
}
