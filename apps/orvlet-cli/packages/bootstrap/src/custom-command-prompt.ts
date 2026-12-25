import {
  expandCustomCommandPrompt,
  expandCustomCommandTemplate,
  formatCustomCommandPrompt,
  type ExecutionPort,
  type SessionId,
  type TraceContext,
} from "@orvlet/contracts";
import type { PreSkillShellHookRegistration } from "@orvlet/shared/cli-and-ops/mcp-skill-and-hooks";
import { loadOrvletCustomCommand, type ListOrvletCustomCommandsOptions } from "./custom-commands.js";
import { expandCustomCommandShellSyntax, runCustomCommandPipe } from "./custom-command-shell-expansion.js";
import { isReservedOrvletSlashCommandName } from "./slash-command-surface.js";

const PIPE_OUTPUT_TOKEN = "$PIPE_OUTPUT";
const ARGUMENT_PLACEHOLDER_PATTERN = /\$ARGUMENTS|\$\d/u;

const CUSTOM_COMMAND_NOT_FOUND_PATTERN = /not found/i;
const PROMPT_CUSTOM_COMMAND_PATTERN = /^\/([^\s]+)(?:\s+([\s\S]*))?$/;

interface ResolveOrvletCustomCommandPromptOptions extends ListOrvletCustomCommandsOptions {
  /**
   * Command names this session refuses, in addition to the reserved names of
   * `isReservedOrvletSlashCommandName`. The only current use is `workflow` while dynamic workflows
   * are disabled. It is a name rather than a path because `workflow` comes from the bundled
   * orvlet-guide plugin, whose files live in the plugin cache, so the caller has no stable path.
   */
  disabledCommandNames?: readonly string[];
  executionPort?: ExecutionPort;
  /**
   * `skills.inlineShell` (specs/skill-run-settings.md, "Inline shell"): `false` loads command
   * bodies as plain text: `!` blocks and `pipe:` scripts do not run. Absent or `true` runs them.
   */
  inlineShell?: boolean;
  preSkillShellHooks?: readonly PreSkillShellHookRegistration[];
  sessionId?: SessionId;
  signal?: AbortSignal;
  traceContext?: TraceContext;
}

export async function resolveOrvletCustomCommandPrompt(
  input: string,
  options: ResolveOrvletCustomCommandPromptOptions = {},
): Promise<string | undefined> {
  const invocation = parsePromptCustomCommandInvocation(input);
  if (!invocation || isReservedOrvletSlashCommandName(invocation.name)) {
    return undefined;
  }
  // Minimal entry point: this is where `/name` becomes the only entry for a command lookup, and it is also where the retained word is judged to have fallen through.
  // put in load: the order blocked by the gate is not even read from the document; returning undefined means "the order does not exist"
  // The upper-level input facade sends the original text as a normal prompt to the model, so there will be no half-open clues.
  if (options.disabledCommandNames?.includes(invocation.name)) {
    return undefined;
  }

  try {
    const command = await loadOrvletCustomCommand({
      ...options,
      name: invocation.name,
    });
    if (options.executionPort && options.inlineShell !== false) {
      // Called slash command: replace the output and avoid the unsupported error
      // in turn, throw before creating to make the UI stop the long "thinking."
      //
      // Reuses the underlying template/format functions and not expandCustomCommandPrompt:
      // The latter, inside detectUnsupportedDynamicSyntax, will flag the `!` line as an error and flag the path as an error
      // To support shell enablement, expandCustomCommandShellSyntax is the entry point only between expandCustomCommandTemplate and
      // formatCustomCommandPrompt.
      // A `pipe:` command sends its arguments to the script; they are not appended to the body.
      const pipe = command.metadata.pipe?.trim();
      const expanded = expandCustomCommandTemplate({
        args: pipe && !ARGUMENT_PLACEHOLDER_PATTERN.test(command.content) ? "" : invocation.args,
        command,
      });
      const expandedBody = await expandCustomCommandShellSyntax({
        command,
        content: expanded.body,
        executionPort: options.executionPort,
        preSkillShellHooks: options.preSkillShellHooks,
        sessionId: options.sessionId,
        signal: options.signal,
        traceContext: options.traceContext,
        workingDirectory: options.workingDirectory ?? process.cwd(),
      });
      // The script's output is placed after `!` expansion, so it cannot add expansions of its own.
      const body = pipe
        ? placePipeOutput(
            expandedBody,
            await runCustomCommandPipe({
              command,
              executionPort: options.executionPort,
              preSkillShellHooks: options.preSkillShellHooks,
              sessionId: options.sessionId,
              signal: options.signal,
              stdin: invocation.args,
              traceContext: options.traceContext,
              workingDirectory: options.workingDirectory ?? process.cwd(),
            }),
          )
        : expandedBody;
      return formatCustomCommandPrompt({
        argumentCount: expanded.argumentCount,
        body,
        command,
        usedArgumentsPlaceholder: expanded.usedArgumentsPlaceholder,
      }).prompt;
    }
    if (options.inlineShell === false) {
      // Shell syntax stays in the body as text; nothing runs and nothing is refused.
      const plain = expandCustomCommandTemplate({ args: invocation.args, command });
      return formatCustomCommandPrompt({
        argumentCount: plain.argumentCount,
        body: plain.body,
        command,
        usedArgumentsPlaceholder: plain.usedArgumentsPlaceholder,
      }).prompt;
    }
    return expandCustomCommandPrompt({
      args: invocation.args,
      command,
    }).prompt;
  } catch (error) {
    if (error instanceof Error && CUSTOM_COMMAND_NOT_FOUND_PATTERN.test(error.message)) {
      return undefined;
    }
    throw error;
  }
}

function parsePromptCustomCommandInvocation(input: string): { args: string; name: string } | null {
  const match = PROMPT_CUSTOM_COMMAND_PATTERN.exec(input.trim());
  if (!match?.[1]) {
    return null;
  }
  return {
    args: match[2]?.trim() ?? "",
    name: match[1].toLowerCase(),
  };
}

/** Replaces `$PIPE_OUTPUT`, or appends the output as a fenced block when the body has none. */
function placePipeOutput(body: string, output: string): string {
  if (body.includes(PIPE_OUTPUT_TOKEN)) return body.split(PIPE_OUTPUT_TOKEN).join(output);
  const fence = output.includes("```") ? "````" : "```";
  return `${body.trimEnd()}\n\n${fence}\n${output}\n${fence}`;
}
