// ============================================================
// Context Builder - System prompt assembly
// ============================================================

import type { ModelInputMessage } from "@orvlet/contracts";
import type {
  ContextMetaUserAttachment,
  ContextSection,
  ContextBuildResult,
  ContextBuilderConfig,
  EnvInfo,
} from "./types.js";
import type { ToolRegistry } from "../tool/registry.js";
import { estimateTokens } from "./utils.js";
import { buildCliPrefixSection } from "./sections/cli-prefix.js";
import { buildIdentitySection } from "./sections/identity.js";
import { buildWorkflowActorIdentitySection } from "./sections/workflow-actor.js";
import { buildEnvInfoSection, buildGitSystemContextSection } from "./sections/env-info.js";
import { buildDesignGateRuleSection, buildOrvletGuideRuleSection, buildSkillsSection } from "./sections/skills.js";
import { buildRequestUserContextSection } from "./sections/request-user-context.js";
import { buildExtensionContextSection } from "../extensions/context.js";
import { buildCurrentDateSection } from "./sections/current-date.js";
import { buildWorkspaceInstructionsSection } from "./sections/workspace-instructions.js";
import { buildPromotedHarnessSection } from "./sections/promoted-harness.js";
import { buildAgentProfileSection } from "./sections/agent-profile.js";
import { buildInheritedInstructionsSection } from "./sections/inherited-instructions.js";
import { buildMemorySection } from "./sections/memory.js";
import { buildWorkingMethodSection } from "./sections/working-method.js";
import { buildDesktopContextSection } from "./sections/desktop.js";
import {
  COMPACT_GIT_RECENT_COMMIT_LIMIT,
  COMPACT_GIT_STATUS_LINE_LIMIT,
  MINIMAL_GIT_RECENT_COMMIT_LIMIT,
  MINIMAL_GIT_STATUS_LINE_LIMIT,
  buildCompactDesktopContextSection,
  buildCompactIdentitySection,
  buildCompactMemorySection,
} from "./sections/compact.js";
import {
  buildContextManagementSection,
  buildDynamicBehaviorSection,
  buildOutputStyleSection,
  buildSessionGuidanceSection,
} from "./dynamic-sections.js";

// -----------------------------------------------
// Context Builder
// -----------------------------------------------

const EPHEMERAL_CACHE_CONTROL = { type: "ephemeral" as const };
/** The registration name of the Skill tool (matches metadata.name in tool/handlers/skill.ts; there is no constant in contracts). */
const SKILL_TOOL_NAME = "Skill";

export class ContextBuilder {
  private config: ContextBuilderConfig;
  private customSections: ContextSection[] = [];

  constructor(config: ContextBuilderConfig) {
    this.config = config;
  }

  /**
   * Keep compatible entrance. tool description by model request of tools The field carries, no more mirror in system prompt.
   */
  setToolRegistry(_registry: ToolRegistry): this {
    return this;
  }

  setEnvInfo(envInfo: EnvInfo): this {
    this.config = {
      ...this.config,
      envInfo,
    };
    return this;
  }

  /**
   * Add to customization section (for subsequent expansion)
   */
  addSection(
    section: Omit<ContextSection, "chars" | "tokens" | "injectionTarget" | "cacheHint"> &
      Partial<Pick<ContextSection, "injectionTarget" | "cacheHint">>,
  ): this {
    this.customSections.push({
      ...section,
      injectionTarget: section.injectionTarget ?? "system",
      cacheHint: section.cacheHint ?? "dynamic",
      chars: section.content.length,
      tokens: estimateTokens(section.content),
    });
    return this;
  }

  /**
   * Building context, Return to structured results
   */
  build(): ContextBuildResult {
    const sections: ContextSection[] = [];
    const activeOutputStyle = this.config.outputStyle?.prompt.trim()
      ? this.config.outputStyle
      : undefined;
    const customSystemPrompt = this.config.customSystemPrompt?.trim();
    const hasCustomSystemPrompt = Boolean(customSystemPrompt);
    // Workflow agent identity: the third path.
    // opposed to customSystemPrompt -- the two can be linked (the persona enters as workflowActor,
    // systemPrompt should not be set again); a silent failure rather than a silent choice.
    const workflowActor = this.config.workflowActor;
    if (workflowActor !== undefined && hasCustomSystemPrompt) {
      throw new Error(
        "ContextBuilder: workflowActor and customSystemPrompt are mutually exclusive",
      );
    }
    const isWorkflowActor = workflowActor !== undefined;
    // Compact applies to the default interactive prompt only (specs/provider-neutral-models.md "Prompt size").
    // Minimal (small context windows) uses the compact prompt text; only its tool set is smaller.
    const compact =
      (this.config.promptProfile === "compact" || this.config.promptProfile === "minimal") &&
      !hasCustomSystemPrompt &&
      !isWorkflowActor;

    // 1. CLI / product prefix. Keep this as the short leading identity block.
    // "You are Orvlet, an interactive coding agent"to one
    // The sub-agent who only speaks to the script, and may not even read the file tools, is the wrong identity and goes ahead of the right identity section.
    // Overrides of editable sections (specs/prompt-templates.md); locked sections never read them.
    const templates = this.config.promptTemplates ?? {};
    if (!isWorkflowActor) {
      const cliPrefix = buildCliPrefixSection(templates.cli_prefix);
      if (cliPrefix) sections.push(cliPrefix);
    }

    // 2. Stable agent behavior or custom prompt body
    if (hasCustomSystemPrompt) {
      sections.push(
        createSection({
          name: "Custom System Prompt",
          source: "custom_system_prompt",
          injectionTarget: "system",
          cacheHint: "stable",
          content: customSystemPrompt ? `\n${customSystemPrompt}` : "",
        }),
      );
    } else if (workflowActor !== undefined) {
      sections.push(buildWorkflowActorIdentitySection(workflowActor));
    } else if (compact) {
      sections.push(buildCompactIdentitySection(activeOutputStyle, this.config.systemPromptProfile));
    } else {
      sections.push(buildIdentitySection(activeOutputStyle));
    }

    // 3. Dynamic system context
    // custom prompt Not just replacing
    // stable body, rather than the default system prompt The system and systemContext; Otherwise the user provides
    // custom prompt It will still be mixed Session Guidance / output style The Dynamics system The section.
    // The workflow agent is overthrown to the three paragraphs of the “Interaction with the User” ( desktop, Dynamic Behavior, session
    // guidance — the contract has been report outcomes faithfully transfer to, keep memory and the subsequent parts.
    if (!hasCustomSystemPrompt) {
      if (!isWorkflowActor && this.config.presentationSurface === "orvlet_desktop") {
        const desktop = compact
          ? buildCompactDesktopContextSection(templates.compact_desktop_context, this.config.promptProfile === "minimal")
          : buildDesktopContextSection(templates.desktop_context);
        if (desktop) sections.push(desktop);
      }

      if (!isWorkflowActor && this.config.workingMethodEnabled !== false) {
        sections.push(buildWorkingMethodSection(compact, this.config.promptProfile === "minimal"));
      }

      // behaviour part right after stable sp... (the compact identity already carries these rules)
      if (!isWorkflowActor && !compact) {
        sections.push(buildDynamicBehaviorSection(templates.communication));
      }

      // Session-specific guidance
      const sessionGuidanceSection =
        isWorkflowActor || compact
          ? null
          : buildSessionGuidanceSection(
              this.config.guidanceToolNames ?? [],
              this.config.skillInstructionsEnabled !== false &&
                (this.config.skills?.skills.length ?? 0) > 0,
            );
      if (sessionGuidanceSection) {
        sections.push(sessionGuidanceSection);
      }

      // Memory
      if (this.config.memoryRoot) {
        const memorySection = compact
          ? buildCompactMemorySection(this.config.memoryRoot, this.config.guidanceToolNames?.includes("MemoryRetain") === true)
          : buildMemorySection(this.config.memoryRoot);
        if (memorySection) {
          sections.push(memorySection);
        }
      }
      sections.push(buildEnvInfoSection(this.config.envInfo, this.config.model));

      // Output Style
      const outputStyleSection = buildOutputStyleSection(activeOutputStyle);
      if (outputStyleSection) {
        sections.push(outputStyleSection);
      }

      // Context Management
      if (!compact) {
        const contextManagement = buildContextManagementSection(templates.context_management);
        if (contextManagement) sections.push(contextManagement);
      }

      const gitSystemContextSection = buildGitSystemContextSection(
        this.config.envInfo,
        compact
          ? this.config.promptProfile === "minimal"
            ? {
                statusLines: MINIMAL_GIT_STATUS_LINE_LIMIT,
                recentCommits: MINIMAL_GIT_RECENT_COMMIT_LIMIT,
              }
            : {
                statusLines: COMPACT_GIT_STATUS_LINE_LIMIT,
                recentCommits: COMPACT_GIT_RECENT_COMMIT_LIMIT,
              }
          : undefined,
      );
      if (gitSystemContextSection) {
        sections.push(gitSystemContextSection);
      }
    }

    // 4. Skills appear as a meta user system-reminder, matching provider block layout.
    // guidanceToolNames is runtime Currently
    // If Skill tool is unregistered for this agent, do not mislead it into thinking it can invoke skills.
    if (
      this.config.skillInstructionsEnabled !== false &&
      this.config.skills &&
      this.skillToolAvailable() &&
      !compact
    ) {
      const skillsSection = buildSkillsSection({
        outcome: this.config.skills,
        metadataBudget: this.config.skillMetadataBudget,
        ...(this.config.skillInlineText ? { inlineText: this.config.skillInlineText } : {}),
      });
      if (skillsSection) {
        sections.push(skillsSection);
      }
      const guideRule = buildOrvletGuideRuleSection(this.config.skills);
      if (guideRule) sections.push(guideRule);
      // The design gate (specs/design-gate.md): on unless the user turned it off, and only for a main task.
      if (this.config.designGateEnabled !== false && !this.config.workflowActor) {
        const designRule = buildDesignGateRuleSection(this.config.skills);
        if (designRule) sections.push(designRule);
      }
    }

    // 5. Meta user context: workspace instructions/project memory first, date second.
    const minimalProfile = this.config.promptProfile === "minimal";
    const requestUserContextSection = buildRequestUserContextSection({
      userInstructions: this.config.userInstructions,
      memoryIndexContent: this.config.memoryIndexContent,
      memoryPinnedContent: this.config.memoryPinnedContent,
      memoryRoot: this.config.memoryRoot,
      ...(minimalProfile ? { maxInstructionChars: 700, maxMemoryChars: 350 } : {}),
    });
    if (requestUserContextSection) {
      sections.push(requestUserContextSection);
    }

    // Instructions inherited from other agent tools, after AGENTS.md (specs/config-inheritance.md).
    const inheritedInstructionsSection = buildInheritedInstructionsSection(
      this.config.inheritedContext,
    );
    if (inheritedInstructionsSection) {
      sections.push(
        minimalProfile
          ? capSectionForMinimalWindow(inheritedInstructionsSection, 240)
          : inheritedInstructionsSection,
      );
    }

    // Host workspace instructions: omit unoffered CodeMap guidance and cap on Minimal so 8K keeps headroom.
    const workspaceInstructionsText =
      minimalProfile &&
      this.config.workspaceInstructions &&
      !this.config.guidanceToolNames?.includes("CodeMap")
        ? this.config.workspaceInstructions
            .split("\n")
            .filter((line) => !/\bCodeMap\b/i.test(line))
            .join("\n")
            .trim()
        : this.config.workspaceInstructions;
    const workspaceInstructionsSection = buildWorkspaceInstructionsSection(
      workspaceInstructionsText,
    );
    if (workspaceInstructionsSection) {
      sections.push(
        minimalProfile
          ? capSectionForMinimalWindow(workspaceInstructionsSection, 240)
          : workspaceInstructionsSection,
      );
    }

    // The harness the user promoted after diff review (row 1596): same text in every profile.
    const promotedHarnessSection = buildPromotedHarnessSection(this.config.promotedHarness);
    if (promotedHarnessSection) sections.push(promotedHarnessSection);

    // Extension context providers, called once per task (specs/extensions.md); none in Minimal.
    if (this.config.promptProfile !== "minimal") {
      const extensionContextSection = buildExtensionContextSection(this.config.extensionContext);
      if (extensionContextSection) sections.push(extensionContextSection);
    }

    // Main-agent profile instructions (specs/agent-profiles.md): same text in both prompt profiles.
    const agentProfileSection = buildAgentProfileSection(this.config.agentProfile);
    if (agentProfileSection) {
      sections.push(agentProfileSection);
    }

    const currentDateSection = buildCurrentDateSection(this.config.currentDate);
    if (currentDateSection) {
      sections.push(currentDateSection);
    }

    // 6. Custom sections
    sections.push(...this.customSections);

    const orderedSections = orderSectionsForInjection(sections);

    // The total calculation
    const totalChars = orderedSections.reduce((sum, s) => sum + s.chars, 0);
    const totalTokens = orderedSections.reduce((sum, s) => sum + s.tokens, 0);

    const systemMessages = this.assembleSystemMessages(orderedSections);
    const metaUserAttachments = this.assembleMetaUserAttachments(orderedSections);

    return {
      sections: orderedSections,
      totalChars,
      totalTokens,
      systemMessages,
      metaUserAttachments,
    };
  }

  private skillToolAvailable(): boolean {
    const names = this.config.guidanceToolNames;
    return names === undefined || names.includes(SKILL_TOOL_NAME);
  }

  private assembleSystemMessages(sections: ContextSection[]): ModelInputMessage[] {
    const messages: ModelInputMessage[] = [];

    const cliPrefixContent = buildSectionContent(
      sections.filter(
        (section) => section.injectionTarget === "system" && section.source === "cli_prefix",
      ),
    );
    if (cliPrefixContent) {
      messages.push({
        role: "system",
        content: cliPrefixContent,
        cacheControl: EPHEMERAL_CACHE_CONTROL,
      });
    }

    const stableBodyContent = buildSectionContent(
      sections.filter(
        (section) =>
          section.injectionTarget === "system" &&
          section.cacheHint === "stable" &&
          section.source !== "cli_prefix",
      ),
    );
    if (stableBodyContent) {
      messages.push({
        role: "system",
        content: stableBodyContent,
        cacheControl: EPHEMERAL_CACHE_CONTROL,
      });
    }

    const dynamicSystemContent = buildSectionContent(
      sections.filter(
        (section) => section.injectionTarget === "system" && section.cacheHint === "dynamic",
      ),
    );
    if (dynamicSystemContent) {
      messages.push({
        role: "system",
        content: `\n\n${dynamicSystemContent}`,
      });
    }

    return messages;
  }

  private assembleMetaUserAttachments(sections: ContextSection[]): ContextMetaUserAttachment[] {
    const attachments: ContextMetaUserAttachment[] = [];

    const skillsContent = buildSkillsMetaUserBody(
      sections.filter(
        (section) => section.injectionTarget === "meta_user" && section.source === "skills",
      ),
    );
    if (skillsContent) {
      attachments.push({
        source: "skills_listing",
        content: skillsContent,
      });
    }

    // orderSectionsForInjection already places stable meta_user instructions ahead of dynamic context
    // (env/git/date/memory), preserving an unbroken byte-stable KV prefix inside context_prefix.
    const contextContent = buildContextMetaUserBody(
      sections.filter(
        (section) => section.injectionTarget === "meta_user" && section.source !== "skills",
      ),
    );
    if (contextContent) {
      attachments.push({ source: "context_prefix", content: contextContent });
    }

    return attachments;
  }
}

function orderSectionsForInjection(sections: ContextSection[]): ContextSection[] {
  return [
    ...sections.filter(
      (section) => section.injectionTarget === "system" && section.cacheHint === "stable",
    ),
    ...sections.filter(
      (section) => section.injectionTarget === "system" && section.cacheHint === "dynamic",
    ),
    ...sections.filter(
      (section) => section.injectionTarget === "meta_user" && section.cacheHint === "stable",
    ),
    ...sections.filter(
      (section) => section.injectionTarget === "meta_user" && section.cacheHint === "dynamic",
    ),
  ];
}

export function buildContextMetaUserBody(sections: ContextSection[]): string | null {
  if (sections.length === 0) return null;

  return [
    "Supplemental session context provided for reference:",
    buildSectionContent(sections),
    "",
    "      Note: apply the context above only where directly relevant to the user's request.",
  ].join("\n");
}

export function buildSkillsMetaUserBody(sections: ContextSection[]): string | null {
  const content = buildSectionContent(sections);
  if (!content) {
    return null;
  }

  return content;
}

function buildSectionContent(sections: ContextSection[]): string {
  return sections.map((section) => section.content).join("\n\n");
}

function createSection(input: {
  name: string;
  source: ContextSection["source"];
  injectionTarget: ContextSection["injectionTarget"];
  cacheHint: ContextSection["cacheHint"];
  content: string;
}): ContextSection {
  return {
    ...input,
    chars: input.content.length,
    tokens: estimateTokens(input.content),
    preview: input.content.slice(0, 100),
  };
}

function capSectionForMinimalWindow(section: ContextSection, maxChars: number): ContextSection {
  if (section.content.length <= maxChars) return section;
  const suffix = "\n\n[Truncated for small context window.]";
  const headChars = Math.max(80, maxChars - suffix.length);
  const content = `${section.content.slice(0, headChars).trimEnd()}${suffix}`;
  return {
    ...section,
    content,
    chars: content.length,
    tokens: estimateTokens(content),
    preview: content.slice(0, 100),
  };
}

// -----------------------------------------------
// Factory
// -----------------------------------------------

export function createContextBuilder(config: ContextBuilderConfig): ContextBuilder {
  return new ContextBuilder(config);
}
