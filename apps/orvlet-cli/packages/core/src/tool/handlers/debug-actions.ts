// Debug tool actions: input → DebugToolPort call → result text (specs/debugging.md "Tool").

import {
  DEBUG_TIMEOUT_DEFAULT_SECONDS,
  DEBUG_TIMEOUT_MAX_SECONDS,
  DEBUG_TIMEOUT_MIN_SECONDS,
  type DebugInput,
  type DebugResult,
  type DebugResumeKind,
  type DebugSandboxRequest,
  type DebugSessionSummary,
  type DebugToolOutput,
  type DebugToolPort,
} from "@orvlet/contracts";
import type { CommandSandboxState } from "@orvlet/shared/command-sandbox";
import { resolveWorkspacePath } from "../path-policy.js";
import type { ToolExecutionContext, ToolHandlerFailure } from "../types.js";
import { resolveBashSandboxEnforcement, resolveCommandSandboxState } from "./bash-command-sandbox.js";
import {
  capDebugText,
  formatBreakpoint,
  formatFrame,
  formatHeader,
  formatScope,
  formatSessions,
  formatSnapshot,
  formatThread,
  formatVariable,
  section,
  trimOutput,
} from "./debug-format.js";

const DEBUG_FAILURE_CODE = 1;
const DEFAULT_STACK_LEVELS = 20;

const RESUME_KINDS: Partial<Record<DebugInput["action"], DebugResumeKind>> = {
  continue: "continue",
  step_over: "next",
  step_in: "stepIn",
  step_out: "stepOut",
};

interface Formatted {
  text: string;
  status?: DebugToolOutput["status"];
  session?: DebugSessionSummary;
}

export async function runDebugAction(
  input: DebugInput,
  port: DebugToolPort,
  context: ToolExecutionContext,
): Promise<DebugToolOutput | ToolHandlerFailure> {
  const seconds = timeoutSecondsOf(input);
  const options = { timeoutMs: seconds * 1000, signal: context.abortSignal };
  const root = context.workspaceRoot;
  const selector = input.session_id === undefined ? {} : { sessionId: input.session_id };
  const path = (value: string) =>
    resolveWorkspacePath({ inputPath: value, operation: "read", workingDirectory: context.workingDirectory, workspaceRoot: root });
  const header = (): string | undefined => {
    const session = port.describe(selector);
    return session ? formatHeader(session, root) : undefined;
  };

  let formatted: DebugResult<Formatted>;
  switch (input.action) {
    case "launch":
    case "attach": {
      // launch with file+line or function sets that breakpoint first (the model often passes it here).
      if (input.action === "launch" && ((input.file !== undefined && input.line !== undefined) || input.function !== undefined)) {
        const breakpoint = await port.setBreakpoint(breakpointRequest(input, path), options);
        if (breakpoint.status === "failed") return { result: false, errorCode: DEBUG_FAILURE_CODE, message: breakpoint.message };
      }
      const sandboxState = await resolveCommandSandboxState(context);
      const sandbox = sandboxRequest(sandboxState, context);
      const cwd = input.cwd === undefined ? context.workingDirectory : path(input.cwd);
      const common = {
        cwd,
        workspaceRoot: root,
        ...(input.adapter ? { adapter: input.adapter } : {}),
        ...(sandbox ? { sandbox } : {}),
      };
      const result =
        input.action === "launch"
          ? await port.launch(
              {
                ...common,
                program: path(input.program!),
                ...(input.args ? { args: input.args } : {}),
                ...(input.stop_on_entry === undefined ? {} : { stopOnEntry: input.stop_on_entry }),
              },
              options,
            )
          : await port.attach(
              {
                ...common,
                ...(input.pid === undefined ? {} : { pid: input.pid }),
                ...(input.host === undefined ? {} : { host: input.host }),
                ...(input.port === undefined ? {} : { port: input.port }),
              },
              options,
            );
      formatted = map(result, (snapshot) => ({ text: formatSnapshot(snapshot, root, seconds), session: snapshot.session }));
      if (formatted.status === "failed" && sandbox) formatted = { ...formatted, message: `${formatted.message}\n${sandboxNote(sandbox)}` };
      if (formatted.status === "ok" && sandboxState?.settingsError) {
        formatted.value.text += `\n[Command sandbox] ${sandboxState.settingsError} The debugger ran without the sandbox.`;
      }
      break;
    }
    case "set_breakpoint":
    case "remove_breakpoint": {
      const request = breakpointRequest(input, path);
      const result =
        input.action === "set_breakpoint" ? await port.setBreakpoint(request, options) : await port.removeBreakpoint(request, options);
      formatted = map(result, (items) => ({
        text:
          items.length === 0
            ? "No breakpoints are set."
            : section("Breakpoints", items.map((item) => formatBreakpoint(item, root))).join("\n"),
      }));
      break;
    }
    case "continue":
    case "step_over":
    case "step_in":
    case "step_out":
    case "pause": {
      const thread = input.thread_id === undefined ? {} : { threadId: input.thread_id };
      const result =
        input.action === "pause"
          ? await port.pause({ ...selector, ...thread }, options)
          : await port.resume({ ...selector, ...thread, kind: RESUME_KINDS[input.action]! }, options);
      formatted = map(result, (outcome) => ({
        text: formatSnapshot(outcome, root, seconds),
        session: outcome.session,
        status: outcome.outcome === "running" ? "running" : "ok",
      }));
      break;
    }
    case "threads":
      formatted = map(await port.threads(selector, options), (threads) => ({
        text: join(header(), section("Threads", threads.map(formatThread))),
      }));
      break;
    case "stack_trace": {
      const request = { ...selector, levels: input.levels ?? DEFAULT_STACK_LEVELS, ...(input.thread_id === undefined ? {} : { threadId: input.thread_id }) };
      formatted = map(await port.stackTrace(request, options), (trace) => {
        const more = trace.totalFrames !== undefined && trace.totalFrames > trace.frames.length ? [`(${trace.frames.length} of ${trace.totalFrames} frames; raise levels for more)`] : [];
        return { text: join(header(), section(`Stack (thread ${trace.threadId})`, trace.frames.map((frame) => formatFrame(frame, root))), more) };
      });
      break;
    }
    case "scopes":
      formatted = map(await port.scopes({ ...selector, ...(input.frame_id === undefined ? {} : { frameId: input.frame_id }) }, options), (scopes) => ({
        text: join(header(), section(`Scopes (frame ${scopes.frameId})`, scopes.scopes.map(formatScope))),
      }));
      break;
    case "variables":
      formatted = map(await port.variables({ ...selector, variablesReference: input.variables_reference! }, options), (variables) => ({
        text: join(header(), variables.length === 0 ? ["No variables."] : section("Variables", variables.map(formatVariable))),
      }));
      break;
    case "evaluate": {
      const request = { ...selector, expression: input.expression!, ...(input.frame_id === undefined ? {} : { frameId: input.frame_id }) };
      formatted = map(await port.evaluate(request, options), (value) => ({
        text: join(header(), section("Result", [formatVariable({ name: input.expression!, value: value.result, variablesReference: value.variablesReference, ...(value.type ? { type: value.type } : {}) })])),
      }));
      break;
    }
    case "output":
      formatted = map(port.output(selector), (read) => ({
        session: read.session,
        text: join(
          formatHeader(read.session, root),
          read.dropped ? ["(older output was dropped; the buffer keeps the last 64 KiB)"] : [],
          read.text ? section("Output", trimOutput(read.text)) : ["No new output."],
        ),
      }));
      break;
    case "terminate":
      formatted = map(await port.terminate(options), (sessions) => ({ text: `Terminated.\n${formatSessions(sessions, root)}` }));
      break;
    case "sessions":
      formatted = { status: "ok", value: { text: formatSessions(port.sessions(), root) } };
      break;
  }

  if (formatted.status === "failed") {
    return { result: false, errorCode: DEBUG_FAILURE_CODE, message: formatted.message };
  }
  const capped = capDebugText(formatted.value.text);
  const session = formatted.value.session ?? port.describe(selector);
  return {
    action: input.action,
    status: formatted.value.status ?? "ok",
    text: capped.text,
    truncated: capped.truncated,
    ...(session ? { sessionId: session.id, adapter: session.adapter, state: session.state } : {}),
  };
}

function breakpointRequest(input: DebugInput, path: (value: string) => string) {
  return {
    ...(input.function === undefined && input.file !== undefined ? { path: path(input.file), line: input.line! } : {}),
    ...(input.function === undefined ? {} : { functionName: input.function }),
    ...(input.condition === undefined ? {} : { condition: input.condition }),
    ...(input.hit_condition === undefined ? {} : { hitCondition: input.hit_condition }),
  };
}

/** The action's `timeout` in seconds, clamped to 5–300 (default 30). */
export function timeoutSecondsOf(input: unknown): number {
  const raw = typeof input === "object" && input !== null ? (input as { timeout?: unknown }).timeout : undefined;
  const value = typeof raw === "number" && Number.isFinite(raw) ? raw : DEBUG_TIMEOUT_DEFAULT_SECONDS;
  return Math.min(Math.max(value, DEBUG_TIMEOUT_MIN_SECONDS), DEBUG_TIMEOUT_MAX_SECONDS);
}

function map<T>(result: DebugResult<T>, format: (value: T) => Formatted): DebugResult<Formatted> {
  return result.status === "ok" ? { status: "ok", value: format(result.value) } : result;
}

function join(...parts: Array<string | readonly string[] | undefined>): string {
  return parts.flatMap((part) => (part === undefined ? [] : typeof part === "string" ? [part] : part)).join("\n");
}

function sandboxRequest(state: CommandSandboxState | undefined, context: ToolExecutionContext): DebugSandboxRequest | undefined {
  const enforcement = resolveBashSandboxEnforcement({}, context, state);
  if (!enforcement || !state || (state.enforcement !== "seatbelt" && state.enforcement !== "bubblewrap")) return undefined;
  return {
    enforcement: state.enforcement,
    mode: enforcement.mode,
    // Only Bash commands get the allowlist proxy; the debugger treats `allowlist` as `off`.
    network: enforcement.network === "on" ? "on" : "off",
    workspaceRoot: context.workspaceRoot,
    ...(enforcement.additionalWorkspaceRoots
      ? { additionalWorkspaceRoots: enforcement.additionalWorkspaceRoots }
      : {}),
    ...(enforcement.extraWritableRoots ? { extraWritableRoots: enforcement.extraWritableRoots } : {}),
  };
}

function sandboxNote(sandbox: DebugSandboxRequest): string {
  return `[Command sandbox] The debugger ran inside the command sandbox (${sandbox.mode}, network ${sandbox.network}), which may have blocked it. Debugging outside the sandbox needs a different mode for this project in Settings > Command sandbox; Orvlet does not retry without it.`;
}
