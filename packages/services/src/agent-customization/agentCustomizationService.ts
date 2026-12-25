// Local Host files that customize the built-in agent: prompt template overrides
// (specs/prompt-templates.md), stream rules (specs/stream-rules.md) and the skill usage record read
// by the skill curator (specs/skill-curator.md). The agent reads the same files when a task's
// runtime starts; this service only reads and writes them for the settings page. No network.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isFolderTrustedForAutomation, folderTrustKey } from "@orvlet/shared/folder-trust";
import {
  PROMPT_TEMPLATES_FILE_NAME,
  applyPromptTemplateSave,
  parsePromptTemplatesText,
  promptTemplatesSaveSchema,
} from "@orvlet/shared/prompt-templates";
import {
  STREAM_RULES_FILE_NAME,
  parseStreamRulesFile,
  parseStreamRulesText,
} from "@orvlet/shared/stream-rules";
import { SKILL_USAGE_FILE_NAME, parseSkillUsageText } from "@orvlet/shared/skill-curator";
import { DESIGN_GATE_FILE_NAME, parseDesignGateText, serializeDesignGate } from "@orvlet/shared/design-gate";
import {
  SUBAGENT_LIMITS_FILE_NAME,
  applySubagentLimitsSave,
  parseSubagentLimitsText,
  resolveSubagentPolicy,
  serializeSubagentLimitsFile,
} from "@orvlet/shared/subagent-limits";
import type {
  IAgentCustomizationService,
  StreamRulesScopeView,
  StreamRulesView,
  WorkspaceCustomizationTarget,
} from "./agentCustomization.js";
import { atomicWriteText } from "#src/fs/atomicFileUtils.js";
import { resolveOrvletStorageRoot } from "#src/subagents/subagentStorage.js";
import { readFolderTrustFile, resolveFolderTrustPath } from "#src/system/folderTrustSettings.js";
import {
  createWorkspaceModelProviderStore,
  type WorkspaceModelProviderStore,
} from "#src/model-provider/workspaceModelProviderStore.js";

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export interface AgentCustomizationServiceOptions {
  /** Test seams. */
  storageRoot?: () => Promise<string>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Shared with the model picker and provider request authentication. */
  workspaceProviders?: WorkspaceModelProviderStore;
}

export function createAgentCustomizationService(
  options: AgentCustomizationServiceOptions = {},
): IAgentCustomizationService {
  const storageRoot = options.storageRoot ?? (() => resolveOrvletStorageRoot());
  const workspaceProviders =
    options.workspaceProviders ??
    createWorkspaceModelProviderStore(options.storageRoot ? { storageRoot } : {});
  const now = options.now ?? Date.now;
  // One write at a time per file, so two quick saves never interleave.
  let writes: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = writes.then(work, work);
    writes = next.catch(() => undefined);
    return next;
  };

  const promptTemplatesPath = async () => join(await storageRoot(), PROMPT_TEMPLATES_FILE_NAME);
  const readPromptTemplates = async () => {
    const path = await promptTemplatesPath();
    const text = await readOptional(path);
    return { path, file: text === undefined ? { version: 1 as const, global: {}, profiles: {} } : parsePromptTemplatesText(text).file };
  };

  const projectPath = (target: WorkspaceCustomizationTarget) => {
    const path = target.workspacePath?.trim();
    // A remote identity is never read from this Host's disk.
    if (!path || (target.workspaceIdentity?.trim() && target.workspaceIdentity.trim() !== path)) return undefined;
    return join(path, ".orvlet", STREAM_RULES_FILE_NAME);
  };

  const readScope = async (path: string): Promise<StreamRulesScopeView> => {
    const text = await readOptional(path);
    if (text === undefined) return { path, exists: false, file: { version: 1, rules: [] }, issues: [] };
    return { path, exists: true, ...parseStreamRulesText(text) };
  };

  const getStreamRules = async (target: WorkspaceCustomizationTarget): Promise<StreamRulesView> => {
    const user = await readScope(join(await storageRoot(), STREAM_RULES_FILE_NAME));
    const path = projectPath(target);
    if (!path) return { user };
    const loaded = await readFolderTrustFile(resolveFolderTrustPath(options.env ? { env: options.env } : {}));
    const trusted = isFolderTrustedForAutomation({
      file: loaded.file,
      readError: Boolean(loaded.error),
      key: folderTrustKey({ workspacePath: target.workspacePath! }),
    });
    return { user, project: { ...(await readScope(path)), trusted } };
  };

  const subagentLimitsPath = async () => join(await storageRoot(), SUBAGENT_LIMITS_FILE_NAME);
  const subagentProjectKey = (target: WorkspaceCustomizationTarget) =>
    target.workspaceIdentity?.trim() || target.workspacePath?.trim() || undefined;
  const getSubagentLimits = async (target: WorkspaceCustomizationTarget) => {
    const path = await subagentLimitsPath();
    const { file, invalid } = parseSubagentLimitsText(await readOptional(path));
    const projectKey = subagentProjectKey(target);
    return { path, file, invalid, ...(projectKey ? { projectKey } : {}), effective: resolveSubagentPolicy(file, projectKey ?? "") };
  };

  const designGatePath = async () => join(await storageRoot(), DESIGN_GATE_FILE_NAME);
  const getDesignGate = async () => parseDesignGateText(await readOptional(await designGatePath()));

  return {
    getPromptTemplates: readPromptTemplates,
    getDesignGate,
    saveDesignGate: (params) =>
      serialized(async () => {
        // A file that could not be read is never overwritten silently.
        if ((await getDesignGate()).invalid) {
          throw new Error("The design gate file could not be read. Fix or remove it before saving.");
        }
        await atomicWriteText(await designGatePath(), serializeDesignGate(params.enabled));
        return getDesignGate();
      }),
    getSubagentLimits,
    saveSubagentLimits: (params) =>
      serialized(async () => {
        const current = await getSubagentLimits(params);
        // A file that could not be read is never overwritten silently: the user fixes or removes it first.
        if (current.invalid) throw new Error("The subagent limits file could not be read. Fix or remove it before saving.");
        const applied = applySubagentLimitsSave(current.file, params.save);
        if (!applied.ok) throw new Error(applied.message);
        await atomicWriteText(current.path, serializeSubagentLimitsFile(applied.file));
        return getSubagentLimits(params);
      }),
    savePromptTemplate: (save) =>
      serialized(async () => {
        const parsed = promptTemplatesSaveSchema.safeParse(save);
        if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid prompt template.");
        const current = await readPromptTemplates();
        const applied = applyPromptTemplateSave(current.file, parsed.data);
        if (!applied.ok) throw new Error(applied.message);
        await atomicWriteText(current.path, `${JSON.stringify(applied.file, null, 2)}\n`);
        return { path: current.path, file: applied.file };
      }),
    getStreamRules,
    saveStreamRules: (params) =>
      serialized(async () => {
        const { file, issues } = parseStreamRulesFile(params.file);
        if (issues.length > 0) {
          const issue = issues[0]!;
          throw new Error(issue.id ? `Rule ${issue.id}: ${issue.reason}` : issue.reason);
        }
        const path =
          params.scope === "user" ? join(await storageRoot(), STREAM_RULES_FILE_NAME) : projectPath(params);
        if (!path) throw new Error("Open a local project to edit its stream rules.");
        // The loop monitor is a user setting only (specs/loop-monitor.md).
        if (params.scope !== "user") delete file.loopMonitor;
        await atomicWriteText(path, `${JSON.stringify(file, null, 2)}\n`);
        return getStreamRules(params);
      }),
    async getSkillUsage() {
      const text = await readOptional(join(await storageRoot(), SKILL_USAGE_FILE_NAME));
      return parseSkillUsageText(text, now());
    },
    getWorkspaceProviders: (target) => workspaceProviders.getView(target),
    setWorkspaceProvider: (params) => workspaceProviders.setProviderEnabled(params),
    resetWorkspaceProviders: (target) => workspaceProviders.reset(target),
  };
}
