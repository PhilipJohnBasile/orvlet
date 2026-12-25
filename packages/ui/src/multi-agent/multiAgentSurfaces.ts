// Row 3496 (specs/multi-agent-surface-consolidation-row3496.md): the six legacy
// multi-agent surfaces map to three destinations — Review, Council, Fleet.
// Pure routing data only: no command, alias, saved-state key or store key is
// renamed here; this module only records which destination each entry point
// opens so callers and tests share one source of truth.
import { MULTI_AGENT_APP_COMMANDS } from "../v4/multiAgentSlashCommands.js";

export type MultiAgentDestination = "review" | "council" | "fleet";

export interface MultiAgentSurfaceMapping {
  /** Legacy surface identifier, as it appears in code and specs. */
  readonly surface: string;
  readonly destination: MultiAgentDestination;
  /** Slash command that opens this surface, when it has one. */
  readonly command?: string;
  /** Evidence request kind that opens this surface, when it has one. */
  readonly evidenceKind?: string;
}

export const MULTI_AGENT_DESTINATIONS: readonly MultiAgentDestination[] = ["review", "council", "fleet"] as const;

export const MULTI_AGENT_SURFACE_MAPPINGS: readonly MultiAgentSurfaceMapping[] = [
  { surface: "boost", destination: "review", command: "/boost", evidenceKind: "run-attempts" },
  { surface: "review", destination: "review", command: "/review", evidenceKind: "review-revision" },
  { surface: "workbench-council", destination: "council" },
  { surface: "subagents", destination: "council" },
  { surface: "fleet-capacity", destination: "fleet" },
  { surface: "multi-agent-slash-commands", destination: "review" },
] as const;

/** Destination for a legacy surface id, or null when the id is unknown. */
export function resolveMultiAgentDestination(surface: string): MultiAgentDestination | null {
  return MULTI_AGENT_SURFACE_MAPPINGS.find((mapping) => mapping.surface === surface)?.destination ?? null;
}

/** Every legacy surface that lands on a destination, in mapping order. */
export function multiAgentSurfacesForDestination(destination: MultiAgentDestination): readonly string[] {
  return MULTI_AGENT_SURFACE_MAPPINGS.filter((mapping) => mapping.destination === destination).map(
    (mapping) => mapping.surface,
  );
}

/**
 * Slash commands preserved by the consolidation. `/boost` and `/review` open
 * the Review destination; `/moa` stays a Review-adjacent ensemble entry point;
 * `/teamwork` and `/research` are workflow commands that run through Council
 * subagents. The app-command entries themselves are unchanged.
 */
export const PRESERVED_MULTI_AGENT_COMMANDS: readonly string[] = [
  ...MULTI_AGENT_APP_COMMANDS.map((command) => `/${command.value}`),
  "/teamwork",
  "/research",
] as const;

/** Destination a preserved slash command opens, or null for unknown commands. */
export function destinationForSlashCommand(command: string): MultiAgentDestination | null {
  const name = command.trim().toLowerCase().replace(/^\//u, "");
  if (name === "boost" || name === "review" || name === "moa") return "review";
  if (name === "teamwork" || name === "research") return "council";
  return null;
}
