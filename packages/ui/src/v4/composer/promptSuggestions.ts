// Prompt suggestions (specs/prompt-suggestions.md): chips from project files for a new task, and the
// next-prompt request after an answer. Pure.
import { isLocalOnlyUrl } from "@orvlet/shared";

export const MAX_PROJECT_SUGGESTIONS = 4;
export const NEXT_PROMPT_QUERY_SOURCE = "prompt_suggestion";
export const NEXT_PROMPT_MAX_OUTPUT_TOKENS = 64;
export const NEXT_PROMPT_TIMEOUT_MS = 30_000;
const NEXT_PROMPT_ROWS = 8;
const NEXT_PROMPT_MAX_CHARS = 6_000;
const SUGGESTION_MAX_CHARS = 200;
export const VISIBLE_EDITOR_PROMPT_MAX_LINES = 80;
export const VISIBLE_EDITOR_PROMPT_MAX_CHARS = 8_000;

export interface PromptSuggestionSettings {
  projectFiles: boolean;
  connectedApps: boolean;
  webPages: boolean;
  nextPrompt: boolean;
  nextPromptCloud: boolean;
}

export function resolvePromptSuggestionSettings(
  value: { projectFiles?: boolean; connectedApps?: boolean; webPages?: boolean; nextPrompt?: boolean; nextPromptCloud?: boolean } | undefined,
): PromptSuggestionSettings {
  return {
    projectFiles: value?.projectFiles ?? true,
    connectedApps: value?.connectedApps ?? true,
    webPages: value?.webPages ?? true,
    nextPrompt: value?.nextPrompt ?? false,
    nextPromptCloud: value?.nextPromptCloud ?? false,
  };
}

/** On-device providers that do not use an HTTP base URL. */
const ON_DEVICE_TEMPLATES = new Set(["apple-foundation-models"]);

/**
 * Row 1664: a provider is local when its effective API base URL stays on this Mac or it runs on
 * device. A provider the settings view does not describe counts as cloud. Pure.
 */
export function isLocalModelProvider(
  providers: readonly { providerId: string; templateId?: string | null; effectiveConfig?: { api?: { baseUrl?: string | null } | null } }[] | null,
  providerId: string | undefined,
): boolean {
  const provider = providerId ? providers?.find((candidate) => candidate.providerId === providerId) : undefined;
  if (!provider) return false;
  if (provider.templateId && ON_DEVICE_TEMPLATES.has(provider.templateId)) return true;
  const baseUrl = provider.effectiveConfig?.api?.baseUrl;
  return typeof baseUrl === "string" && baseUrl.length > 0 && isLocalOnlyUrl(baseUrl) && /^https?:/u.test(baseUrl);
}

export interface ProjectFileFacts {
  packageJson: { scripts?: Record<string, unknown> } | null;
  lockFiles: readonly string[];
  hasReadme: boolean;
  hasPyproject: boolean;
  hasCargo: boolean;
  hasGoMod: boolean;
  uncommittedChanges: number;
}

export const PROJECT_FACT_FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "README.md",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
] as const;

/** Parses package.json text; invalid text counts as absent. */
export function parsePackageJson(text: string | null): ProjectFileFacts["packageJson"] {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as { scripts?: Record<string, unknown> }) : null;
  } catch {
    return null;
  }
}

function packageManager(lockFiles: readonly string[]): "pnpm" | "yarn" | "bun" | "npm" {
  if (lockFiles.includes("pnpm-lock.yaml")) return "pnpm";
  if (lockFiles.includes("yarn.lock")) return "yarn";
  if (lockFiles.includes("bun.lockb") || lockFiles.includes("bun.lock")) return "bun";
  return "npm";
}

function hasScript(facts: ProjectFileFacts, name: string): boolean {
  return typeof facts.packageJson?.scripts?.[name] === "string";
}

/** At most four suggestions, in the spec's order. */
export function projectPromptSuggestions(facts: ProjectFileFacts): string[] {
  const suggestions: string[] = [];
  const pm = packageManager(facts.lockFiles);
  if (facts.uncommittedChanges > 0) {
    suggestions.push(
      `Review my ${facts.uncommittedChanges} uncommitted ${facts.uncommittedChanges === 1 ? "change" : "changes"} and point out problems`,
    );
  }
  if (hasScript(facts, "test")) suggestions.push(`Run \`${pm === "npm" ? "npm" : pm} test\` and fix any failing tests`);
  else if (facts.hasPyproject) suggestions.push("Run the Python tests with pytest and fix any failures");
  else if (facts.hasCargo) suggestions.push("Run `cargo test` and fix any failures");
  else if (facts.hasGoMod) suggestions.push("Run `go test ./...` and fix any failures");
  if (hasScript(facts, "lint")) suggestions.push(`Run \`${pm} run lint\` and fix the problems it reports`);
  else if (hasScript(facts, "typecheck")) suggestions.push(`Run \`${pm} run typecheck\` and fix the type errors`);
  suggestions.push(
    facts.hasReadme
      ? "Explain how this project is organized, starting from README.md"
      : "Write a README.md that explains what this project does and how to run it",
  );
  return suggestions.slice(0, MAX_PROJECT_SUGGESTIONS);
}

/** Reads only the supplied CodeMirror visible ranges, with strict line and character bounds. */
export function visibleEditorText(
  doc: { sliceString(from: number, to: number): string },
  ranges: readonly { from: number; to: number }[],
): string {
  const lines: string[] = [];
  let usedChars = 0;
  for (const range of ranges) {
    if (range.to <= range.from) continue;
    if (lines.length >= VISIBLE_EDITOR_PROMPT_MAX_LINES) return lines.join("\n");
    const rangeSeparatorChars = lines.length > 0 ? 1 : 0;
    const rangeCharBudget = VISIBLE_EDITOR_PROMPT_MAX_CHARS - usedChars - rangeSeparatorChars;
    if (rangeCharBudget <= 0) return lines.join("\n");
    const fragment = doc.sliceString(range.from, Math.min(range.to, range.from + rangeCharBudget));
    for (const line of fragment.split("\n")) {
      if (lines.length >= VISIBLE_EDITOR_PROMPT_MAX_LINES) return lines.join("\n");
      const separatorChars = lines.length > 0 ? 1 : 0;
      const available = VISIBLE_EDITOR_PROMPT_MAX_CHARS - usedChars - separatorChars;
      if (available <= 0) return lines.join("\n");
      const visibleLine = line.slice(0, available);
      lines.push(visibleLine);
      usedChars += visibleLine.length + separatorChars;
      if (visibleLine.length < line.length) return lines.join("\n");
    }
  }
  return lines.join("\n");
}

/** A deterministic, local suggestion based only on text already visible in the editor. */
export function classifyVisibleEditorPrompt(visibleText: string): string | null {
  if (!visibleText.trim()) return null;
  if (/\b(?:TODO|FIXME|XXX)\b/iu.test(visibleText)) {
    return "Resolve the TODO, FIXME, or XXX marker shown in the visible code and add a focused test.";
  }
  if (/\b(?:test|it|describe)(?:\.[A-Za-z_$][\w$]*)?\s*\(|\b(?:expect|assert)(?:\.[A-Za-z_$][\w$]*)?\s*\(/u.test(visibleText)) {
    return "Check the tests shown in the visible code for an important missing case.";
  }
  if (/\btry\s*[{:]|\bcatch(?:\s*\([^)]*\))?\s*[{:]|\bthrow\s+(?:new\s+)?[\w$]|\braise\s+[\w$]|\bResult\s*</u.test(visibleText)) {
    return "Review the failure path shown in the visible code and add a test.";
  }
  return null;
}

/** Classifies only the current editor viewport; source text stays in renderer memory. */
export function visibleEditorPromptSuggestion(
  doc: { sliceString(from: number, to: number): string },
  ranges: readonly { from: number; to: number }[],
): string | null {
  return classifyVisibleEditorPrompt(visibleEditorText(doc, ranges));
}

/** Adds a prompt to its workspace composer, falling back to the same workspace's new-task draft. */
export function routeVisibleEditorPrompt(
  input: { text: string; workspacePath: string; workspaceIdentity?: string },
  ports: {
    addToChat(request: { text: string; workspaceKey: string }): boolean;
    addToDraft(workspacePath: string, text: string, workspaceIdentity?: string): void;
  },
): "composer" | "draft" {
  const workspaceKey = input.workspaceIdentity?.trim() || input.workspacePath;
  if (ports.addToChat({ text: input.text, workspaceKey })) return "composer";
  ports.addToDraft(input.workspacePath, input.text, input.workspaceIdentity);
  return "draft";
}

// ── Next prompt ─────────────────────────────────────────────────────────────

export interface TranscriptRowLike {
  kind: string;
  text?: unknown;
  /** A private `!!command` (specs/composer-context-references.md): never sent to a model. */
  privateShell?: boolean;
}

/** The last user and assistant text rows, oldest first, within the character budget. */
export function nextPromptConversation(rows: readonly TranscriptRowLike[]): Array<{ role: "user" | "assistant"; text: string }> {
  const picked: Array<{ role: "user" | "assistant"; text: string }> = [];
  let budget = NEXT_PROMPT_MAX_CHARS;
  for (let index = rows.length - 1; index >= 0 && picked.length < NEXT_PROMPT_ROWS && budget > 0; index -= 1) {
    const row = rows[index]!;
    if ((row.kind !== "userInput" && row.kind !== "assistantText") || typeof row.text !== "string" || !row.text.trim()) continue;
    if (row.privateShell === true) continue;
    const text = row.text.trim().slice(-budget);
    budget -= text.length;
    picked.push({ role: row.kind === "userInput" ? "user" : "assistant", text });
  }
  return picked.reverse();
}

export function buildNextPromptMessages(rows: readonly TranscriptRowLike[]): Array<{ role: "system" | "user"; content: string }> | null {
  const conversation = nextPromptConversation(rows);
  if (!conversation.some((entry) => entry.role === "assistant")) return null;
  const transcript = conversation.map((entry) => `${entry.role === "user" ? "User" : "Assistant"}: ${entry.text}`).join("\n\n");
  return [
    {
      role: "system",
      content:
        "You predict what the user will ask next in a coding-assistant conversation. Answer with only the user's likely next prompt: one short line in the user's voice, no quotes, no explanation. If there is no natural next step, answer with nothing.",
    },
    { role: "user", content: `Conversation so far:\n\n${transcript}\n\nThe user's next prompt:` },
  ];
}

/** The suggestion from the model's answer, or null. */
export function parseNextPromptSuggestion(text: string): string | null {
  const line = text
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  if (!line) return null;
  let value = line.replace(/^(?:next prompt|suggested prompt|user)\s*:\s*/iu, "").trim();
  value = value.replace(/^["'“”‘’`]+|["'“”‘’`]+$/gu, "").trim();
  if (!value || /^(?:I |I'm|Sure|Here|As an AI)/u.test(value)) return null;
  return value.length > SUGGESTION_MAX_CHARS ? `${value.slice(0, SUGGESTION_MAX_CHARS - 1)}…` : value;
}

/** The request's model: the task's provider and model at its lowest reasoning level. */
export function nextPromptSelection(
  selection: { providerId: string; modelId: string; options?: { reasoningLevel?: string } } | undefined,
  thoughtLevels: readonly string[],
): { providerId: string; modelId: string; options?: { reasoningLevel: string } } | null {
  if (!selection) return null;
  const level = thoughtLevels[0] ?? selection.options?.reasoningLevel;
  return { providerId: selection.providerId, modelId: selection.modelId, ...(level ? { options: { reasoningLevel: level } } : {}) };
}
