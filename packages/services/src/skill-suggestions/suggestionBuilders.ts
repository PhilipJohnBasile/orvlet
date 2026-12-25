// Suggestions built from a review's output (specs/skill-suggestions.md): a SKILL.md to create or
// update, and /learn rules appended to the project's AGENTS.md, with the check before it is written.
import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteText } from "#src/fs/atomicFileUtils.js";
import { writeTextThroughLink } from "#src/fs/linkPreservingWrite.js";
import { composeLearnedRules, composeSkillMarkdown, isUnsafeLearnedRule, type SkillSuggestion } from "@orvlet/shared";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** The suggestion for the safe rules that are not already in AGENTS.md, or null. */
export async function buildLearnedRulesSuggestion(params: {
  target: { workspacePath: string; workspaceIdentity?: string; sessionId: string };
  workspaceKey: string;
  rules: readonly string[];
  reason: string;
  now: number;
}): Promise<SkillSuggestion | null> {
  const safe = params.rules.filter((rule) => !isUnsafeLearnedRule(rule));
  if (safe.length === 0) return null;
  const path = join(params.target.workspacePath, "AGENTS.md");
  const current = await readOptional(path);
  const composed = composeLearnedRules(current, safe);
  if (composed.added.length === 0) return null;
  return {
    id: randomUUID(),
    taskId: params.target.sessionId,
    workspaceKey: params.workspaceKey,
    workspacePath: params.target.workspacePath,
    ...(params.target.workspaceIdentity ? { workspaceIdentity: params.target.workspaceIdentity } : {}),
    action: "rules",
    rules: composed.added.map((line) => line.slice(2)),
    name: "AGENTS.md",
    description: "Rules learned from this task",
    reason: params.reason,
    proposedContent: composed.content,
    target: {
      scope: "project",
      path,
      ...(current !== null ? { existingContent: current, existingSha256: sha256(current) } : {}),
    },
    createdAt: params.now,
  };
}

/** Refuses when AGENTS.md changed (or appeared) since the suggestion was made. */
export async function assertLearnedRulesTargetUnchanged(suggestion: SkillSuggestion): Promise<void> {
  const current = await readOptional(suggestion.target.path);
  const unchanged =
    suggestion.target.existingSha256 === undefined
      ? current === null
      : current !== null && sha256(current) === suggestion.target.existingSha256;
  if (!unchanged) throw new Error("AGENTS.md changed since the suggestion was made. Dismiss it and run /learn again.");
}

/** A new skill (project by default, the user's skills as the alternative) or an update of `existing`. */
export async function buildSkillFileSuggestion(params: {
  target: { workspacePath: string; workspaceIdentity?: string; sessionId: string };
  workspaceKey: string;
  home: string;
  output: { name: string; description: string; body: string; reason: string };
  existing?: { path: string; scope: string };
  now: number;
}): Promise<SkillSuggestion> {
  const { output, existing, target } = params;
  let targetInfo: SkillSuggestion["target"];
  if (existing) {
    const current = await readFile(existing.path, "utf8");
    targetInfo = {
      scope: existing.scope === "user" ? "user" : "project",
      path: existing.path,
      existingContent: current,
      existingSha256: sha256(current),
    };
  } else {
    targetInfo = {
      scope: "project",
      path: join(target.workspacePath, ".orvlet", "skills", output.name, "SKILL.md"),
      alternatePath: join(params.home, ".orvlet", "skills", output.name, "SKILL.md"),
    };
  }
  return {
    id: randomUUID(),
    taskId: target.sessionId,
    workspaceKey: params.workspaceKey,
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    action: existing ? "update" : "create",
    name: output.name,
    description: output.description,
    reason: output.reason,
    proposedContent: composeSkillMarkdown(output),
    target: targetInfo,
    createdAt: params.now,
  };
}

/** Checks that the target is as the suggestion expects, then writes it (specs/skill-suggestions.md). */
export async function writeSuggestionFile(suggestion: SkillSuggestion, path: string): Promise<void> {
  if (suggestion.action === "rules") {
    await assertLearnedRulesTargetUnchanged(suggestion);
    // AGENTS.md may be a link (shared rules): write its target and keep its mode.
    await writeTextThroughLink(path, suggestion.proposedContent, 0o644);
    return;
  }
  if (suggestion.action === "create") {
    if (await stat(path).catch(() => null)) {
      throw new Error(`A skill already exists at ${path}. Dismiss this suggestion to keep it.`);
    }
  } else {
    const current = await readOptional(path);
    if (current === null || sha256(current) !== suggestion.target.existingSha256) {
      throw new Error("This skill changed since the suggestion was made. Dismiss it and try again after the next task.");
    }
  }
  await atomicWriteText(path, suggestion.proposedContent, { useFileLock: false });
}
