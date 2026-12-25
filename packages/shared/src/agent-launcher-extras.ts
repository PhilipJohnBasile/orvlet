/**
 * Agent launchers, extras (specs/agent-launchers.md): the terminal agents catalog and the
 * Markdown form of the recorded check matrix. Pure: no I/O.
 */
import {
  AGENT_LAUNCHER_PROTOCOL_LABELS,
  getAgentLauncherTarget,
  type AgentLauncherCheckRecord,
} from "./agent-launchers.js";

// ── Terminal agents (their own settings) ────────────────────────────────────

/** A coding agent started as it is in a terminal tab (specs/agent-launchers.md, "Terminal agents"). */
export interface TerminalAgentTarget {
  id: string;
  title: string;
  command: string;
  installHint: string;
}

export const TERMINAL_AGENT_TARGETS: readonly TerminalAgentTarget[] = [
  { id: "claude-code", title: "Claude Code", command: "claude", installHint: "npm install -g @anthropic-ai/claude-code" },
  { id: "codex", title: "Codex", command: "codex", installHint: "npm install -g @openai/codex" },
  { id: "gemini", title: "Gemini CLI", command: "gemini", installHint: "npm install -g @google/gemini-cli" },
  { id: "opencode", title: "OpenCode", command: "opencode", installHint: "npm install -g opencode-ai" },
  { id: "pi", title: "Pi", command: "pi", installHint: "npm install -g @earendil-works/pi-coding-agent" },
  { id: "hermes", title: "Hermes", command: "hermes", installHint: "See github.com/NousResearch/hermes-agent" },
  { id: "goose", title: "Goose", command: "goose", installHint: "See block.github.io/goose" },
  { id: "aider", title: "Aider", command: "aider", installHint: "python -m pip install aider-install && aider-install" },
  { id: "cursor-agent", title: "Cursor Agent", command: "cursor-agent", installHint: "See cursor.com/cli" },
  { id: "copilot", title: "GitHub Copilot CLI", command: "copilot", installHint: "npm install -g @github/copilot" },
  { id: "amp", title: "Amp", command: "amp", installHint: "npm install -g @sourcegraph/amp" },
  { id: "qwen", title: "Qwen Code", command: "qwen", installHint: "npm install -g @qwen-code/qwen-code" },
  { id: "crush", title: "Crush", command: "crush", installHint: "brew install charmbracelet/tap/crush" },
  { id: "kimi", title: "Kimi CLI", command: "kimi", installHint: "See github.com/MoonshotAI/kimi-cli" },
  { id: "auggie", title: "Auggie", command: "auggie", installHint: "npm install -g @augmentcode/auggie" },
  { id: "droid", title: "Droid", command: "droid", installHint: "See factory.ai" },
  { id: "openhands", title: "OpenHands", command: "openhands", installHint: "See docs.all-hands.dev" },
  { id: "cline", title: "Cline", command: "cline", installHint: "npm install -g cline" },
  { id: "continue", title: "Continue CLI", command: "cn", installHint: "npm install -g @continuedev/cli" },
  { id: "plandex", title: "Plandex", command: "plandex", installHint: "See plandex.ai" },
  { id: "kilocode", title: "Kilo Code", command: "kilocode", installHint: "npm install -g @kilocode/cli" },
  { id: "amazon-q", title: "Amazon Q Developer", command: "q", installHint: "See aws.amazon.com/q/developer" },
  { id: "codebuff", title: "Codebuff", command: "codebuff", installHint: "npm install -g codebuff" },
  { id: "gptme", title: "gptme", command: "gptme", installHint: "pipx install gptme" },
  { id: "jules", title: "Jules", command: "jules", installHint: "npm install -g @google/jules" },
];

export function getTerminalAgentTarget(id: unknown): TerminalAgentTarget | undefined {
  return typeof id === "string" ? TERMINAL_AGENT_TARGETS.find((target) => target.id === id) : undefined;
}

export interface TerminalAgentListItem {
  id: string;
  title: string;
  command: string;
  installHint: string;
  installed: boolean;
  /** Resolved executable path when installed. */
  path?: string;
}


/** The recorded check matrix as a Markdown table, newest first (specs/agent-launchers.md, "Check"). */
export function agentLauncherCheckMatrixMarkdown(checks: readonly AgentLauncherCheckRecord[]): string {
  const cell = (value: string) => value.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
  const rows = [...checks]
    .sort((left, right) => right.at - left.at)
    .map((check) => {
      const title = getAgentLauncherTarget(check.targetId)?.title ?? check.targetId;
      const result =
        check.result === "passed"
          ? "passed"
          : check.timedOut
            ? "failed (timed out)"
            : `failed (exit code ${check.exitCode ?? "none"})`;
      return `| ${cell(title)} | ${cell(check.model)} | ${cell(check.endpointOrigin)} | ${AGENT_LAUNCHER_PROTOCOL_LABELS[check.protocol]} | ${result} | ${(check.durationMs / 1000).toFixed(1)} s | ${new Date(check.at).toISOString()} |`;
    });
  return [
    "| Agent | Model | Server | Protocol | Result | Duration | When |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

