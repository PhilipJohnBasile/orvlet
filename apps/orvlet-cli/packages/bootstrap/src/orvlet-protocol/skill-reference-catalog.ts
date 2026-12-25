// Composer Skill read-only catalog.
// Separated from the Skills Settings Management interface: here sessionId determines authority; no add/remove capability.
import {
  orvletSkillsReferenceCatalogParamsSchema,
  type OrvletSkillReferenceCatalogEntry,
  type OrvletSkillsReferenceCatalogResult,
} from "@orvlet/shared";
import { parseMcpSkillIdentifier } from "@orvlet/shared/cli-and-ops/mcp-skill-slash-menu";
import type { SkillLoadOutcome, SkillMetadata } from "@orvlet/contracts";
import { listOrvletSkills } from "../skills.js";
import {
  parseParams,
  requireSession,
  type OrvletProtocolAgentServerContext,
} from "./server-types.js";

export async function getSkillReferenceCatalog(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletSkillsReferenceCatalogResult> {
  const params = parseParams(orvletSkillsReferenceCatalogParamsSchema, rawParams);
  if (params.sessionId) {
    const record = requireSession(context, params.sessionId);
    const outcome = await record.app.getSkillCatalog();
    return toResult("session", outcome);
  }

  // The previous UI cache applies only when the workspace is first scanned; the user manually adds from the file system.
  // Skill remains in the old snapshot after a new conversation; the Agent-side recovery CLI officially recognizes the configuration,
  // Each time the new reference panel opens, read the current workspace catalog.
  const outcome = await listOrvletSkills({
    env: context.deps.env,
    logger: context.logger,
    workingDirectory: params.workspace.workspacePath,
  });
  return toResult("workspace", outcome);
}

function toResult(
  authority: OrvletSkillsReferenceCatalogResult["authority"],
  outcome: SkillLoadOutcome,
): OrvletSkillsReferenceCatalogResult {
  return {
    authority,
    skills: outcome.skills.map(toReferenceCatalogEntry),
  };
}

function toReferenceCatalogEntry(skill: SkillMetadata): OrvletSkillReferenceCatalogEntry {
  if (skill.source === "remote" && skill.qualifiedName) {
    const parsed = parseMcpSkillIdentifier(skill.qualifiedName);
    if (parsed.ok && parsed.parsed.kind === "mcp" && parsed.parsed.server) {
      return {
        id: `orvlet:mcp:${parsed.parsed.qualifiedId}:${skill.path}`,
        name: parsed.parsed.skill,
        description: skill.description,
        path: skill.path,
        scope: "user",
        enabled: true,
        qualifiedName: parsed.parsed.qualifiedId,
        mcpServer: parsed.parsed.server,
      };
    }
  }
  const scope =
    skill.source === "plugin" ? "plugin" : skill.scope === "project" ? "workspace" : "user";
  return {
    // `orvlet:` is the UI provider filter contract; the path keeps line identity stable even when sources share the same name.
    id: `orvlet:${scope}:${skill.path}`,
    name: skill.name,
    description: skill.description,
    path: skill.path,
    scope,
    enabled: true,
    ...(skill.pluginName ? { pluginName: skill.pluginName } : {}),
    ...(skill.qualifiedName ? { qualifiedName: skill.qualifiedName } : {}),
  };
}
