// Coding-agent catalog for terminal tabs and toolbars (specs/herd.md, "Agent session icons"; row 2498).
// One entry per agent CLI Orvlet recognises from the foreground program or the command being run.
// Pure data plus matching helpers so the tab icon and the agent composer agree on one identity.
import type { ComponentType, CSSProperties } from "react";
import {
  Asterisk,
  Atom,
  Bot,
  Brain,
  CircleDot,
  Cloud,
  Code,
  Fish,
  Ghost,
  Globe2,
  Hexagon,
  MoonStar,
  MousePointer2,
  Music,
  Scale,
  Sparkles,
  SquareTerminal,
  Wand2,
  Workflow,
  X,
  Zap,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { BrandMonogram } from "@/components/ui/BrandMonogram.js";

export interface TerminalAgentBrand {
  /** The agent id the Local Host's detection reports (`identifyAgent`). */
  id: string;
  label: string;
  icon: ComponentType<{ className?: string; style?: CSSProperties }>;
  /** The brand mark's colour; drawn on the tab and in the agent composer. */
  color: string;
  /** Program basenames that start this agent, including the package names people type with npx. */
  commands: readonly string[];
}

/** Agents with their own mark. Every other agent keeps the status text alone. */
export const TERMINAL_AGENT_BRANDS: readonly TerminalAgentBrand[] = [
  { id: "kiro", label: "Kiro CLI", icon: Ghost, color: "#8b5cf6", commands: ["kiro", "kiro-cli"] },
  { id: "muse", label: "Muse Code", icon: Music, color: "#ec4899", commands: ["muse", "muse-code", "muse-cli"] },
  {
    id: "antigravity",
    label: "Antigravity CLI",
    icon: AntigravityMonogram,
    color: "#64748b",
    commands: ["agy", "antigravity", "antigravity-cli"],
  },
  { id: "claude", label: "Claude Code", icon: Asterisk, color: "#d97757", commands: ["claude", "claude-code"] },
  { id: "codex", label: "Codex", icon: Hexagon, color: "#10a37f", commands: ["codex"] },
  { id: "gemini", label: "Gemini CLI", icon: Sparkles, color: "#4285f4", commands: ["gemini"] },
  { id: "cursor", label: "Cursor Agent", icon: MousePointer2, color: "#111827", commands: ["cursor", "cursor-agent"] },
  { id: "copilot", label: "GitHub Copilot", icon: Bot, color: "#6e40c9", commands: ["copilot", "ghcs"] },
  { id: "qwen", label: "Qwen Code", icon: Cloud, color: "#615ced", commands: ["qwen", "qwen-code"] },
  { id: "opencode", label: "OpenCode", icon: SquareTerminal, color: "#f59e0b", commands: ["opencode", "opencode2"] },
  { id: "kimi", label: "Kimi Code", icon: MoonStar, color: "#0ea5e9", commands: ["kimi", "kimi-code"] },
  { id: "droid", label: "Droid", icon: Bot, color: "#22c55e", commands: ["droid"] },
  { id: "amp", label: "Amp", icon: Zap, color: "#f97316", commands: ["amp", "amp-local"] },
  { id: "grok", label: "Grok Build", icon: X, color: "#111827", commands: ["grok", "grok-build"] },
  { id: "cline", label: "Cline", icon: Code, color: "#14b8a6", commands: ["cline"] },
  { id: "devin", label: "Devin CLI", icon: Globe2, color: "#2563eb", commands: ["devin"] },
  { id: "mastracode", label: "Mastra Code", icon: Workflow, color: "#a855f7", commands: ["mastracode", "mastra-code"] },
  { id: "letta", label: "Letta Code", icon: Brain, color: "#0f766e", commands: ["letta", "letta-code"] },
  { id: "maki", label: "Maki", icon: Fish, color: "#e11d48", commands: ["maki"] },
  { id: "qodercli", label: "Qoder CLI", icon: Code, color: "#7c3aed", commands: ["qodercli", "qoder"] },
  { id: "pi", label: "Pi", icon: CircleDot, color: "#eab308", commands: ["pi"] },
  { id: "hermes", label: "Hermes", icon: Wand2, color: "#9333ea", commands: ["hermes", "hermes-agent"] },
  { id: "kilo", label: "Kilo Code", icon: Scale, color: "#0891b2", commands: ["kilo", "kilo-code"] },
  { id: "omp", label: "Oh My Posh", icon: Atom, color: "#64748b", commands: ["omp"] },
];

/**
 * Antigravity has no mark with a recorded source in this repository, so its tab draws the shared
 * neutral monogram (specs/external-agents.md, "No unrecorded artwork"). The tile ignores the brand
 * colour on purpose.
 */
function AntigravityMonogram({
  className,
  style: _brandColor,
  ...attributes
}: { className?: string; style?: CSSProperties; "aria-label"?: string }) {
  return (
    <span className={cn("inline-flex size-4 shrink-0", className)} role={attributes["aria-label"] ? "img" : undefined} {...attributes}>
      <BrandMonogram name="Antigravity" />
    </span>
  );
}

const BRANDS_BY_ID = new Map(TERMINAL_AGENT_BRANDS.map((brand) => [brand.id, brand]));
const BRANDS_BY_COMMAND = new Map(
  TERMINAL_AGENT_BRANDS.flatMap((brand) => brand.commands.map((command) => [command, brand] as const)),
);
const COMMAND_LAUNCHERS = new Set(["npx", "bunx", "pnpm", "yarn", "uvx", "pipx", "env", "sudo", "command", "exec"]);

/** The brand for an agent id, or null for shells and agents without their own mark. */
export function terminalAgentBrand(agent: string): TerminalAgentBrand | null {
  const id = agent.trim().toLowerCase();
  if (!id) return null;
  if (id.startsWith("muse-bin-")) return BRANDS_BY_ID.get("muse") ?? null;
  return BRANDS_BY_ID.get(id) ?? null;
}

/** The first command word of a shell command line, skipping assignments and launchers. */
export function terminalCommandProgram(command: string): string | null {
  const words = command
    .replace(/\\\r?\n/gu, " ")
    .split(/[\s;|&()<>]+/u)
    .map((word) => word.trim())
    .filter(Boolean);
  let skipNext = false;
  let afterLauncher = false;
  for (const word of words) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(word)) continue;
    const basename = (word.split("/").pop() ?? word).replace(/^["']|["']$/gu, "").toLowerCase();
    if (!basename) continue;
    if (afterLauncher && basename.startsWith("-")) {
      // Launcher options with a separate value (`sudo -u me`, `npx --package x`).
      if (["-u", "--user", "-p", "--package", "-c", "--call"].includes(basename)) skipNext = true;
      continue;
    }
    if (COMMAND_LAUNCHERS.has(basename)) {
      afterLauncher = true;
      continue;
    }
    if (basename.startsWith("-")) continue;
    // `npx claude-code@latest`: drop the npm version suffix, keep a leading scope.
    const packageName = basename.replace(/@[A-Za-z0-9.^~*_-]+$/u, "");
    return packageName || null;
  }
  return null;
}

/** The agent a command line starts, from the command being run (row 2498), or null. */
export function terminalAgentFromCommand(command: string): string | null {
  const program = terminalCommandProgram(command);
  if (!program) return null;
  return BRANDS_BY_COMMAND.get(program)?.id ?? null;
}
