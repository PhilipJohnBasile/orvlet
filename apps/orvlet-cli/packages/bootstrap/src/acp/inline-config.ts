// `_meta.orvlet.skills` and `_meta.orvlet.agents` of an SDK session (specs/sdk-inline-skills.md):
// in-code skills and subagents for one open session, validated at runtime and never stored.
import { z } from "zod";
import {
  INLINE_SKILL_MAX_BODY,
  INLINE_SKILL_MAX_COUNT,
  INLINE_SKILL_MAX_DESCRIPTION,
  INLINE_SKILL_NAME,
  type InlineSkillDefinition,
} from "../inline-skills.js";
import { AcpError, AcpErrorCode } from "./protocol.js";

export const INLINE_AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
export const INLINE_AGENT_MAX_COUNT = 32;
const RESERVED_AGENT_NAMES = new Set(["general-purpose", "Explore"]);

const skillSchema = z
  .object({
    name: z.string().regex(INLINE_SKILL_NAME),
    description: z.string().trim().min(1).max(INLINE_SKILL_MAX_DESCRIPTION),
    body: z.string().min(1).max(INLINE_SKILL_MAX_BODY),
  })
  .strict();

const agentSchema = z
  .object({
    name: z.string().regex(INLINE_AGENT_NAME),
    description: z.string().trim().min(1).max(INLINE_SKILL_MAX_DESCRIPTION),
    prompt: z.string().max(INLINE_SKILL_MAX_BODY),
    model: z
      .string()
      .regex(/^[^/\s]+\/\S+$/u, { message: "must be <provider>/<model>" })
      .max(512)
      .optional(),
    tools: z.array(z.string().min(1).max(256)).max(256).optional(),
    /** Leave out the instruction files (AGENTS.md and the like) for this subagent (row 1902). */
    skipInstructions: z.boolean().optional(),
    skills: z
      .union([
        z.literal("inherit"),
        z.literal("none"),
        z.array(z.string().min(1).max(256)).max(INLINE_SKILL_MAX_COUNT),
      ])
      .optional(),
  })
  .strict();

const inlineSchema = z.object({
  skills: z.array(skillSchema).max(INLINE_SKILL_MAX_COUNT).optional(),
  agents: z.array(agentSchema).max(INLINE_AGENT_MAX_COUNT).optional(),
});

export type AcpInlineAgent = z.infer<typeof agentSchema>;

export interface AcpInlineConfig {
  skills: InlineSkillDefinition[];
  agents: AcpInlineAgent[];
}

function reject(message: string): never {
  throw new AcpError(AcpErrorCode.InvalidParams, message);
}

/** Reads and checks the in-code definitions; conflicts among them are rejected here. */
export function acpInlineConfig(meta: Record<string, unknown> | null | undefined): AcpInlineConfig {
  const orvlet = meta?.orvlet;
  if (orvlet === undefined || orvlet === null || typeof orvlet !== "object" || Array.isArray(orvlet))
    return { skills: [], agents: [] };
  const record = orvlet as Record<string, unknown>;
  const parsed = inlineSchema.safeParse({ skills: record.skills, agents: record.agents });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    reject(`_meta.orvlet.${issue?.path.map(String).join(".") ?? ""} is invalid: ${issue?.message ?? "invalid"}.`);
  }
  const skills = parsed.data.skills ?? [];
  const agents = parsed.data.agents ?? [];
  const skillNames = new Set<string>();
  for (const skill of skills) {
    if (skillNames.has(skill.name)) reject(`Two in-code skills are named "${skill.name}".`);
    skillNames.add(skill.name);
  }
  const agentNames = new Set<string>();
  for (const agent of agents) {
    if (RESERVED_AGENT_NAMES.has(agent.name)) reject(`The agent name "${agent.name}" is reserved for a built-in subagent.`);
    if (agentNames.has(agent.name)) reject(`Two in-code agents are named "${agent.name}".`);
    agentNames.add(agent.name);
  }
  return { skills, agents };
}

/** Folder facts the in-code definitions are checked against before the session starts. */
export interface InlineConflictFacts {
  discoveredSkillNames: ReadonlySet<string>;
  fileAgentNames: ReadonlySet<string>;
  isConfiguredModel(model: string): boolean;
}

export function assertNoInlineConflicts(config: AcpInlineConfig, facts: InlineConflictFacts): void {
  const inlineSkillNames = new Set(config.skills.map((skill) => skill.name));
  for (const skill of config.skills) {
    if (facts.discoveredSkillNames.has(skill.name))
      reject(`The in-code skill "${skill.name}" has the name of an installed skill.`);
  }
  for (const agent of config.agents) {
    if (facts.fileAgentNames.has(agent.name))
      reject(`The in-code agent "${agent.name}" has the name of a custom agent file.`);
    if (agent.model && !facts.isConfiguredModel(agent.model))
      reject(`The model ${agent.model} of the agent "${agent.name}" is not configured in Orvlet.`);
    if (Array.isArray(agent.skills)) {
      for (const name of agent.skills) {
        if (!inlineSkillNames.has(name) && !facts.discoveredSkillNames.has(name))
          reject(`The agent "${agent.name}" names an unknown skill "${name}".`);
      }
    }
  }
}
