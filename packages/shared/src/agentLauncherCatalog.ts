/** The catalog and target/protocol constraints for specs/agent-launchers.md. Pure data. */
import { z } from "zod";

export type AgentLauncherProtocol = "openai-chat" | "openai-responses" | "anthropic-messages";
export const agentLauncherProtocolSchema = z.enum(["openai-chat", "openai-responses", "anthropic-messages"]);

export const AGENT_LAUNCHER_PROTOCOLS: readonly AgentLauncherProtocol[] = [
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
];

export const AGENT_LAUNCHER_PROTOCOL_LABELS: Record<AgentLauncherProtocol, string> = {
  "openai-chat": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};

/** Orvlet's own provider/profile name inside another agent's configuration. */
export const AGENT_LAUNCHER_PROVIDER_ID = "orvlet-local";

/** A non-credential used only for keyless local endpoints that require a nonempty field. */
export const AGENT_LAUNCHER_PLACEHOLDER_KEY = "orvlet-local-no-key";

/** Check replaces this legacy default with a random response challenge per run. */
export const AGENT_LAUNCHER_CHECK_PROMPT = "Reply with exactly the word READY and nothing else.";

export type AgentLauncherTargetId =
  | "claude-code"
  | "codex"
  | "opencode"
  | "pi"
  | "hermes"
  | "goose"
  | "aider"
  | "open-webui";

export type AgentLauncherSetupFormat = "codex-toml" | "opencode-json" | "pi-json" | "hermes-yaml" | "goose-json";

export interface AgentLauncherTarget {
  id: AgentLauncherTargetId;
  title: string;
  command: string;
  installHint: string;
  protocols: readonly AgentLauncherProtocol[];
  /** Set up writes this format, or the target is launch-only. */
  setup?: AgentLauncherSetupFormat;
  /** Launch and Check need Set up first (the agent reads custom providers only from its file). */
  launchNeedsSetup: boolean;
  /** Check is available (Open WebUI is not a coding agent). */
  checkable: boolean;
  /** One line shown under the title. */
  summary: string;
}

export const AGENT_LAUNCHER_TARGETS: readonly AgentLauncherTarget[] = [
  {
    id: "claude-code",
    title: "Claude Code",
    command: "claude",
    installHint: "npm install -g @anthropic-ai/claude-code",
    protocols: ["anthropic-messages"],
    launchNeedsSetup: false,
    checkable: true,
    summary: "Launch only; needs an Anthropic Messages endpoint.",
  },
  {
    id: "codex",
    title: "Codex",
    command: "codex",
    installHint: "npm install -g @openai/codex",
    protocols: ["openai-responses"],
    setup: "codex-toml",
    launchNeedsSetup: false,
    checkable: true,
    summary: "Needs an OpenAI Responses endpoint. Set up adds a profile; your default model is kept.",
  },
  {
    id: "opencode",
    title: "OpenCode",
    command: "opencode",
    installHint: "npm install -g opencode-ai",
    protocols: ["openai-chat"],
    setup: "opencode-json",
    launchNeedsSetup: false,
    checkable: true,
    summary: "Set up adds a provider; your default model is kept.",
  },
  {
    id: "pi",
    title: "Pi",
    command: "pi",
    installHint: "npm install -g @earendil-works/pi-coding-agent",
    protocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    setup: "pi-json",
    launchNeedsSetup: true,
    checkable: true,
    summary: "Set up first: Pi reads custom providers only from its models file.",
  },
  {
    id: "hermes",
    title: "Hermes",
    command: "hermes",
    installHint: "See github.com/NousResearch/hermes-agent",
    protocols: ["openai-chat"],
    setup: "hermes-yaml",
    launchNeedsSetup: true,
    checkable: true,
    summary: "Set up first: adds a named provider; your default provider is kept.",
  },
  {
    id: "goose",
    title: "Goose",
    command: "goose",
    installHint: "See block.github.io/goose",
    protocols: ["openai-chat"],
    setup: "goose-json",
    launchNeedsSetup: false,
    checkable: true,
    summary: "Set up adds a provider; your default provider is kept.",
  },
  {
    id: "aider",
    title: "Aider",
    command: "aider",
    installHint: "python -m pip install aider-install && aider-install",
    protocols: ["openai-chat"],
    launchNeedsSetup: false,
    checkable: true,
    summary: "Launch only.",
  },
  {
    id: "open-webui",
    title: "Open WebUI",
    command: "open-webui",
    installHint: "pip install open-webui",
    protocols: ["openai-chat"],
    launchNeedsSetup: false,
    checkable: false,
    summary: "Chat in the browser at http://127.0.0.1:8080 (loopback only).",
  },
];

export function getAgentLauncherTarget(id: string): AgentLauncherTarget | undefined {
  return AGENT_LAUNCHER_TARGETS.find((target) => target.id === id);
}

export const agentLauncherTargetIdSchema = z.enum([
  "claude-code",
  "codex",
  "opencode",
  "pi",
  "hermes",
  "goose",
  "aider",
  "open-webui",
]);

export function agentLauncherProtocolError(target: AgentLauncherTarget, protocol: AgentLauncherProtocol): string | null {
  if (target.protocols.includes(protocol)) return null;
  const needed = target.protocols.map((entry) => AGENT_LAUNCHER_PROTOCOL_LABELS[entry]).join(" or ");
  return `${target.title} needs an ${needed} endpoint.`;
}
