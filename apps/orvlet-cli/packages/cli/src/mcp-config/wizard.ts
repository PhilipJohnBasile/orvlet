// Guided `/mcp add` wizard (specs/headless-cli.md, "MCP setup wizard"): a pure state machine. Each answer
// moves one step; the finished wizard yields the argv of `orvlet mcp add`, so the write goes through the
// same parser, validation, folder-trust check and file writer as the command line.
import { MCP_SERVER_NAME_PATTERN } from "./parse.js";

export type WizardStep = "name" | "transport" | "command" | "url" | "scope" | "extras" | "review";

export interface WizardState {
  step: WizardStep;
  name?: string;
  transport?: "stdio" | "http" | "sse";
  command?: string[];
  url?: string;
  scope?: "user" | "project";
  /** KEY=VALUE (command servers) or "Name: value" (URL servers). Values are secrets: never shown back. */
  extras: string[];
}

export interface WizardPrompt {
  title: string;
  help: string;
  /** The answer is a secret: masked while typing, kept out of the transcript and history. */
  secret: boolean;
}

export type WizardOutcome =
  | { kind: "prompt"; state: WizardState; prompt: WizardPrompt; error?: string }
  | { kind: "cancelled" }
  | { kind: "done"; argv: string[] };

export interface WizardContext {
  /** Whether the current folder is trusted for project-scope writes. */
  projectTrusted: boolean;
}

export function startWizard(): WizardOutcome {
  const state: WizardState = { step: "name", extras: [] };
  return { kind: "prompt", state, prompt: promptFor(state) };
}

/** Splits a command line on spaces, honouring single and double quotes. */
export function splitCommandLine(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | undefined;
  let started = false;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/u.test(ch)) {
      if (started || current) parts.push(current);
      current = "";
      started = false;
    } else {
      current += ch;
    }
  }
  if (started || current) parts.push(current);
  return parts;
}

function promptFor(state: WizardState): WizardPrompt {
  switch (state.step) {
    case "name":
      return { title: "Server name", help: "Letters, digits, - and _ (up to 64). Type cancel to stop.", secret: false };
    case "transport":
      return { title: "Transport", help: "stdio (a local command), http or sse (a URL).", secret: false };
    case "command":
      return { title: "Command and arguments", help: "For example: npx -y @scope/server --flag", secret: false };
    case "url":
      return { title: "Server URL", help: "An http:// or https:// address.", secret: false };
    case "scope":
      return { title: "Scope", help: "user (all folders) or project (this folder, must be trusted).", secret: false };
    case "extras":
      return state.transport === "stdio"
        ? { title: "Environment variable (optional)", help: "KEY=VALUE, hidden as you type. Type done when finished.", secret: true }
        : { title: "Header (optional)", help: "Name: value, hidden as you type. Type done when finished.", secret: true };
    case "review":
      return { title: "Add this server?", help: `${reviewText(state)}\nType yes to write it, or cancel.`, secret: false };
  }
}

/** The entry as it will be written, with every env and header value hidden. */
export function reviewText(state: WizardState): string {
  const target =
    state.transport === "stdio"
      ? `command: ${(state.command ?? []).join(" ")}`
      : `url: ${state.url ?? ""} (${state.transport})`;
  const extras = state.extras.map((extra) => `${extra.split(/[=:]/u)[0]?.trim()} = ****`);
  return [
    `name: ${state.name}`,
    `scope: ${state.scope}`,
    target,
    ...(extras.length > 0 ? [`${state.transport === "stdio" ? "env" : "headers"}: ${extras.join(", ")}`] : []),
  ].join("\n");
}

export function wizardArgv(state: WizardState): string[] {
  const argv = ["add", state.name ?? "", "--scope", state.scope ?? "user"];
  if (state.transport === "stdio") {
    for (const extra of state.extras) argv.push("--env", extra);
    argv.push("--", ...(state.command ?? []));
  } else {
    argv.push("--url", state.url ?? "", "--transport", state.transport ?? "http");
    for (const extra of state.extras) argv.push("--header", extra);
  }
  return argv;
}

export function advanceWizard(state: WizardState, rawAnswer: string, context: WizardContext): WizardOutcome {
  const answer = rawAnswer.trim();
  if (/^(cancel|quit|exit)$/iu.test(answer)) return { kind: "cancelled" };
  const retry = (error: string): WizardOutcome => ({ kind: "prompt", state, prompt: promptFor(state), error });
  const next = (patch: Partial<WizardState>): WizardOutcome => {
    const updated = { ...state, ...patch };
    return { kind: "prompt", state: updated, prompt: promptFor(updated) };
  };
  switch (state.step) {
    case "name":
      return MCP_SERVER_NAME_PATTERN.test(answer)
        ? next({ name: answer, step: "transport" })
        : retry("Use 1 to 64 letters, digits, - or _.");
    case "transport": {
      const value = answer.toLowerCase();
      if (value !== "stdio" && value !== "http" && value !== "sse") return retry("Choose stdio, http or sse.");
      return next({ transport: value, step: value === "stdio" ? "command" : "url" });
    }
    case "command": {
      const command = splitCommandLine(answer);
      return command.length > 0 ? next({ command, step: "scope" }) : retry("Give the command to run.");
    }
    case "url": {
      let parsed: URL;
      try {
        parsed = new URL(answer);
      } catch {
        return retry("That is not a URL.");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return retry("The URL must be http or https.");
      return next({ url: answer, step: "scope" });
    }
    case "scope": {
      const value = answer.toLowerCase();
      if (value !== "user" && value !== "project") return retry("Choose user or project.");
      if (value === "project" && !context.projectTrusted) {
        return retry("This folder is not trusted. Open it in Orvlet and choose Trust, or pick user scope.");
      }
      return next({ scope: value, step: "extras" });
    }
    case "extras": {
      if (/^(done|skip)$/iu.test(answer)) return next({ step: "review" });
      if (state.transport === "stdio") {
        if (!/^[A-Za-z_][A-Za-z0-9_]*=/u.test(answer)) return retry("Use KEY=VALUE, or type done.");
      } else if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+:/u.test(answer)) {
        return retry("Use Name: value, or type done.");
      }
      return next({ extras: [...state.extras, answer] });
    }
    case "review":
      return /^y(es)?$/iu.test(answer) ? { kind: "done", argv: wizardArgv(state) } : { kind: "cancelled" };
  }
}
