// User customization files the agent reads when a task's runtime starts: prompt template
// overrides (specs/prompt-templates.md) and stream rules (specs/stream-rules.md). It also records
// skill uses for the skill curator (specs/skill-curator.md). All files are local; nothing here
// contacts the network, and logs carry counts and ids, never file contents.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Logger, SkillPort } from "@orvlet/contracts";
import { folderTrustKey, isFolderTrustedForAutomation, isFolderTrustedForLanguageServers } from "@orvlet/shared/folder-trust";
import {
  PROMPT_TEMPLATES_FILE_NAME,
  PROMPT_VARIABLES_FILE_NAME,
  parsePromptTemplatesText,
  parsePromptVariablesText,
  resolvePromptTemplateOverrides,
  type PromptTemplateOverrides,
} from "@orvlet/shared/prompt-templates";
import {
  STREAM_RULES_FILE_NAME,
  parseStreamRulesText,
  resolveStreamRules,
  type ResolvedStreamRules,
} from "@orvlet/shared/stream-rules";
import { SKILL_USAGE_FILE_NAME, parseSkillUsageText, recordSkillUse } from "@orvlet/shared/skill-curator";
import { DESIGN_GATE_FILE_NAME, parseDesignGateText } from "@orvlet/shared/design-gate";
import {
  SUBAGENT_LIMITS_FILE_NAME,
  parseSubagentLimitsText,
  resolveSubagentPolicy,
  type ResolvedSubagentPolicy,
} from "@orvlet/shared/subagent-limits";
import { loadFolderTrustSnapshot, resolveFolderTrustFilePath } from "./folder-trust-hook-policy.js";

type CustomizationLogger = Pick<Logger, "info" | "warn">;

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export interface AgentCustomization {
  promptTemplates?: PromptTemplateOverrides;
  /** Project variables of a trusted folder for prompt template overrides (specs/prompt-templates.md). */
  promptTemplateVariables?: Record<string, string>;
  streamRules?: ResolvedStreamRules;
  /** The design gate (specs/design-gate.md): on unless the user turned it off. */
  designGateEnabled?: boolean;
  /** Reads the user's subagent limits for this task's project each time a turn first launches one (specs/subagent-limits.md). */
  subagentLimits?: { read: () => Promise<ResolvedSubagentPolicy>; offAtStart?: boolean };
  /** Project profiles' `fork: true` is honored: the folder is trusted for automation (specs/forked-subagents.md). */
  forkProjectProfilesAllowed?: boolean;
}

export async function loadAgentCustomization(input: {
  storageRoot: string;
  workspacePath: string;
  workspaceIdentity?: string;
  agentProfileId?: string;
  env: NodeJS.ProcessEnv;
  logger?: CustomizationLogger;
}): Promise<AgentCustomization> {
  const result: AgentCustomization = {};
  try {
    result.designGateEnabled = parseDesignGateText(await readOptional(join(input.storageRoot, DESIGN_GATE_FILE_NAME))).enabled;
  } catch (error) {
    input.logger?.warn("The design gate setting could not be read; the default (on) applies", {
      event: "design_gate.read_failed",
      module: "bootstrap.agent_customization",
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
  // The policy is read on demand, not now: a change in Settings reaches a running task at its next idle point.
  const limitsKey = input.workspaceIdentity?.trim() || input.workspacePath;
  result.subagentLimits = {
    read: async () => {
      const { file, invalid } = parseSubagentLimitsText(await readOptional(join(input.storageRoot, SUBAGENT_LIMITS_FILE_NAME)));
      if (invalid) {
        input.logger?.warn("Subagent limits file is unreadable; no limits apply", {
          event: "subagent_limits.invalid",
          module: "bootstrap.agent_customization",
        });
      }
      return resolveSubagentPolicy(file, limitsKey);
    },
  };
  // A task that starts while subagents are off does not offer the Agent tool at all.
  try {
    result.subagentLimits.offAtStart = (await result.subagentLimits.read()).allowed === false;
  } catch {
    // An unreadable file keeps the tool offered; the launch gate reads again at the first launch.
  }
  try {
    const text = await readOptional(join(input.storageRoot, PROMPT_TEMPLATES_FILE_NAME));
    if (text !== undefined) {
      const { file, dropped } = parsePromptTemplatesText(text);
      const overrides = resolvePromptTemplateOverrides(file, input.agentProfileId);
      if (Object.keys(overrides).length > 0) result.promptTemplates = overrides;
      if (dropped.length > 0) {
        input.logger?.warn("Ignored prompt template entries", {
          event: "prompt_templates.entries_ignored",
          module: "bootstrap.agent_customization",
          count: dropped.length,
        });
      }
    }
  } catch (error) {
    input.logger?.warn("Prompt templates could not be read; defaults are used", {
      event: "prompt_templates.read_failed",
      module: "bootstrap.agent_customization",
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }

  // Project variables are read only when there are overrides to fill and the folder is trusted.
  if (result.promptTemplates) {
    try {
      const variablesText = await readOptional(join(input.workspacePath, ".orvlet", PROMPT_VARIABLES_FILE_NAME));
      if (variablesText !== undefined) {
        const snapshot = await loadFolderTrustSnapshot(resolveFolderTrustFilePath(input.env));
        const trusted = isFolderTrustedForAutomation({
          file: snapshot.file,
          readError: snapshot.readError,
          key: folderTrustKey({
            workspacePath: input.workspacePath,
            ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
          }),
        });
        if (trusted) {
          const { variables, dropped } = parsePromptVariablesText(variablesText);
          if (Object.keys(variables).length > 0) result.promptTemplateVariables = variables;
          if (dropped.length > 0) {
            input.logger?.warn("Ignored prompt variables", {
              event: "prompt_variables.entries_ignored",
              module: "bootstrap.agent_customization",
              count: dropped.length,
            });
          }
        } else {
          input.logger?.info("Project prompt variables ignored in an untrusted folder", {
            event: "prompt_variables.project_untrusted",
            module: "bootstrap.agent_customization",
          });
        }
      }
    } catch (error) {
      input.logger?.warn("Prompt variables could not be read; none are used", {
        event: "prompt_variables.read_failed",
        module: "bootstrap.agent_customization",
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  // A repository's fork profiles need the user's folder trust (specs/forked-subagents.md "Opt-in").
  try {
    const snapshot = await loadFolderTrustSnapshot(resolveFolderTrustFilePath(input.env));
    // An explicit `trusted` decision, failing closed like language servers: an undecided folder or
    // a host never migrated to folder trust does not count.
    if (
      isFolderTrustedForLanguageServers({
        file: snapshot.file,
        readError: snapshot.readError,
        keys: [
          folderTrustKey({
            workspacePath: input.workspacePath,
            ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
          }),
          input.workspacePath,
        ],
      })
    ) {
      result.forkProjectProfilesAllowed = true;
    }
  } catch (error) {
    input.logger?.warn("Folder trust could not be read; project fork profiles are ignored", {
      event: "fork_profiles.trust_read_failed",
      module: "bootstrap.agent_customization",
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }

  try {
    const userText = await readOptional(join(input.storageRoot, STREAM_RULES_FILE_NAME));
    const projectText = await readOptional(join(input.workspacePath, ".orvlet", STREAM_RULES_FILE_NAME));
    let projectTrusted = false;
    if (projectText !== undefined) {
      const snapshot = await loadFolderTrustSnapshot(resolveFolderTrustFilePath(input.env));
      projectTrusted = isFolderTrustedForAutomation({
        file: snapshot.file,
        readError: snapshot.readError,
        key: folderTrustKey({
          workspacePath: input.workspacePath,
          ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        }),
      });
    }
    const user = userText === undefined ? undefined : parseStreamRulesText(userText);
    const project = projectText === undefined ? undefined : parseStreamRulesText(projectText);
    const issues = (user?.issues.length ?? 0) + (project?.issues.length ?? 0);
    if (issues > 0) {
      input.logger?.warn("Ignored stream rules", {
        event: "stream_rules.rules_ignored",
        module: "bootstrap.agent_customization",
        count: issues,
        ids: [...(user?.issues ?? []), ...(project?.issues ?? [])].flatMap((issue) => (issue.id ? [issue.id] : [])),
      });
    }
    const resolved = resolveStreamRules({
      ...(user ? { user: user.file } : {}),
      ...(project ? { project: project.file } : {}),
      projectTrusted,
    });
    if (resolved.rules.length > 0 || resolved.loopMonitor) result.streamRules = resolved;
    if (project && !projectTrusted && project.file.rules.length > 0) {
      input.logger?.info("Project stream rules ignored in an untrusted folder", {
        event: "stream_rules.project_untrusted",
        module: "bootstrap.agent_customization",
        count: project.file.rules.length,
      });
    }
  } catch (error) {
    input.logger?.warn("Stream rules could not be read; none are used", {
      event: "stream_rules.read_failed",
      module: "bootstrap.agent_customization",
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
  return result;
}

/**
 * Records successful Skill tool loads in `<storage root>/skill-usage.json`. Writes are serialized
 * within the process and replace the file atomically; a failed write is logged and dropped.
 */
export function withSkillUsageRecording(
  port: SkillPort,
  input: { storageRoot: string; logger?: CustomizationLogger; now?: () => number },
): SkillPort {
  const path = join(input.storageRoot, SKILL_USAGE_FILE_NAME);
  const now = input.now ?? Date.now;
  let queue: Promise<void> = Promise.resolve();
  const record = (skillPath: string, name: string) => {
    queue = queue
      .then(async () => {
        const at = now();
        const file = recordSkillUse(parseSkillUsageText(await readOptional(path), at), { path: skillPath, name, at });
        await mkdir(dirname(path), { recursive: true });
        const temporary = `${path}.${process.pid}.tmp`;
        await writeFile(temporary, `${JSON.stringify(file)}\n`, { mode: 0o600 });
        await rename(temporary, path);
      })
      .catch((error: unknown) => {
        input.logger?.warn("Skill use could not be recorded", {
          event: "skill_usage.write_failed",
          module: "bootstrap.agent_customization",
          errorName: error instanceof Error ? error.name : typeof error,
        });
      });
  };
  return {
    discoverSkills: (request, options) => port.discoverSkills(request, options),
    async loadSkill(request, options) {
      const loaded = await port.loadSkill(request, options);
      record(loaded.metadata.path, loaded.metadata.name);
      return loaded;
    },
  };
}
