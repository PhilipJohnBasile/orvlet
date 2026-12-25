/**
 * Pure welcome-wizard UI state (specs/onboarding.md, "Welcome wizard", row 3197): the three
 * agent readiness rows and their install/sign-in commands, and project ordering/default
 * selection. No IO here; the Host discovers and imports.
 */
import type { TerminalAgentListItem } from "@orvlet/shared/agent-launcher-extras";
import type { WelcomeProject, WelcomeProjectDiscovery } from "@orvlet/shared/welcome-wizard";

export type WelcomeAgentId = "claude-code" | "codex" | "pi";

export interface WelcomeAgentDefinition {
  id: WelcomeAgentId;
  title: string;
  /** Exact install command typed into the terminal when the agent is missing. */
  installCommand: string;
  /** Exact sign-in/launch command typed into the terminal when the agent is installed. */
  signInCommand: string;
  /** The agent's own sign-in sentence, from specs/external-agents.md. */
  loginHint: string;
}

/**
 * The exact commands the wizard offers. Install commands match the terminal-agent catalog
 * (`packages/shared/src/agent-launcher-extras.ts`); sign-in commands are the agents' own
 * documented entry points (`specs/external-agents.md` login hints), never Orvlet credentials.
 */
export const WELCOME_AGENT_DEFINITIONS: readonly WelcomeAgentDefinition[] = [
  {
    id: "claude-code",
    title: "Claude Code",
    installCommand: "npm install -g @anthropic-ai/claude-code",
    signInCommand: "claude",
    loginHint: "Run `claude` once in a terminal and sign in; Orvlet never reads its credentials.",
  },
  {
    id: "codex",
    title: "Codex",
    installCommand: "npm install -g @openai/codex",
    signInCommand: "codex login",
    loginHint: "Run `codex login` in a terminal; Orvlet never reads its credentials.",
  },
  {
    id: "pi",
    title: "Pi",
    installCommand: "npm install -g @earendil-works/pi-coding-agent",
    signInCommand: "pi",
    loginHint: "Configure a provider with `pi` in a terminal; Orvlet never reads its credentials.",
  },
];

export type WelcomeAgentReadiness = "installed" | "missing" | "unknown";

export interface WelcomeAgentState extends WelcomeAgentDefinition {
  /** True only when the Host could verify the command; never assumed for an unknown state. */
  installed: boolean;
  readiness: WelcomeAgentReadiness;
  /** The catalog's own install sentence, shown beside the exact command. */
  installHint: string;
  /** The command the terminal is prefilled with for this state. */
  command: string;
}

/**
 * Readiness is what Orvlet can verify without reading an agent's credentials: whether its
 * command resolves on this Host. An installed agent still shows its sign-in command because
 * sign-in state belongs to the agent and is never read by Orvlet.
 */
export function buildWelcomeAgentStates(
  items: readonly TerminalAgentListItem[] | null,
): WelcomeAgentState[] {
  const byId = new Map(items?.map((item) => [item.id, item]) ?? []);
  return WELCOME_AGENT_DEFINITIONS.map((definition) => {
    const item = byId.get(definition.id);
    const readiness: WelcomeAgentReadiness = item
      ? item.installed
        ? "installed"
        : "missing"
      : "unknown";
    return {
      ...definition,
      readiness,
      installed: readiness === "installed",
      installHint: item?.installHint ?? `Install ${definition.title}.`,
      command: readiness === "installed" ? definition.signInCommand : definition.installCommand,
    };
  });
}

/** Git repositories first, then newest activity, then name (the Host returns this order too). */
export function sortWelcomeProjects(projects: readonly WelcomeProject[]): WelcomeProject[] {
  return [...projects].sort(
    (left, right) =>
      Number(right.isGitRepository) - Number(left.isGitRepository) ||
      right.lastActivityMs - left.lastActivityMs ||
      left.name.localeCompare(right.name),
  );
}

/** The 30-day default selection: projects the Host marked active, never all projects. */
export function defaultWelcomeProjectSelection(
  discovery: WelcomeProjectDiscovery | null,
): string[] {
  return (discovery?.projects ?? [])
    .filter((project) => project.defaultSelected)
    .map((project) => project.workspacePath);
}

export function toggleWelcomeProjectSelection(
  selected: readonly string[],
  workspacePath: string,
): string[] {
  return selected.includes(workspacePath)
    ? selected.filter((current) => current !== workspacePath)
    : [...selected, workspacePath];
}

export function welcomeProjectSourcesLabel(project: WelcomeProject): string {
  return project.sources
    .map((source) =>
      source.sessionCount === 1
        ? `${sourceLabel(source.source)}: 1 session`
        : `${sourceLabel(source.source)}: ${source.sessionCount} sessions`,
    )
    .join(" · ");
}

function sourceLabel(source: WelcomeProject["sources"][number]["source"]): string {
  switch (source) {
    case "claude-code":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "pi":
      return "Pi";
  }
}
