// Screen-reader front end (specs/tui-v508-terminal-additions.md, "Screen-reader mode"): plain lines
// out, whole lines in. No alternate screen, cursor movement, colours, escape sequences, box drawing
// or animation. Same submitPrompt, permission broker and startup options as the full-screen TUI.
import {
  ASK_USER_QUESTION_TOOL_NAME,
  AskUserQuestionInputSchema,
  SessionEventType,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type SessionEvent,
} from "@orvlet/contracts";
import {
  approvalDecisionLabel,
  approvalPreviewLines,
  approvalRequestDescription,
  createApprovalResult,
  stripTerminalEscapes,
} from "./app-approval.js";
import { approvalDecisions } from "./app-model.js";
import { asRecord, stringField } from "./state.js";
import type { TuiOptions, TuiSelection, TuiSubmitPromptResult } from "./types.js";

const EXIT_WINDOW_MS = 2_000;
/** Text as it may be written in this mode: escape sequences and control characters removed. */
export function screenReaderText(text: string): string {
  return stripTerminalEscapes(text);
}

type LineReader = {
  next(): Promise<string | null>;
  interrupt(handler: (() => void) | null): void;
  /** Ends input: a waiting and every later `next()` returns null. */
  end(): void;
  close(): void;
};

/** Minimal line input in raw mode: printable echo, Backspace, Enter, Ctrl-C, Ctrl-D, Ctrl-U. */
function createLineReader(options: TuiOptions, write: (text: string) => void): LineReader {
  const input = options.stdin;
  const raw = input.isTTY && typeof input.setRawMode === "function";
  if (raw) input.setRawMode(true);
  input.setEncoding("utf8");
  let buffer = "";
  let escape = false;
  const lines: string[] = [];
  let waiter: ((line: string | null) => void) | null = null;
  let onInterrupt: (() => void) | null = null;
  let ended = false;
  const deliver = (line: string | null) => {
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(line);
    } else if (line !== null) lines.push(line);
  };
  const onData = (chunk: string) => {
    for (const char of chunk) {
      if (escape) {
        // Skip the rest of an escape sequence (arrow keys and the like).
        if (/[@-~]/u.test(char) && char !== "[") escape = false;
        continue;
      }
      if (char === "\u001b") escape = true;
      else if (char === "\u0003") {
        buffer = "";
        if (onInterrupt) onInterrupt();
      } else if (char === "\u0004") {
        if (!buffer) {
          ended = true;
          deliver(null);
        }
      } else if (char === "\r" || char === "\n") {
        write("\n");
        const line = buffer;
        buffer = "";
        deliver(line);
      } else if (char === "\u007f" || char === "\b") {
        if (buffer) {
          buffer = [...buffer].slice(0, -1).join("");
          write("\b \b");
        }
      } else if (char === "\u0015") {
        buffer = "";
        write("\n");
      } else if (char >= " ") {
        buffer += char;
        write(char);
      }
    }
  };
  const onEnd = () => {
    ended = true;
    deliver(null);
  };
  input.on("data", onData);
  input.on("end", onEnd);
  input.resume();
  return {
    next: () =>
      lines.length > 0
        ? Promise.resolve(lines.shift()!)
        : ended
          ? Promise.resolve(null)
          : new Promise((resolve) => {
              waiter = resolve;
            }),
    interrupt: (handler) => {
      onInterrupt = handler;
    },
    end: onEnd,
    close: () => {
      input.off("data", onData);
      input.off("end", onEnd);
      if (raw) input.setRawMode(false);
      input.pause();
    },
  };
}

/** Plain-text approval prompt lines (exported for tests). */
export function approvalLines(request: PermissionBrokerRequest): string[] {
  const lines = [`Approval needed for ${request.toolName}: ${screenReaderText(approvalRequestDescription(request) ?? "")}`.trimEnd()];
  // The whole preview, never cut (specs/tool-approvals.md, "CLI TUI approval panel").
  const preview = approvalPreviewLines(request);
  if (preview[0]?.tone === "plain") {
    if (preview.some((line) => line.text)) {
      const [first, ...rest] = preview;
      lines.push(`Command: ${first?.text ?? ""}`, ...rest.map((line) => line.text));
    }
  } else {
    // A file change: the path line, then each line in words instead of colours.
    for (const line of preview) {
      lines.push(line.tone === "addition" ? `Added: ${line.text}` : line.tone === "deletion" ? `Removed: ${line.text}` : line.text);
    }
  }
  approvalDecisions.forEach((decision, index) => lines.push(`${index + 1}. ${approvalDecisionLabel(decision)}`));
  lines.push("Type a number and press Enter.");
  return lines;
}

function eventLine(event: SessionEvent, toolNames: Map<string, string>): string | undefined {
  const payload = asRecord(event.payload);
  const toolCallId = stringField(payload, "toolCallId");
  const toolName = stringField(payload, "toolName") ?? (toolCallId ? toolNames.get(toolCallId) : undefined) ?? "tool";
  if (toolCallId && stringField(payload, "toolName")) toolNames.set(toolCallId, toolName);
  switch (event.type) {
    case SessionEventType.ToolCallStarted:
      return `Running tool ${toolName}.`;
    case SessionEventType.ToolCallResult:
      return `Tool ${toolName} finished.`;
    case SessionEventType.ToolCallError:
      return `Tool ${toolName} failed.`;
    default:
      return undefined;
  }
}

export async function runScreenReaderTui(options: TuiOptions): Promise<number> {
  const write = (text: string) => {
    options.stdout.write(text);
  };
  const say = (line: string) => write(`${screenReaderText(line)}\n`);
  const reader = createLineReader(options, write);
  const prompt = () => write("> ");
  try {
    say("Orvlet screen-reader mode. Plain text, one line at a time.");
    let ready: TuiOptions = options;
    if (options.loadStartupOptions) {
      say("Starting.");
      ready = { ...options, ...(await options.loadStartupOptions()) };
    }
    say(`Model: ${ready.initialModel ?? "unknown"}. Mode: ${ready.initialMode ?? "build"}.`);
    if (ready.modelSetupRequired) say("No model is set up yet. Choose one with /model.");
    for (const problem of ready.preferenceProblems ?? []) say(problem);
    say("Ready. Type a prompt and press Enter. Type /exit to quit.");
    const askNumber = async (count: number, allowEmpty: boolean): Promise<number | null> => {
      for (;;) {
        prompt();
        const line = await reader.next();
        if (line === null) return null;
        const text = line.trim();
        if (!text && allowEmpty) return null;
        const value = Number(text);
        if (Number.isInteger(value) && value >= 1 && value <= count) return value;
        say(`Type a number from 1 to ${count}.`);
      }
    };
    const requestPermission = async (request: PermissionBrokerRequest): Promise<PermissionBrokerResult> => {
      if (request.toolName === ASK_USER_QUESTION_TOOL_NAME) {
        const parsed = AskUserQuestionInputSchema.safeParse(request.input);
        if (!parsed.success) return { decision: "deny", reason: "Invalid AskUserQuestion input", resolvedAt: new Date() };
        const answers: Record<string, string> = {};
        for (const question of parsed.data.questions) {
          say(`Question: ${question.question}`);
          if (question.freeText) {
          say("Type your answer and press Enter, or press Enter alone to skip.");
          prompt();
          const answer = await reader.next();
          if (answer === null) return { decision: "deny", reason: "Input closed", resolvedAt: new Date() };
          if (answer.trim()) answers[question.question] = answer.trim();
          continue;
        }
        question.options.forEach((option, index) => say(`${index + 1}. ${option.label}${option.description ? ` - ${option.description}` : ""}`));
          say("Type a number and press Enter, or press Enter alone to skip.");
          const choice = await askNumber(question.options.length, true);
          if (choice !== null) answers[question.question] = question.options[choice - 1]!.label;
        }
        return { decision: "modify", modifiedInput: { answers, questions: parsed.data.questions }, reason: "Answered in screen-reader mode", resolvedAt: new Date() };
      }
      say("Waiting for your approval.");
      for (const line of approvalLines(request)) say(line);
      for (;;) {
        const choice = await askNumber(approvalDecisions.length, false);
        // End of input denies (the last plain Deny, never the reason entry).
        const decision = choice === null ? "deny" : (approvalDecisions[choice - 1] ?? "deny");
        if (decision !== "deny_with_reason") {
          say(`${approvalDecisionLabel(decision)}.`);
          return createApprovalResult(request, decision);
        }
        say("Type why you deny this and press Enter, or press Enter alone to go back to the choices.");
        prompt();
        const line = await reader.next();
        if (line === null) {
          say("Deny.");
          return createApprovalResult(request, "deny");
        }
        const reason = line.trim();
        if (reason) {
          say("Denied with your reason.");
          return createApprovalResult(request, decision, reason);
        }
        approvalDecisions.forEach((option, index) => say(`${index + 1}. ${approvalDecisionLabel(option)}`));
        say("Type a number and press Enter.");
      }
    };
    const runSelection = async (selection: TuiSelection): Promise<string | null> => {
      say(selection.title ? `${selection.title}: ${selection.prompt}` : selection.prompt);
      if (selection.items.length === 0) {
        say(selection.emptyMessage);
        return null;
      }
      selection.items.forEach((item, index) => say(`${index + 1}. ${item.primary}${item.secondary ? ` - ${item.secondary}` : ""}${item.meta ? ` (${item.meta})` : ""}`));
      say("Type a number and press Enter, or press Enter alone to cancel.");
      const choice = await askNumber(selection.items.length, true);
      return choice === null ? null : selection.items[choice - 1]!.command;
    };
    let lastInterruptAt = 0;
    let pending: string | null = null;
    for (;;) {
      let text = pending;
      pending = null;
      if (text === null) {
        prompt();
        reader.interrupt(() => {
          const now = Date.now();
          if (now - lastInterruptAt <= EXIT_WINDOW_MS) {
            say("");
            say("Goodbye.");
            reader.end();
            return;
          }
          lastInterruptAt = now;
          say("");
          say("Press Ctrl-C again to exit.");
          prompt();
        });
        const line = await reader.next();
        if (line === null) return 0;
        text = line.trim();
      }
      if (!text) continue;
      if (text === "/exit" || text === "/quit") {
        say("Goodbye.");
        return 0;
      }
      const controller = new AbortController();
      reader.interrupt(() => controller.abort());
      const toolNames = new Map<string, string>();
      say("Working.");
      let result: TuiSubmitPromptResult;
      try {
        result = await options.submitPrompt(text, {
          abortSignal: controller.signal,
          onEvent: (event) => {
            const line = eventLine(event, toolNames);
            if (line) say(line);
          },
          requestPermission,
        });
      } catch (error) {
        if (controller.signal.aborted) say("Stopped.");
        else say(`Failed: ${error instanceof Error ? error.message : String(error)}.`);
        continue;
      }
      if (controller.signal.aborted) {
        say("Stopped.");
        continue;
      }
      if (result.response.trim()) {
        say("Orvlet:");
        say(result.response);
      }
      if (result.selection) {
        const command = await runSelection(result.selection);
        if (command) pending = command;
        else say("Cancelled.");
        continue;
      }
      say(result.exitCode === 1 ? "Failed." : "Done.");
    }
  } finally {
    reader.close();
  }
}
