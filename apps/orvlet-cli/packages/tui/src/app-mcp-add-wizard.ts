// `/mcp-add`: a guided wizard in the terminal that adds a custom MCP server (specs/headless-cli.md, "MCP setup wizard").
// It asks four questions with the TUI's own question panel, builds the same arguments `orvlet mcp add` takes, and the host
// runs that command, so validation, the project-trust rule and "already exists" are the CLI's, never a second copy.
import type { AskUserQuestionInput, PermissionBrokerRequest } from "@orvlet/contracts";

export const MCP_ADD_COMMAND = /^\s*\/mcp-add\s*$/iu;

const Q_KIND = "How does the MCP server run?";
const Q_NAME = "What should the server be called?";
const Q_TARGET = "What is its address or command?";
const Q_SCOPE = "Where should it be saved?";

export const MCP_ADD_QUESTIONS: AskUserQuestionInput = {
  questions: [
    {
      question: Q_KIND,
      header: "Kind",
      multiSelect: false,
      options: [
        { label: "Command", description: "A program on this Mac that Orvlet starts (stdio)." },
        { label: "Web address", description: "An http or https endpoint (streamable HTTP)." },
      ],
    },
    {
      question: Q_NAME,
      header: "Name",
      multiSelect: false,
      options: [
        { label: "Type it", description: "Press o, type the name (letters, digits, - and _), then Enter." },
        { label: "Cancel", description: "Stop without adding anything." },
      ],
    },
    {
      question: Q_TARGET,
      header: "Target",
      multiSelect: false,
      options: [
        { label: "Type it", description: "Press o, type the command with its arguments or the https:// address, then Enter." },
        { label: "Cancel", description: "Stop without adding anything." },
      ],
    },
    {
      question: Q_SCOPE,
      header: "Scope",
      multiSelect: false,
      options: [
        { label: "User", description: "Every project on this Mac (~/.orvlet/cli/config.json)." },
        { label: "Project", description: "This folder only (.orvlet/config.json; the folder must be trusted)." },
      ],
    },
  ],
};

/** A request for the TUI's own question panel; these ids never reach the agent core. */
export function mcpAddPermissionRequest(): PermissionBrokerRequest {
  const id = `mcp-add-${Date.now().toString(36)}`;
  return {
    requestId: id,
    sessionId: id,
    traceId: id,
    toolCallId: id,
    toolName: "AskUserQuestion",
    input: MCP_ADD_QUESTIONS,
    mode: "build",
    ruleId: "tui.local.mcp-add",
    reason: "Guided MCP setup",
    riskLevel: "low",
  } as unknown as PermissionBrokerRequest;
}

export type McpAddPlan = { ok: true; argv: string[]; summary: string } | { ok: false; message: string };

/** Splits a command line honouring single and double quotes; no shell, no expansion. */
export function splitCommandLine(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | undefined;
  let started = false;
  for (const char of text.trim()) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/u.test(char)) {
      if (started || current) parts.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started || current) parts.push(current);
  return parts;
}

/** The `orvlet mcp add` arguments for the wizard's answers, or why they cannot be used. */
export function planMcpAdd(answers: Readonly<Record<string, string>>): McpAddPlan {
  const kind = answers[Q_KIND];
  const name = (answers[Q_NAME] ?? "").trim();
  const target = (answers[Q_TARGET] ?? "").trim();
  const scope = (answers[Q_SCOPE] ?? "User").toLowerCase() === "project" ? "project" : "user";
  if (!kind || !name || !target || name === "Cancel" || target === "Cancel" || name.startsWith("Type it") || target.startsWith("Type it")) {
    return { ok: false, message: "MCP setup cancelled; nothing was added." };
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(name)) {
    return { ok: false, message: "A server name uses letters, digits, - and _ (at most 64). Nothing was added." };
  }
  if (kind === "Web address") {
    return { ok: true, argv: ["add", name, "--scope", scope, "--url", target], summary: `${name} (${scope}): ${target}` };
  }
  const words = splitCommandLine(target);
  if (words.length === 0) return { ok: false, message: "Give the command to start the server. Nothing was added." };
  return { ok: true, argv: ["add", name, "--scope", scope, "--", ...words], summary: `${name} (${scope}): ${target}` };
}
