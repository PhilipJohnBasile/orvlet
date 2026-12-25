// Internal references in the Read tool (specs/internal-references.md): `file://` inside the
// workspace becomes a plain path before hooks and permissions run (so the secret-file check applies
// unchanged); `task://<session id>` reads another task of this workspace from the session store, and
// `knowledge://<collection>/<path>` asks the owning Host for an indexed document.
import { loadRuntimeSkill } from "../../skills/mcp-skill-runtime.js";
import { isAbsolute, resolve } from "node:path";
import {
  CoreErrorType,
  KnowledgeSearchUnavailableError,
  createCoreError,
  type GitHubReferencePort,
  type ReadTextOutput,
  type SessionId,
} from "@orvlet/contracts";
import {
  isPathInsideRoot,
  parseInternalReference,
  type InternalReference,
} from "@orvlet/shared/internal-references";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { modelVisibleMessages } from "../../session-context/private-messages.js";
import type { AgentProfile } from "../../subagent/profile.js";
import { MAX_SKILL_BYTES } from "./skill.js";
import { readAttachmentReference } from "./read-attachment-reference.js";
import { buildSessionContextMaterial } from "../../session-context/read-session-context.js";
import type {
  ToolExecutionContext,
  ToolHandlerFailure,
  ToolInputResolutionResult,
} from "../types.js";

export const READ_INTERNAL_REFERENCE_ERROR_CODE = 12;
/** Leave time for the Host's 45-second GitHub lookup plus local response validation and formatting. */
export const GITHUB_REFERENCE_TOOL_TIMEOUT_MS = 60_000;
/** Characters of another task's transcript a `task://` read returns. */
const TASK_REFERENCE_MAX_CHARS = 60_000;
/** Bytes of a skill a `skill://` read returns: the Skill tool's own limit. */
const SKILL_REFERENCE_MAX_BYTES = MAX_SKILL_BYTES;

/** What the runtime knows beyond the tool context: the agent profiles offered to this task. */
export interface InternalReferenceSources {
  agentProfiles?: readonly AgentProfile[];
}

function getGitHubReferencePort(context: ToolExecutionContext): GitHubReferencePort | undefined {
  // Runtimes without an owning Host expose no GitHub-read capability.
  return (context as ToolExecutionContext & { githubReferencePort?: GitHubReferencePort })
    .githubReferencePort;
}

function formatAgentProfile(profile: AgentProfile): string {
  const lines = [
    `# Agent profile: ${profile.name}`,
    "",
    `Description: ${profile.description}`,
    `Source: ${profile.source}${profile.path ? ` (${profile.path})` : ""}`,
  ];
  if (profile.tools?.length) lines.push(`Tools: ${profile.tools.join(", ")}`);
  if (profile.disallowedTools?.length)
    lines.push(`Disallowed tools: ${profile.disallowedTools.join(", ")}`);
  if (profile.mcpServers?.length) lines.push(`MCP servers: ${profile.mcpServers.join(", ")}`);
  if (profile.skills?.length) lines.push(`Skills: ${profile.skills.join(", ")}`);
  if (profile.modelSelection)
    lines.push(`Model: ${profile.modelSelection.providerId}/${profile.modelSelection.modelId}`);
  if (profile.permissionMode) lines.push(`Permission mode: ${profile.permissionMode}`);
  if (profile.memory) lines.push(`Memory: ${profile.memory}`);
  lines.push("", "## System prompt", "", profile.systemPrompt);
  return lines.join("\n");
}

function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: READ_INTERNAL_REFERENCE_ERROR_CODE, message };
}

/**
 * `resolveInput` of Read: turns `file://` into its path when it is inside the workspace root and
 * refuses it otherwise. Other internal references pass through to the handler unchanged.
 */
export function resolveReadInternalReferenceInput(
  input: unknown,
  context: { workingDirectory?: string; workspaceRoot?: string },
): ToolInputResolutionResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { result: true, input };
  const filePath = (input as { file_path?: unknown }).file_path;
  if (typeof filePath !== "string") return { result: true, input };
  const parsed = parseInternalReference(filePath);
  if (!parsed.ok) {
    return "notReference" in parsed ? { result: true, input } : failure(parsed.error);
  }
  if (parsed.reference.kind !== "file") return { result: true, input };
  const root = context.workspaceRoot ?? context.workingDirectory;
  const path = resolve(parsed.reference.path);
  if (!root || !isAbsolute(root) || !isPathInsideRoot(path, resolve(root))) {
    return failure(
      `A file:// reference must point inside the workspace (${root ?? "unknown"}). Use a plain path for other files.`,
    );
  }
  return { result: true, input: { ...(input as Record<string, unknown>), file_path: path } };
}

/** The internal reference a Read input names, when it names one the handler reads itself. */
export type HandlerInternalReference = Exclude<InternalReference, { kind: "file" }>;

export function readInternalReferenceOf(filePath: string): HandlerInternalReference | null {
  const parsed = parseInternalReference(filePath);
  if (!parsed.ok) {
    if ("notReference" in parsed) return null;
    throw createCoreError(CoreErrorType.ToolExecutionFailed, parsed.error, {
      context: { code: "read_internal_reference_invalid" },
      recoverable: true,
    });
  }
  const reference = parsed.reference;
  return reference.kind === "file" ? null : reference;
}

/** A shared bounded deadline for GitHub references; other local references use each tool's policy. */
export function resolveGitHubInternalReferenceTimeoutBudget(
  referenceText: unknown,
): number | undefined {
  if (typeof referenceText !== "string") return undefined;
  const parsed = parseInternalReference(referenceText);
  return parsed.ok && parsed.reference.kind === "github"
    ? GITHUB_REFERENCE_TOOL_TIMEOUT_MS
    : undefined;
}

function textOutput(filePath: string, content: string, truncated: boolean): ReadTextOutput {
  const lines = content.length === 0 ? 0 : content.split("\n").length;
  return {
    type: "text",
    filePath,
    content,
    numLines: lines,
    startLine: 1,
    totalLines: lines,
    ...(truncated ? { truncated: true } : {}),
  };
}

function readFailed(message: string, code: string): never {
  throw createCoreError(CoreErrorType.ToolExecutionFailed, message, {
    context: { code },
    recoverable: true,
  });
}

export async function readInternalReference(
  reference: HandlerInternalReference,
  reference_text: string,
  context: ToolExecutionContext,
  sources: InternalReferenceSources = {},
): Promise<ReadTextOutput> {
  if (reference.kind === "skill") {
    // The same skills the Skill tool loads for this workspace; nothing else is reachable.
    const skillPort = context.skillPort;
    if (!skillPort)
      readFailed("Skills are not available in this runtime.", "read_skill_reference_unavailable");
    let loaded;
    try {
      loaded = await loadRuntimeSkill(skillPort,
        {
          name: reference.name,
          workingDirectory: context.workingDirectory,
          maxBytes: SKILL_REFERENCE_MAX_BYTES,
        },
        { signal: context.abortSignal },
      );
    } catch (error) {
      if (context.abortSignal.aborted) throw error;
      readFailed(
        `No skill ${reference.name} is available in this workspace.`,
        "read_skill_reference_not_found",
      );
    }
    const heading = `Skill ${loaded.metadata.name} (${loaded.metadata.source}); base directory ${loaded.baseDirectory}`;
    return textOutput(reference_text, `${heading}\n\n${loaded.content}`, loaded.truncated);
  }
  if (reference.kind === "agent") {
    const profile = sources.agentProfiles?.find((candidate) => candidate.name === reference.name);
    if (!profile)
      readFailed(
        `No agent profile ${reference.name} is available to this task.`,
        "read_agent_reference_not_found",
      );
    return textOutput(reference_text, formatAgentProfile(profile), false);
  }
  if (reference.kind === "attachment") return readAttachmentReference(reference, reference_text, context);
  if (reference.kind === "task") {
    const store = context.sessionStore;
    if (!store)
      readFailed(
        "Task references are not available in this runtime.",
        "read_task_reference_unavailable",
      );
    const session = await store.getSession(reference.sessionId as SessionId);
    const root = resolve(context.workspaceRoot);
    // Only tasks of this workspace: a task of another project is reported as not found.
    if (!session || !isPathInsideRoot(resolve(session.directory), root)) {
      readFailed(
        `No task ${reference.sessionId} was found in this workspace.`,
        "read_task_reference_not_found",
      );
    }
    // Private `!!` rows never reach the reading model (buildSessionContextMaterial filters too).
    const messages = modelVisibleMessages(
      await store.messages({ sessionID: reference.sessionId as SessionId }),
    );
    const material = buildSessionContextMaterial({
      messages,
      query: "",
      session,
      strategy: "handoff",
      outputCharBudget: TASK_REFERENCE_MAX_CHARS,
    });
    return textOutput(reference_text, material.localContent, material.truncated);
  }
  if (reference.kind === "github") {
    const port = getGitHubReferencePort(context);
    if (!port)
      readFailed(
        "GitHub references are not available on this Orvlet host.",
        "read_github_reference_unavailable",
      );
    try {
      const document = await port.readReference({
        sessionId: String(context.sessionId),
        reference,
        abortSignal: context.abortSignal,
      });
      const [owner, repo, ...extraSegments] = document.repository.path.split("/");
      if (
        document.scheme !== reference.scheme ||
        document.number !== reference.number ||
        Buffer.byteLength(document.body, "utf8") > 128 * 1024 ||
        (reference.owner &&
          (extraSegments.length !== 0 ||
            owner?.toLowerCase() !== reference.owner.toLowerCase() ||
            repo?.replace(/\.git$/iu, "").toLowerCase() !== reference.repo?.toLowerCase()))
      ) {
        readFailed(
          "The GitHub host returned a reference outside the requested repository or read limit.",
          "read_github_reference_invalid_response",
        );
      }
      const label = reference.scheme === "issue" ? "issue" : "pull request";
      const lines = [
        `# GitHub ${label} ${document.number}: ${document.title}`,
        "",
        `Repository: ${document.repository.path}`,
        `State: ${document.state}`,
        ...(document.author ? [`Author: ${document.author}`] : []),
        ...(document.updatedAt ? [`Updated: ${document.updatedAt}`] : []),
        `URL: ${document.url}`,
        "",
        document.body,
      ];
      return textOutput(reference_text, lines.join("\n"), false);
    } catch (error) {
      if (context.abortSignal.aborted) throw error;
      readFailed(
        error instanceof Error ? error.message : String(error),
        "read_github_reference_failed",
      );
    }
  }
  if (isSecretFilePath(reference.documentPath)) {
    readFailed(
      "This document may contain secrets and is not read through knowledge://.",
      "read_knowledge_reference_secret",
    );
  }
  const port = context.knowledgeSearchPort;
  if (!port?.readDocument) {
    readFailed(
      "Knowledge documents are not available on this Orvlet host.",
      "read_knowledge_reference_unavailable",
    );
  }
  try {
    const document = await port.readDocument({
      sessionId: String(context.sessionId),
      collection: reference.collection,
      path: reference.documentPath,
      abortSignal: context.abortSignal,
    });
    const heading = `Knowledge collection ${document.collectionName}: ${document.path}${document.truncated ? " (truncated)" : ""}`;
    return textOutput(reference_text, `${heading}\n\n${document.text}`, document.truncated);
  } catch (error) {
    if (context.abortSignal.aborted) throw error;
    if (error instanceof KnowledgeSearchUnavailableError)
      readFailed(error.message, "read_knowledge_reference_unavailable");
    readFailed(
      error instanceof Error ? error.message : String(error),
      "read_knowledge_reference_failed",
    );
  }
}
