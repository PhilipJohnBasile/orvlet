// Tool calls a RunCode program makes (specs/programmatic-tool-calling.md, "Every call goes
// through the executor"). Each call is an ordinary executor call with the parent call's offered
// tools (minus the ones programs never run), so the offered-tool gate, hooks, permissions and
// approvals apply unchanged. The parent's deadline is paused while a nested call runs.
import type { Model, TraceContext } from "@orvlet/contracts";
import { resolveToolEntryModelContract } from "../model-contract.js";
import { nestedRunCodeFileMutations } from "./run-code-auto-rollback-row-1165.js";
import { modelContentToProgramText, selectProgramTools } from "../run-code/program-tools.js";
import { isRoutineReplayableTool } from "../handlers/routines.js";
import type {
  ExecutableToolCall,
  NestedToolCallPort,
  NestedToolCallResult,
  ToolExecutionResult,
} from "../types.js";
import type { ToolDeadline } from "./timeout.js";
import type { ToolExecuteOptions, ToolExecutorDeps } from "./types.js";

export interface NestedToolCallPortInput {
  deps: ToolExecutorDeps;
  parentToolCallId: string;
  /** The parent call's offered set; absent for runtime calls (then the model-visible tools). */
  offeredToolNames: ReadonlySet<string> | undefined;
  deadline: ToolDeadline;
  parentSignal: AbortSignal;
  model: Model | undefined;
  traceContext: TraceContext;
  options: ToolExecuteOptions | undefined;
  execute: (call: ExecutableToolCall, options: ToolExecuteOptions) => Promise<ToolExecutionResult>;
  /** `routine`: offered browser/computer-use actions; `read`: only the already-offered Read tool. */
  selection?: "program" | "routine" | "read";
}

export function createNestedToolCallPort(input: NestedToolCallPortInput): NestedToolCallPort {
  const { deps } = input;
  const offered =
    input.offeredToolNames ??
    new Set(
      deps.registry.list().filter((name) => deps.registry.getMetadata(name)?.providerVisible !== false),
    );
  const lookup = (name: string) => {
    const entry = deps.registry.get(name);
    return entry ? resolveToolEntryModelContract(entry, { model: input.model }) : undefined;
  };
  const tools = input.selection === "read" ? selectProgramTools(offered, lookup).filter((tool) => tool.name === "Read") : input.selection === "routine" ? selectRoutineTools(offered, lookup) : selectProgramTools(offered, lookup);
  const programOffered: ReadonlySet<string> = new Set(tools.map((tool) => tool.name));
  let sequence = 0;

  return {
    tools,
    async call(name, toolInput, signal): Promise<NestedToolCallResult> {
      sequence += 1;
      const callSequence = sequence;
      const id = `${input.parentToolCallId}:${callSequence}`;
      const startedAt = Date.now();
      input.deadline.pause();
      try {
        const result = await input.execute(
          { id, name, input: toolInput },
          {
            ...(input.options?.automationTurn ? { automationTurn: true } : {}),
            ...(input.options?.turnOrigin ? { turnOrigin: input.options.turnOrigin } : {}),
            ...(input.options?.subagentModelOverride
              ? { subagentModelOverride: input.options.subagentModelOverride }
              : {}),
            ...(input.model ? { model: input.model } : {}),
            signal: signal ? AbortSignal.any([signal, input.parentSignal]) : input.parentSignal,
            traceContext: input.traceContext,
            offeredToolNames: programOffered,
          },
        );
        const fileMutations = result.success ? nestedRunCodeFileMutations(result.output) : [];
        return {
          ok: result.success,
          toolName: result.toolName,
          text: result.success ? successText(result) : failureText(result),
          durationMs: result.durationMs ?? Date.now() - startedAt,
          sequence: callSequence,
          ...(fileMutations.length > 0 ? { fileMutations } : {}),
        };
      } finally {
        input.deadline.resume();
      }
    },
  };
}

/** The offered browser and computer-use action tools a routine may replay. */
function selectRoutineTools(
  offered: Iterable<string>,
  lookup: (name: string) => import("../types.js").ToolEntry | undefined,
): import("../types.js").NestedToolDescriptor[] {
  const byName = new Map<string, import("../types.js").NestedToolDescriptor>();
  for (const name of offered) {
    if (!isRoutineReplayableTool(name) || byName.has(name)) continue;
    const entry = lookup(name);
    if (!entry || entry.metadata.providerVisible === false) continue;
    byName.set(name, { name, inputSchema: entry.inputSchema });
  }
  return [...byName.values()];
}

function successText(result: ToolExecutionResult): string {
  return modelContentToProgramText(result.modelContent ?? result.serialization?.content ?? "");
}

function failureText(result: ToolExecutionResult): string {
  const content = modelContentToProgramText(result.modelContent);
  const text = content.trim().length > 0 ? content : (result.error?.message ?? "The tool call failed.");
  return text
    .replace(/^<tool_use_error>\s*/u, "")
    .replace(/\s*<\/tool_use_error>$/u, "")
    .replace(/^Error: /u, "");
}
