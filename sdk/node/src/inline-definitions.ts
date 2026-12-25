// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// In-code skills and subagents for one SDK session (specs/sdk-inline-skills.md), checked before
// they are sent as `_meta.orvlet.skills` / `_meta.orvlet.agents`; the agent checks them again.
import { OrvletAcpError } from "./acp-error.js";

/** An in-code skill for one session (specs/sdk-inline-skills.md). */
export interface OrvletInlineSkill {
  name: string;
  description: string;
  body: string;
}

/** A subagent declared in code for one session (specs/sdk-inline-skills.md). */
export interface OrvletInlineAgent {
  name: string;
  description: string;
  prompt: string;
  /** `provider/model`; it must be configured in Orvlet. */
  model?: string;
  tools?: string[];
  /** Default `inherit`: every skill the parent sees. */
  skills?: "inherit" | "none" | string[];
  /** Leave out the instruction files (`AGENTS.md` and the like) for this subagent (row 1902). */
  skipInstructions?: boolean;
}

/** In-code definitions sent with `session/new`, `session/resume` and `session/load`. */
export interface OrvletInlineDefinitions {
  skills?: readonly OrvletInlineSkill[];
  agents?: readonly OrvletInlineAgent[];
}

const INLINE_SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const INLINE_AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

/** Checks in-code definitions before they are sent; the agent checks them again. */
export function validateInlineDefinitions(input: OrvletInlineDefinitions): void {
  const skills = input.skills ?? [];
  const agents = input.agents ?? [];
  if (skills.length > 64) throw new OrvletAcpError(-32602, "At most 64 in-code skills are allowed.");
  if (agents.length > 32) throw new OrvletAcpError(-32602, "At most 32 in-code agents are allowed.");
  const skillNames = new Set<string>();
  for (const skill of skills) {
    if (!INLINE_SKILL_NAME.test(skill.name)) throw new OrvletAcpError(-32602, `The skill name "${skill.name}" is invalid.`);
    if (!skill.description.trim()) throw new OrvletAcpError(-32602, `The skill "${skill.name}" needs a description.`);
    if (skillNames.has(skill.name)) throw new OrvletAcpError(-32602, `Two in-code skills are named "${skill.name}".`);
    skillNames.add(skill.name);
  }
  const agentNames = new Set<string>();
  for (const agent of agents) {
    if (!INLINE_AGENT_NAME.test(agent.name)) throw new OrvletAcpError(-32602, `The agent name "${agent.name}" is invalid.`);
    if (agentNames.has(agent.name)) throw new OrvletAcpError(-32602, `Two in-code agents are named "${agent.name}".`);
    agentNames.add(agent.name);
  }
}

export function inlineMeta(input: OrvletInlineDefinitions | undefined): Record<string, unknown> {
  if (!input || ((input.skills?.length ?? 0) === 0 && (input.agents?.length ?? 0) === 0)) return {};
  validateInlineDefinitions(input);
  return {
    ...(input.skills?.length ? { skills: input.skills.map(({ name, description, body }) => ({ name, description, body })) } : {}),
    ...(input.agents?.length ? { agents: input.agents.map((agent) => ({ ...agent })) } : {}),
  };
}
