// The bot's main-agent profiles (specs/dots.md): `dot` (the user's named agent) and `dot-research`
// (read-only proactive research). Pure: the caller reads the settings file and passes the result.
// Like every profile, these only narrow what a session can do; the research profile is read-only
// through the permission service's profile gate, not through its instructions.

import {
  MAIN_AGENT_PROFILE_INSTRUCTIONS_MAX_CHARS,
  mainAgentProfileSnapshotSchema,
  REVIEWER_HIDDEN_TOOL_NAMES,
  type MainAgentProfileSnapshot,
} from "@orvlet/shared/agent-profiles";
import {
  buildDotInstructions,
  buildDotResearchInstructions,
  DOT_MAIN_AGENT_PROFILE_ID,
  DOT_NOT_SET_UP_ERROR,
  DOT_OFF_ERROR,
  DOT_PAUSED_ERROR,
  DOT_RESEARCH_AGENT_PROFILE_ID,
  DOT_RESEARCH_HIDDEN_TOOL_NAMES,
  DOT_RESEARCH_MAX_TOOL_STEPS,
  DOT_RESEARCH_PERSONAL_DATA_TOOL_NAMES,
  dotResearchHiddenBuiltInServers,
  DOT_RESEARCH_OFF_ERROR,
  DOT_RESEARCH_WEB_TOOL_NAMES,
  DOT_UNREADABLE_ERROR,
  type ParseDotSettingsResult,
} from "@orvlet/shared/dots";
import { sanitizeMainAgentProfileInstructions } from "./main-agent-profile.js";

export class DotProfileUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DotProfileUnavailableError";
  }
}

/**
 * The instructions as built, never cut (specs/dots.md, "Instructions and their size"): the schema
 * caps keep them under the profile cap, and anything longer refuses the profile instead.
 */
function fittedInstructions(text: string): string {
  const sanitized = sanitizeMainAgentProfileInstructions(text);
  if (text.trim().length > MAIN_AGENT_PROFILE_INSTRUCTIONS_MAX_CHARS) {
    throw new DotProfileUnavailableError("Your bot's instructions are too long. Shorten its goals or standards in Settings → Bot.");
  }
  return sanitized;
}

export function isDotProfileId(id: string): boolean {
  return id === DOT_MAIN_AGENT_PROFILE_ID || id === DOT_RESEARCH_AGENT_PROFILE_ID;
}

/**
 * The snapshot of a bot profile from the parsed settings file. Throws DotProfileUnavailableError
 * with an English refusal when the bot is missing, unreadable, off, or (for research) paused or
 * with research off; the caller then keeps no session (fail closed).
 */
export function resolveDotProfileSnapshot(
  id: string,
  loaded: ParseDotSettingsResult,
): MainAgentProfileSnapshot {
  if (!isDotProfileId(id)) throw new DotProfileUnavailableError(`Agent profile ${id} was not found.`);
  if (!loaded.ok) throw new DotProfileUnavailableError(DOT_UNREADABLE_ERROR);
  const settings = loaded.settings;
  if (!settings) throw new DotProfileUnavailableError(DOT_NOT_SET_UP_ERROR);
  if (!settings.enabled) throw new DotProfileUnavailableError(DOT_OFF_ERROR);
  if (id === DOT_MAIN_AGENT_PROFILE_ID) {
    return mainAgentProfileSnapshotSchema.parse({
      version: 1,
      id,
      name: settings.name,
      instructions: fittedInstructions(buildDotInstructions(settings)),
      toolDisallowlist: [],
      readOnly: false,
      planOnStart: false,
    });
  }
  if (settings.paused) throw new DotProfileUnavailableError(DOT_PAUSED_ERROR);
  if (!settings.research.enabled) throw new DotProfileUnavailableError(DOT_RESEARCH_OFF_ERROR);
  const hidden = new Set<string>([...REVIEWER_HIDDEN_TOOL_NAMES, ...DOT_RESEARCH_HIDDEN_TOOL_NAMES]);
  if (!settings.research.allowWeb) for (const tool of DOT_RESEARCH_WEB_TOOL_NAMES) hidden.add(tool);
  if (settings.research.allowPersonalData !== true) {
    for (const tool of DOT_RESEARCH_PERSONAL_DATA_TOOL_NAMES) hidden.add(tool);
  }
  return mainAgentProfileSnapshotSchema.parse({
    version: 1,
    id,
    name: `${settings.name} research`.slice(0, 64),
    instructions: fittedInstructions(buildDotResearchInstructions(settings)),
    toolDisallowlist: [...hidden],
    readOnly: true,
    planOnStart: false,
    // No user or project MCP server is offered to research, no browser server, and the Apple
    // connectors only when the user allowed personal data; no extension tools either.
    mcpServers: [],
    hiddenBuiltInMcpServers: dotResearchHiddenBuiltInServers(settings.research),
    extensionTools: false,
    // A research turn is bounded by the runtime, not by its prompt (specs/dots.md, "Bounded runs").
    maxToolSteps: DOT_RESEARCH_MAX_TOOL_STEPS,
  });
}
