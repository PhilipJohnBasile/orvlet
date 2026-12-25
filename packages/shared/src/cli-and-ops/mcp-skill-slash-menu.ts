// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Browser-safe MCP `server:skill` identifier parser and `/` slash-menu collision resolver
// (`#3400`, specs/council-cpu-cli-proof-and-owner-preflight.md). Zero Node builtins.

const IDENTIFIER_SEGMENT = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/u;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/u;

export interface ParsedSkillIdentifier {
  readonly kind: "local" | "mcp";
  readonly server: string | null;
  readonly skill: string;
  readonly qualifiedId: string;
  readonly slashCommand: string;
}

export interface LocalSkillDescriptor {
  readonly name: string;
  readonly description: string;
}

export interface McpSkillDescriptor {
  readonly server: string;
  readonly skill: string;
  readonly description: string;
}

export interface SlashMenuSkillItem {
  readonly qualifiedId: string;
  readonly slashCommand: string;
  readonly origin: "local" | "mcp";
  readonly server: string | null;
  readonly skill: string;
  readonly description: string;
}

export interface SlashMenuCollision {
  readonly qualifiedId: string;
  readonly reason: string;
}

export interface SlashMenuResolution {
  readonly entries: readonly SlashMenuSkillItem[];
  readonly collisions: readonly SlashMenuCollision[];
}

/** Parses either a local skill (`skill`) or a namespaced MCP skill (`server:skill`). */
export function parseMcpSkillIdentifier(
  raw: string,
): { readonly ok: true; readonly parsed: ParsedSkillIdentifier } | { readonly ok: false; readonly reason: string } {
  if (typeof raw !== "string") return { ok: false, reason: "Skill identifier must be a string." };
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed) || /\s/u.test(trimmed) || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) {
    return { ok: false, reason: "Skill identifier contains invalid whitespace, path, or control characters." };
  }
  const parts = trimmed.split(":");
  if (parts.length === 1) {
    const skill = parts[0]!;
    if (!IDENTIFIER_SEGMENT.test(skill)) {
      return { ok: false, reason: `Invalid local skill name '${skill}'.` };
    }
    return {
      ok: true,
      parsed: { kind: "local", server: null, skill, qualifiedId: skill, slashCommand: `/${skill}` },
    };
  }
  if (parts.length === 2) {
    const [server, skill] = parts as [string, string];
    if (!IDENTIFIER_SEGMENT.test(server) || !IDENTIFIER_SEGMENT.test(skill)) {
      return { ok: false, reason: `Invalid MCP server:skill identifier '${trimmed}'.` };
    }
    const qualifiedId = `${server}:${skill}`;
    return {
      ok: true,
      parsed: { kind: "mcp", server, skill, qualifiedId, slashCommand: `/${qualifiedId}` },
    };
  }
  return { ok: false, reason: `Skill identifier '${trimmed}' must have at most one ':' separator.` };
}

/** Resolves `/` menu entries: local skills stay unprefixed, MCP skills use `server:skill`, and collisions are rejected. */
export function resolveSlashMenuSkills(
  localSkills: readonly LocalSkillDescriptor[],
  mcpSkills: readonly McpSkillDescriptor[],
): SlashMenuResolution {
  const seen = new Map<string, SlashMenuSkillItem>();
  const quarantined = new Set<string>();
  const collisions: SlashMenuCollision[] = [];

  const register = (item: SlashMenuSkillItem) => {
    if (quarantined.has(item.qualifiedId)) {
      collisions.push({ qualifiedId: item.qualifiedId, reason: `Duplicate skill identifier '${item.qualifiedId}'.` });
      return;
    }
    const existing = seen.get(item.qualifiedId);
    if (existing) {
      seen.delete(item.qualifiedId);
      quarantined.add(item.qualifiedId);
      collisions.push({
        qualifiedId: item.qualifiedId,
        reason: `Collision on '${item.qualifiedId}' between ${existing.origin} and ${item.origin}.`,
      });
      return;
    }
    seen.set(item.qualifiedId, item);
  };

  for (const local of localSkills) {
    const parsed = parseMcpSkillIdentifier(local.name);
    if (!parsed.ok || parsed.parsed.kind !== "local") {
      collisions.push({ qualifiedId: local.name, reason: parsed.ok ? "Local skill cannot use ':' namespace." : parsed.reason });
      continue;
    }
    register({
      qualifiedId: parsed.parsed.qualifiedId,
      slashCommand: parsed.parsed.slashCommand,
      origin: "local",
      server: null,
      skill: parsed.parsed.skill,
      description: local.description.trim(),
    });
  }

  for (const mcp of mcpSkills) {
    const parsed = parseMcpSkillIdentifier(`${mcp.server}:${mcp.skill}`);
    if (!parsed.ok || parsed.parsed.kind !== "mcp") {
      collisions.push({ qualifiedId: `${mcp.server}:${mcp.skill}`, reason: parsed.ok ? "Expected server:skill." : parsed.reason });
      continue;
    }
    register({
      qualifiedId: parsed.parsed.qualifiedId,
      slashCommand: parsed.parsed.slashCommand,
      origin: "mcp",
      server: parsed.parsed.server,
      skill: parsed.parsed.skill,
      description: mcp.description.trim(),
    });
  }

  const entries = [...seen.values()].sort((a, b) => a.slashCommand.localeCompare(b.slashCommand));
  return { entries, collisions };
}
