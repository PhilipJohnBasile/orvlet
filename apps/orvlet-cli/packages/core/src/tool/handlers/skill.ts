// ============================================================
// Skill Tool Handler
// ============================================================

import { loadRuntimeSkill } from "../../skills/mcp-skill-runtime.js";
import {
  CoreErrorType,
  SkillInputJsonSchema,
  SkillInputSchema,
  SkillOutputJsonSchema,
  SkillOutputSchema,
  createCoreError,
  type SkillRuntimeInput,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";
import { readSkillMcpDependencyNames } from "../skill-mcp-dependencies.js";
import { formatSkillMcpDependencies } from "../skill-mcp-dependency-marker.js";
import type { SkillRunPort } from "../skill-run-port.js";

/** The most of a skill the Skill tool (and a `skill://` read) returns. */
export const MAX_SKILL_BYTES = 100_000;

const skillHandler: ToolHandler = async (input, context) => {
  const { skill } = SkillInputSchema.parse(input) as SkillRuntimeInput;
  const skillPort = context.skillPort;

  if (!skillPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "SkillPort is not configured for Skill tool",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: "Skill",
        },
        recoverable: false,
      },
    );
  }

  const loaded = await loadRuntimeSkill(skillPort,
    {
      name: skill,
      workingDirectory: context.workingDirectory,
      maxBytes: MAX_SKILL_BYTES,
      trace: {
        traceId: context.traceId,
        spanId: context.spanId,
        parentSpanId: context.parentSpanId,
        sessionId: context.sessionId,
        turnId: context.turnId,
      },
    },
    { signal: context.abortSignal },
  );

  context.recordSkillTelemetryMetadata?.({
    ...(loaded.metadata.qualifiedName ? { qualifiedName: loaded.metadata.qualifiedName } : {}),
    ...(loaded.metadata.pluginId ? { pluginId: loaded.metadata.pluginId } : {}),
    source: loaded.metadata.source,
  });

  // The skill's run settings (row 1834, specs/skill-run-settings.md): tools removed and an effort for
  // the rest of this turn, and its own persistent memory.
  const runSettings = await applySkillRunSettings(context.skillRunPort, loaded.metadata);

  // Declared MCP servers (specs/skill-mcp-dependencies.md, "When a skill is used"): the marker lets
  // the runtime load their deferred tools; nothing is configured or connected here.
  // An in-code SDK skill (specs/sdk-inline-skills.md) has no folder: no dependencies, no base directory.
  const inCode = loaded.metadata.source === "sdk";
  const dependencies = inCode
    ? null
    : await readSkillMcpDependencyNames(loaded.baseDirectory, context.abortSignal);

  const body = inCode ? loaded.content : expandSkillContextVariables(loaded.content, loaded.baseDirectory);
  context.skillRunPort?.loaded?.({
    name: loaded.metadata.name,
    ...(loaded.metadata.qualifiedName ? { qualifiedName: loaded.metadata.qualifiedName } : {}),
    ...(loaded.metadata.path ? { path: loaded.metadata.path } : {}),
    content: [`# Skill: ${loaded.metadata.name}`, "", body, inCode ? "" : `Base directory for this skill: ${loaded.baseDirectory}`].join("\n").trimEnd(),
  });

  return [
    `<skill_content name="${loaded.metadata.name}">`,
    `# Skill: ${loaded.metadata.name}`,
    // The desktop's collapsed skill card (row 2183) reads this line; the loader strips frontmatter.
    loaded.metadata.description ? `description: ${loaded.metadata.description.replace(/\s+/gu, " ").trim()}` : "",
    "",
    body,
    "",
    inCode ? "" : `Base directory for this skill: ${loaded.baseDirectory}`,
    inCode ? "" : "Relative paths in this skill are relative to this base directory.",
    loaded.truncated ? "[Skill content truncated]" : "",
    runSettings,
    "</skill_content>",
    dependencies && dependencies.servers.length > 0 ? formatSkillMcpDependencies(dependencies) : "",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
};

/** Applies a skill's effort, removed tools and memory; the returned lines tell the model what changed. */
async function applySkillRunSettings(
  port: SkillRunPort | undefined,
  metadata: { name: string; effort?: string; disallowedTools?: string[]; memory?: "user" | "project" | "local" },
): Promise<string> {
  if (!port || (!metadata.effort && !metadata.disallowedTools?.length && !metadata.memory)) return "";
  const lines: string[] = [];
  if (metadata.effort || metadata.disallowedTools?.length) {
    port.activate({ skill: metadata.name, ...(metadata.effort ? { effort: metadata.effort } : {}), disallowedTools: metadata.disallowedTools ?? [] });
    if (metadata.disallowedTools?.length) {
      lines.push(`While this skill is active (until the end of this turn) these tools are not available: ${metadata.disallowedTools.join(", ")}.`);
    }
    if (metadata.effort) lines.push(`This skill asks for ${metadata.effort} reasoning effort; it applies when the model offers that level.`);
  }
  if (metadata.memory) {
    const memory = await port.memoryPrompt({ skill: metadata.name, scope: metadata.memory }).catch(() => undefined);
    if (memory) lines.push(`<skill_memory scope="${metadata.memory}">`, memory, "</skill_memory>");
  }
  return lines.join("\n");
}

function expandSkillContextVariables(content: string, baseDirectory: string): string {
  // only Skill It is clear that the tool has been charged skill The directory, so the variable replacement is limited here to be completed.
  return content.replace(/\$\{(CLAUDE_SKILL_DIR|ORVLET_SKILL_DIR)\}/gu, baseDirectory);
}

export const skillToolEntry: ToolEntry = {
  capability: "Load local skill instructions into the current session context",
  metadata: {
    name: "Skill",
    description: `Execute a skill within the main conversation

When users ask you to perform tasks, check if any of the available skills match. Skills provide specialized capabilities and domain knowledge.

When users reference a "slash command" or "/<something>", they are referring to a skill. Use this tool to invoke it.

How to invoke:
- Set \`skill\` to the exact name of an available skill (no leading slash). For plugin-namespaced skills use the fully qualified \`plugin:skill\` form. For an explicit MCP slash invocation, preserve the leading slash in /server:skill.
- Set \`args\` to pass optional arguments.

Important:
- Available skills are listed in system-reminder messages in the conversation
- Only invoke a skill that appears in that list, or one the user explicitly typed as \`/<name>\` in their message. Never guess or invent a skill name from training data; otherwise do not call this tool
- When a skill matches the user's request, this is a BLOCKING REQUIREMENT: invoke the relevant Skill tool BEFORE generating any other response about the task
- NEVER mention a skill without actually calling this tool
- Do not invoke a skill that is already running
- Do not use this tool for built-in CLI commands (like /help, /clear, etc.)
- If you see a <command-name> tag in the current conversation turn, the skill has ALREADY been loaded - follow the instructions directly instead of calling this tool again
`,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 30000,
    maxOutputBytes: MAX_SKILL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: skillHandler,
  inputSchema: SkillInputJsonSchema,
  outputSchema: SkillOutputJsonSchema,
  runtimeInputSchema: SkillInputSchema,
  runtimeOutputSchema: SkillOutputSchema,
  permission: {
    permission: "skill",
    reason: "Skill loads local instructions into session context",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_SKILL_BYTES,
    maxModelBytes: MAX_SKILL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: MAX_SKILL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 30000,
    maxMs: 30000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "Skill loading was cancelled before content was returned",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
