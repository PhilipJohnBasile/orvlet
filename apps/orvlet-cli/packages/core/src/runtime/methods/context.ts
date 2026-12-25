import { desktopContextPrefix } from "./desktop-skill-listing.js";
import { join } from "node:path";

import {
  traceContextToLogContext,
  createContextBuilder,
  createSubagentContextBuilder,
} from "../deps.js";
import type {
  Model,
  ModelToolCall,
  SkillLoadOutcome,
  TraceContext,
  ContextSourceSnapshot,
  ContextBuilder,
  ContextBuilderConfig,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { ensureMemoryDirectoryExists } from "../../memory/directory.js";
import { loadPinnedMemoryContent, runDueMemoryConsolidation } from "../helpers/project-memory-context.js";
import { interpolatePromptTemplateOverrides } from "@orvlet/shared/prompt-templates";
import { buildPromptTemplateVariables } from "../helpers/prompt-template-variables.js";
import { formatProjectMemoryIndexContent } from "../../memory/index-content.js";
import { buildProjectMemoryIndexView } from "../helpers/project-memory-index-view.js";
import {
  createReadFileStateKey,
  normalizeReadFileStateMtimeMs,
} from "../../tool/read-file-state.js";
import { resolveEnabledProjectMemoryRoot } from "../helpers/project-memory.js";
import { resolveRuntimeProjectFolders } from "../helpers/project-folders.js";
import { ensureRuntimeTaskScratchDirectory, resolveRuntimeTaskScratchDirectory } from "../helpers/task-scratch.js";
import { buildContextHistoryEntries } from "./context-history-entries.js";
import { resolveRuntimeEmbeddedSearchEnabled } from "./embedded-search-branch.js";
import { getContextSourceShellDisplayName } from "./session-shell-environment.js";
import { resolveRuntimePromptProfile } from "../helpers/prompt-profile.js";
import { startInstructionsLoadedHooks } from "./hooks-instructions.js";
import { collectExtensionContext } from "../../extensions/context.js";
import { resolveSkillLoadingPlan } from "./skill-loading.js";

export { buildContextHistoryEntries };

export async function ensureContextInitialized(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
  model?: Model,
): Promise<void> {
  if (this.contextInitialized) return;

  const snapshot = await resolveContextSourceSnapshot(this, this.workingDirectory, traceContext);

  this.workingDirectory = snapshot.workingDirectory;
  // After a Bash cd, workingDirectory will change, but workspaceRoot still indicates the session's initial workspace boundary.
  this.workspaceRoot = snapshot.workingDirectory;
  // Multi-folder projects (specs/multi-folder-projects.md): the environment names every folder.
  const additionalDirectories = await resolveRuntimeProjectFolders(this);
  if (additionalDirectories.length > 0) {
    snapshot.envInfo = { ...snapshot.envInfo, additionalDirectories };
  }
  // The task's scratch folder (specs/task-scratch.md), named only once it exists.
  const scratchDirectory = await ensureRuntimeTaskScratchDirectory(resolveRuntimeTaskScratchDirectory(this));
  if (scratchDirectory) snapshot.envInfo = { ...snapshot.envInfo, scratchDirectory };
  this.contextSourceSnapshot = snapshot;
  // InstructionsLoaded hooks (specs/hooks.md, "Runtime events"): the instruction files the task starts with.
  startInstructionsLoadedHooks(this, snapshot.userInstructions, "session_start", traceContext);
  this.startMcpStartup(traceContext);
  this.skillLoadOutcome = await this.discoverSkillsForContext(traceContext);
  await resolveSkillLoadingPlan(this, traceContext);
  this.memoryRoot = await this.loadProjectMemoryRoot(traceContext);
  // Daily consolidation runs before the index is read, so the prompt shows its result.
  await runDueMemoryConsolidation(this, this.memoryRoot);
  this.memoryIndexContent = await loadProjectMemoryIndexContent(this, this.memoryRoot);
  this.memoryPinnedContent = await loadPinnedMemoryContent(this, this.memoryRoot);
  // Extension context providers run once per task, like AGENTS.md (specs/extensions.md).
  this.extensionContext = await collectExtensionContext(this.extensionPort, {
    cwd: this.workingDirectory,
    workspaceRoot: this.workspaceRoot,
    sessionId: String(this.sessionId),
  });
  this.contextBuilder = this.createContextBuilderFromSnapshot(snapshot, this.memoryRoot, {
    memoryIndexContent: this.memoryIndexContent,
    model,
  });
  this.initializeMessageHistoryFromContext(this.contextBuilder, traceContext);
  this.contextInitialized = true;
}

export async function resolveContextSourceSnapshot(
  runtime: AgentRuntimeInternal,
  workingDirectory: string,
  traceContext: TraceContext,
): Promise<ContextSourceSnapshot> {
  if (!runtime.contextSourcePort) return runtime.createConfigOnlyContextSnapshot(workingDirectory);
  const shellDisplayName = getContextSourceShellDisplayName(runtime);
  return runtime.contextSourcePort.resolveContextSources(
    {
      workingDirectory,
      currentDate: runtime.config.currentDate,
      effectiveShellDisplayName: shellDisplayName,
      envInfo: runtime.config.envInfo,
      userInstructions: runtime.config.userInstructions
        ? {
            ...runtime.config.userInstructions,
            workingDirectory: runtime.config.userInstructions.workingDirectory ?? workingDirectory,
          }
        : undefined,
      projectContext: runtime.config.projectContext,
      trace: traceContext,
    },
    { signal: undefined },
  );
}

export async function getSkillCatalog(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<SkillLoadOutcome> {
  // Composer has been independently scanning the disk, so what runs in a Session will see AgentRuntime.
  // Newly discovered Skill. It first passes through the runtime's only context entry point and returns a defensive copy.
  // Keep the UI's quick snapshot of the skills actually available in this session consistent; a new runtime will naturally rediscover them.
  await this.ensureContextInitialized(traceContext);
  const outcome = this.skillLoadOutcome ?? {
    skills: [],
    diagnostics: [],
    totalDiscovered: 0,
  };
  const skills = outcome.skills.map((skill) => ({ ...skill }));
  // Row 3400: merge connected SEP-2640 MCP-served skills (`server:skill`) alongside local skills
  // without failing or blocking local discovery if an external server is unavailable.
  if (this.mcpPort?.listSkills && this.config.mcp?.enabled !== false) {
    const listed = await this.mcpPort
      .listSkills({}, { signal: undefined })
      .catch(() => ({ skills: [], errors: [] }));
    const existingKeys = new Set(
      skills.map((skill) => `${skill.qualifiedName ?? skill.name}\0${skill.path}`),
    );
    for (const mcpSkill of listed.skills) {
      const qualifiedName = `${mcpSkill.serverName}:${mcpSkill.name}`;
      const key = `${qualifiedName}\0${mcpSkill.uri}`;
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      skills.push({
        name: mcpSkill.name,
        description: mcpSkill.description,
        qualifiedName,
        path: mcpSkill.uri,
        directory: "",
        rootPath: "",
        scope: "user",
        source: "remote",
        safeToAutoLoad: false,
        frontmatterKeys: [],
      });
    }
  }
  return {
    skills,
    diagnostics: outcome.diagnostics.map((diagnostic) => ({ ...diagnostic })),
    totalDiscovered: skills.length,
  };
}

export function createContextBuilderFromSnapshot(
  this: AgentRuntimeInternal,
  snapshot: ContextSourceSnapshot,
  memoryRoot?: string,
  options: { memoryIndexContent?: string; model?: Model; persistEnvInfo?: boolean } = {},
): ContextBuilder {
  const envInfo = snapshot.envInfo;
  // The synchronous preview / config-only fallback will be constructed with an unknown envInfo.
  // Such temporary values cannot rewrite config; the first round is the real context source, and it will be seen as manifest envInfo,
  // and jumping from there, Node env/git and detection.
  if (options.persistEnvInfo !== false) {
    // The implementation model is part of the model step, not a re-writing of the Context Source.
    this.config.envInfo = envInfo;
  }
  if (this.config.subagentContext) {
    return createSubagentContextBuilder({
      agentPrompt: this.config.subagentContext.agentPrompt,
      currentDate: snapshot.currentDate,
      envInfo,
      model: options.model,
      skillInstructionsEnabled: this.config.skillInstructionsEnabled,
      skillMetadataBudget: this.config.skillMetadataBudget,
      skills: this.skillLoadOutcome,
      userInstructions: this.config.subagentContext.userInstructions,
    });
  }

  const contextConfig: ContextBuilderConfig = {
    workingDirectory: snapshot.workingDirectory,
    envInfo,
    model: options.model,
    presentationSurface: this.config.presentationSurface,
    currentDate: snapshot.currentDate,
    userInstructions: snapshot.userInstructions,
    projectContext: snapshot.projectContext,
    memoryIndexContent: options.memoryIndexContent,
    ...(memoryRoot && this.memoryPinnedContent ? { memoryPinnedContent: this.memoryPinnedContent } : {}),
    memoryRoot,
    workspaceInstructions: this.config.workspaceInstructions,
    ...(snapshot.promotedHarness ? { promotedHarness: snapshot.promotedHarness } : {}),
    ...(this.extensionContext ? { extensionContext: this.extensionContext } : {}),
    ...(this.config.agentProfile ? { agentProfile: this.config.agentProfile } : {}),
    inheritedContext: this.config.inheritedContext,
    skills: this.skillLoadOutcome,
    agentProfiles: this.config.subagents?.profiles,
    embeddedSearchEnabled: resolveRuntimeEmbeddedSearchEnabled(this),
    skillInstructionsEnabled: this.config.skillInstructionsEnabled,
    skillMetadataBudget: this.config.skillMetadataBudget,
    ...(this.skillInlineText ? { skillInlineText: this.skillInlineText } : {}),
    designGateEnabled: this.config.designGateEnabled,
    customSystemPrompt: this.config.systemPrompt,
    workflowActor: this.config.workflowActor,
    language: this.config.language,
    outputStyle: this.config.outputStyle,
    compact: this.config.compact,
    guidanceToolNames: this.getTools(options.model).map((tool) => tool.name),
    promptProfile: resolveRuntimePromptProfile(this, options.model),
    ...(this.config.systemPromptProfile && this.config.systemPromptProfile !== "frontier-full"
      ? { systemPromptProfile: this.config.systemPromptProfile }
      : {}),
    // Only the task's own prompt uses the user's templates (specs/prompt-templates.md).
    ...(this.config.promptTemplates && !this.config.workflowActor && !this.config.systemPrompt
      ? {
          promptTemplates: interpolatePromptTemplateOverrides(
            this.config.promptTemplates,
            buildPromptTemplateVariables(this, snapshot, options.model),
          ),
        }
      : {}),
  };

  return createContextBuilder(contextConfig).setToolRegistry(this.registry);
}

export async function loadProjectMemoryRoot(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<string | undefined> {
  const memoryRoot = resolveEnabledProjectMemoryRoot(this.config, this.workspaceRoot);
  if (!memoryRoot) {
    this.logMemorySkipped(traceContext, "disabled_or_excluded", {
      taskType: this.config.taskType,
    });
    return undefined;
  }
  if (!this.fileSystemPort) {
    this.logMemorySkipped(traceContext, "missing_file_system_port", {
      memoryRoot,
    });
    return undefined;
  }
  await ensureMemoryDirectoryExists(this.fileSystemPort, memoryRoot, traceContext, this.logger);
  return memoryRoot;
}

export async function loadProjectMemoryIndexContent(
  runtime: AgentRuntimeInternal,
  memoryRoot: string | undefined,
): Promise<string | undefined> {
  const fileSystemPort = runtime.fileSystemPort;
  if (!fileSystemPort || !memoryRoot) return undefined;
  const indexPath = join(memoryRoot, "MEMORY.md");
  try {
    const read = await fileSystemPort.readTextFile({ path: indexPath });
    const formattedContent = formatProjectMemoryIndexContent(read.content);
    if (!formattedContent) return undefined;
    // Time labels, contradictions and exclusions (specs/memory-review-corrections.md); a failure
    // here leaves the index out of the request rather than showing hidden memories.
    const viewContent = await buildProjectMemoryIndexView(fileSystemPort, memoryRoot, read.content, runtime.now().getTime());
    runtime.readFileState.set(createReadFileStateKey(indexPath, undefined, undefined), {
      content: read.content,
      isPartialView: formattedContent !== read.content,
      limit: undefined,
      mtimeMs: normalizeReadFileStateMtimeMs(read.revision?.mtimeMs),
      offset: undefined,
      path: indexPath,
      readAt: runtime.now(),
      revisionId: read.revision?.id,
      sizeBytes: read.sizeBytes,
    });
    return viewContent;
  } catch {
    // By default, Memory the branch handles a missing or unreadable index; it is not considered a context source.
    return undefined;
  }
}

export function logMemorySkipped(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
  reason: string,
  context: Record<string, unknown> = {},
): void {
  this.logger?.debug("Memory read skipped", {
    ...traceContextToLogContext(traceContext),
    event: "memory.read.skipped",
    module: "core.runtime",
    reason,
    status: "completed",
    ...context,
  });
}

export async function discoverSkillsForContext(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<SkillLoadOutcome | undefined> {
  if (!this.skillPort) {
    return undefined;
  }

  try {
    const outcome = await this.skillPort.discoverSkills({
      workingDirectory: this.workingDirectory,
      trace: traceContext,
    });
    this.logger?.debug("Skills discovered", {
      ...traceContextToLogContext(traceContext),
      diagnosticCount: outcome.diagnostics.length,
      module: "core.runtime",
      skillCount: outcome.skills.length,
      totalDiscovered: outcome.totalDiscovered,
    });
    return outcome;
  } catch (error) {
    this.logger?.warn("Skill discovery failed", {
      ...traceContextToLogContext(traceContext),
      error: error instanceof Error ? error.message : String(error),
      module: "core.runtime",
    });
    return {
      skills: [],
      diagnostics: [
        {
          code: "skill_scan_failed",
          severity: "warning",
          message: error instanceof Error ? error.message : String(error),
        },
      ],
      totalDiscovered: 0,
    };
  }
}

export function createConfigOnlyContextSnapshot(
  this: AgentRuntimeInternal,
  workingDirectory: string,
): ContextSourceSnapshot {
  return {
    workingDirectory,
    envInfo: this.config.envInfo ?? {
      cwd: workingDirectory,
      platform: "unknown",
      shell: "unknown",
      osVersion: "unknown",
      nodeVersion: "unknown",
    },
    currentDate: this.config.currentDate,
    projectContext: this.config.projectContext,
    diagnostics: [],
  };
}

export function initializeMessageHistoryFromContext(
  this: AgentRuntimeInternal,
  contextBuilder: ContextBuilder,
  traceContext: TraceContext,
): void {
  const contextResult = contextBuilder.build();
  this.latestContextBuildResult = contextResult;
  this.messageHistory.init(buildContextHistoryEntries(desktopContextPrefix(this, contextResult)));

  this.logger?.debug("Context built", {
    ...traceContextToLogContext(traceContext),
    event: "context.built",
    module: "core.runtime",
    sectionCount: contextResult.sections.length,
    status: "completed",
    tokenMethod: "estimated",
    tokenizer: "orvlet.estimateTokens.v1",
    totalChars: contextResult.totalChars,
    totalTokens: contextResult.totalTokens,
    sections: contextResult.sections.map((s) => ({
      name: s.name,
      source: s.source,
      chars: s.chars,
      tokens: s.tokens,
      tokenMethod: "estimated",
      confidence: "medium",
      tokenizer: "orvlet.estimateTokens.v1",
      preview: s.preview,
      content: s.content,
    })),
  });
}

export function extractToolCallsFromResult(
  this: AgentRuntimeInternal,
  result: any,
): ModelToolCall[] {
  const calls = new Map<string, ModelToolCall>();
  function collect(items: unknown) {
    if (!Array.isArray(items)) return;
    for (const tc of items) {
      const blockIndex = Number.isSafeInteger(tc.blockIndex) && tc.blockIndex >= 0 ? tc.blockIndex : undefined;
      const previous = calls.get(tc.id);
      if (previous) {
        // A provider can expose the index on just one of the two result shapes.
        if (previous.blockIndex === undefined && blockIndex !== undefined) previous.blockIndex = blockIndex;
        continue;
      }
      calls.set(tc.id, {
        id: tc.id,
        name: tc.name ?? tc.toolName,
        input: tc.input,
        providerExecuted: tc.providerExecuted,
        ...(blockIndex !== undefined ? { blockIndex } : {}),
      });
    }
  }

  for (const response of result.responses ?? result.finishReasons ?? []) collect(response.toolCalls);
  collect(result.toolCalls);
  return [...calls.values()];
}

export function shouldStreamModelText(this: AgentRuntimeInternal): boolean {
  return this.config.modelStreaming === "on";
}
