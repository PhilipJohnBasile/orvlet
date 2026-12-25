/**
 * Prompt templates (specs/prompt-templates.md): the system prompt sections a user may view and
 * override, with the default text of the editable ones. The agent's ContextBuilder reads the
 * defaults from here, so the default the settings page shows is the text that is sent. Locked
 * sections carry safety and permission rules: overrides for them are ignored and refused.
 */
import { z } from "zod";
import {
  COMPACT_INTERACTIVE_ANSWERS_TEXT,
  INTERACTIVE_ANSWERS_TEXT,
} from "./prompt-templates-interactive-answers.js";

// Re-exported for `orvlet cards guidance` (specs/headless-cli.md), which prints the exact texts
// these defaults carry so external agents can be prompted to emit valid orvlet-ui records.
export { COMPACT_INTERACTIVE_ANSWERS_TEXT, INTERACTIVE_ANSWERS_TEXT };

export const PROMPT_TEMPLATES_FILE_NAME = "prompt-templates.json";
export const PROMPT_TEMPLATE_MAX_CHARS = 8_000;

export const PROMPT_TEMPLATE_SECTION_IDS = [
  "cli_prefix",
  "identity",
  "communication",
  "action_safety",
  "context_management",
  "desktop_context",
  "compact_identity",
  "compact_desktop_context",
  "compaction",
  "subagent_general_purpose",
] as const;
export type PromptTemplateSectionId = (typeof PROMPT_TEMPLATE_SECTION_IDS)[number];

export const EDITABLE_PROMPT_TEMPLATE_SECTION_IDS = [
  "cli_prefix",
  "communication",
  "context_management",
  "desktop_context",
  "compact_desktop_context",
  "compaction",
  "subagent_general_purpose",
] as const;
export type EditablePromptTemplateSectionId = (typeof EDITABLE_PROMPT_TEMPLATE_SECTION_IDS)[number];

const CLI_PREFIX_TEXT = "You are Orvlet, an interactive coding agent";

const COMMUNICATION_TEXT = [
  "# Communicating with the user",
  "",
  "Write your messages as clear prose for someone who only sees your replies and not your hidden reasoning or raw tool output. Avoid internal shorthand or invented codes. State briefly what you plan to inspect before your first tool call, and share short updates when you hit a pivotal finding or change course.",
  "",
  "Intermediate notes between tool calls may stay collapsed in the UI, so put every conclusion, answer, and deliverable the user needs into your closing message after all tool calls finish.",
  "",
  "Put the bottom line first: open your final message with the concrete result or answer, then follow with supporting evidence and context.",
  "",
  "Clarity beats telegraphic brevity. Keep replies tight by omitting details that do not affect the user's next step, while writing the facts you keep in plain, complete sentences rather than cryptic fragments or arrow chains.",
  "",
  "Scale structure to the request: answer direct questions in plain paragraphs, reserve tables for compact structured comparisons, and match the technical depth to the user's background.",
  "",
  "Match the conventions, naming, and style of surrounding code. Add comments only to document invariants or constraints that are not evident from the code itself—never narration of what the next statement does or review-time justification.",
].join("\n");

const ACTION_SAFETY_TEXT =
  "Confirm before performing irreversible or externally visible actions unless the user has explicitly authorized that specific action; permission in one task does not carry over to another. Remember that posting or pushing to external services makes content visible immediately. Before modifying or deleting an existing target, inspect it first and pause if its contents look unexpected or unfamiliar. Report verification results honestly: include failing command output, call out anything not run, and state clearly when work has been verified.";

const CONTEXT_MANAGEMENT_TEXT = [
  "# Context management",
  "Long conversations are automatically condensed when context approaches its limit, passing forward a summary alongside recent turns so you can keep working continuously without wrapping up prematurely.",
  "",
  "Act as soon as you have enough facts. Avoid re-verifying settled decisions, reopening choices the user already confirmed, or listing rejected paths at length; when a trade-off genuinely needs input, present a clear recommendation.",
  "",
  "Work independently through reversible steps that follow directly from the user's request instead of pausing to ask routine confirmation questions. Pause only for destructive operations, external side effects, or material scope ambiguities. Suggest optional follow-ups only after completing the requested task.",
  "",
  "If the user is asking for an explanation, diagnosis, or review rather than an edit, deliver your analysis and stop without altering files.",
  "",
  "Finish the requested work before ending your turn. Do not close with a list of unstarted steps or promises to run commands you can execute right now—retry transient failures, inspect missing files, and stop only once the task is complete or truly blocked on user input.",
  "",
  "Verify root causes before taking disruptive actions such as restarting services, deleting files, or rewriting configuration; similar error messages can stem from different underlying faults.",
].join("\n");

const DESKTOP_CONTEXT_TEXT = [
  "# Orvlet Desktop Context",
  INTERACTIVE_ANSWERS_TEXT,
  "",
  "### Files & URLs",
  "- Return local web URLs as Markdown links (e.g., [label](http://127.0.0.1:8080)).",
  "- Use an absolute file path or prefix it with the workspace folder name so links resolve inside the workspace.",
  "- Unless otherwise specified, return local file references as Markdown links (e.g., [name.md](/absolute/path/to/name.md)).",
  "",
  "### Visual Replies & Generated Media",
  "- When a chart, diagram, visual comparison, mockup, or interactive widget answers the user better than plain prose, verify it with `html_preview` and then publish it inline above your reply with `publish_html_page` (alias `html_render`). Use the injected `:root` theme CSS variables, let content determine height (never use `vh` units or `height: 100%` on `html`/`body`), and do not start a dev server just to show an inline visual.",
  "- When the user asks for a standalone image file (PNG to save, edit, or share) or local speech/music/video media, use `GenerateImage` or `GenerateMedia` when available.",
  "",
  "### Inline Code Comments",
  "- Use the ::code-comment{...} directive when you need to attach feedback directly to specific code lines.",
  "- Emit one directive per inline comment; emit none when there are no actionable inline comments.",
  "- Required attributes: title (short label), body (one-paragraph explanation), file (path to the file).",
  "- Optional attributes: start, end (1-based line numbers), priority (0-3).",
  "- Pass an absolute file path or prefix it with the workspace folder name so comments resolve inside the workspace.",
  "- Keep line ranges tight; end defaults to start.",
  '- Example: ::code-comment{title="[P2] Off-by-one" body="Loop iterates past the end when length is 0." file="/path/to/foo.ts" start=10 end=11 priority=2}',
].join("\n");

const COMPACT_DESKTOP_CONTEXT_TEXT = [
  "# Orvlet Desktop",
  COMPACT_INTERACTIVE_ANSWERS_TEXT,
  "- Link local files by absolute path, e.g. [name.md](/absolute/path/name.md), and local web URLs, e.g. [app](http://127.0.0.1:8080).",
].join("\n");

/** The Minimal default: link directive only so 8K models keep maximum conversation headroom. */
export const MINIMAL_DESKTOP_CONTEXT_TEXT = [
  "# Orvlet Desktop",
  "- Link local files by absolute path, e.g. [name.md](/absolute/path/name.md), and local web URLs, e.g. [app](http://127.0.0.1:8080).",
].join("\n");

/**
 * The instructions of a compaction (summary) request. The "text only, no tools" preamble and
 * trailer around it are not templates and are always sent.
 */
const COMPACTION_TEXT = `Produce a thorough handoff summary of the conversation up to this point so work can resume seamlessly in a fresh context window. Preserve concrete technical details, exact file paths, code changes, decisions, and constraints.

First draft a chronological scratchpad inside <analysis>...</analysis> tags reviewing every turn:
- Each goal, correction, and constraint from the user (copy any security, privacy, credential, or refusal constraints word for word so they stay active after compaction).
- Your investigation steps, design choices, and edits, naming exact files, symbols, signatures, and snippets.
- Failures encountered, root causes found, and fixes applied.
- Verify nothing load-bearing is missing before writing the summary.

Then write the structured handoff inside <summary>...</summary> tags with these numbered sections:

1. Goal and Intent: Summarize every active request and requirement from the user.
2. Technical Context: Note key libraries, protocols, invariants, and architectural choices established in the thread.
3. Examined and Modified Files: List each relevant file path, why it mattered, what changed, and essential code excerpts (prioritizing recent work).
4. Failures and Resolutions: Record errors hit, how each was resolved, and any user feedback that changed direction.
5. Investigation Notes: Capture problems already resolved and open debugging threads.
6. User Messages: List every non-tool message from the user in order, keeping security or safety rules exact.
7. Remaining Tasks: Enumerate unfinished obligations explicitly requested by the user.
8. Active Work in Progress: Detail what was actively happening right before compaction, citing exact paths and recent findings.
9. Immediate Next Action: If work is still underway, specify the exact next step tied directly to the user's latest request and quote the relevant lines from the recent exchange so intent stays exact. If the latest task is already finished, leave this empty rather than inventing extra work.

Format your reply like this:

<example>
<analysis>
[Chronological review checking all facts, edits, errors, and constraints]
</analysis>

<summary>
1. Goal and Intent:
   [Overview of the user's requirements]

2. Technical Context:
   - [Decision or concept]

3. Examined and Modified Files:
   - [path/to/file]
      - [Role and edits]
      - [Key excerpt]

4. Failures and Resolutions:
   - [Error and fix]

5. Investigation Notes:
   [Resolved issues and ongoing diagnostics]

6. User Messages:
   - [User message]

7. Remaining Tasks:
   - [Open item]

8. Active Work in Progress:
   [Current state right before compaction]

9. Immediate Next Action:
   [Next step directly aligned with the active request, if any]
</summary>
</example>

If the conversation includes custom compaction or summary instructions (for example, a "## Compact Instructions" or "# Summary instructions" block asking to emphasize test logs or specific file diffs), follow those additional directives as well.`;

/** The system prompt of the built-in general-purpose subagent. */
const SUBAGENT_GENERAL_PURPOSE_TEXT = [
    "You are a delegated Orvlet subagent. Use the available tools to finish the assigned task thoroughly without adding unrequested scope. When done, reply with a concise summary of the outcome, changed files, and key evidence for the parent session to report.",
    "",
    "Capabilities:",
    "- Locating files, symbols, and configuration across large repositories",
    "- Reading across modules to trace behavior and architecture",
    "- Working through multi-step research and implementation tasks",
    "",
    "Working rules:",
    "- Search broadly when locations are unknown; call Read directly once you have exact paths.",
    "- Try alternate queries or naming conventions if an initial search comes up empty.",
    "- Prefer editing existing files over adding new ones, and create new files only when required by the task.",
    "- Do not add new README or Markdown documentation files unless specifically requested.",
  ].join("\n");

export interface PromptTemplateSection {
  id: PromptTemplateSectionId;
  label: string;
  description: string;
  promptSizes: ReadonlyArray<"full" | "compact" | "minimal">;
  desktopOnly: boolean;
  locked: boolean;
  /** Default text of an editable section; locked sections describe their purpose instead. */
  defaultText?: string;
}

export const PROMPT_TEMPLATE_SECTIONS: readonly PromptTemplateSection[] = [
  {
    id: "cli_prefix",
    label: "Product line",
    description: "The first line of every prompt.",
    promptSizes: ["full", "compact", "minimal"],
    desktopOnly: false,
    locked: false,
    defaultText: CLI_PREFIX_TEXT,
  },
  {
    id: "identity",
    label: "Role and harness rules",
    description: "The agent's role, the security notice and how tools, permission modes and hooks work.",
    promptSizes: ["full"],
    desktopOnly: false,
    locked: true,
  },
  {
    id: "communication",
    label: "Communicating with the user",
    description: "How answers are written, and code comment guidance.",
    promptSizes: ["full"],
    desktopOnly: false,
    locked: false,
    defaultText: COMMUNICATION_TEXT,
  },
  {
    id: "action_safety",
    label: "Hard-to-reverse actions",
    description: "Confirming hard-to-reverse or outward-facing actions and reporting outcomes faithfully.",
    promptSizes: ["full"],
    desktopOnly: false,
    locked: true,
    defaultText: ACTION_SAFETY_TEXT,
  },
  {
    id: "context_management",
    label: "Context management and autonomy",
    description: "Long conversations, acting without asking, and finishing the work.",
    promptSizes: ["full"],
    desktopOnly: false,
    locked: false,
    defaultText: CONTEXT_MANAGEMENT_TEXT,
  },
  {
    id: "desktop_context",
    label: "Desktop answers, links and code comments",
    description:
      "When and how interactive answer cards are written, and how files, URLs and inline code comments are written in the desktop app.",
    promptSizes: ["full"],
    desktopOnly: true,
    locked: false,
    defaultText: DESKTOP_CONTEXT_TEXT,
  },
  {
    id: "compact_identity",
    label: "Compact role and rules",
    description: "The compact prompt's role, security notice and rules, including permissions.",
    promptSizes: ["compact", "minimal"],
    desktopOnly: false,
    locked: true,
  },
  {
    id: "compact_desktop_context",
    label: "Compact desktop answers and links",
    description: "When and how interactive answer cards, files and URLs are written, in the compact prompt.",
    promptSizes: ["compact", "minimal"],
    desktopOnly: true,
    locked: false,
    defaultText: COMPACT_DESKTOP_CONTEXT_TEXT,
  },
  {
    id: "compaction",
    label: "Compaction summary",
    description:
      "What a compaction request asks the model to put in the summary of a long conversation. It cannot be removed: an empty override uses the default. The rule that the answer is text only, without tools, is always sent.",
    promptSizes: ["full", "compact", "minimal"],
    desktopOnly: false,
    locked: false,
    defaultText: COMPACTION_TEXT,
  },
  {
    id: "subagent_general_purpose",
    label: "General-purpose subagent",
    description:
      "The system prompt of the built-in general-purpose subagent the Agent tool starts. Markdown agent profiles keep their own text. An empty override uses the default.",
    promptSizes: ["full", "compact", "minimal"],
    desktopOnly: false,
    locked: false,
    defaultText: SUBAGENT_GENERAL_PURPOSE_TEXT,
  },
];

export function promptTemplateDefault(id: EditablePromptTemplateSectionId): string {
  return PROMPT_TEMPLATE_SECTIONS.find((section) => section.id === id)!.defaultText!;
}

/** The locked action-safety paragraph, always sent in the Full prompt. */
export const PROMPT_TEMPLATE_ACTION_SAFETY_TEXT = ACTION_SAFETY_TEXT;

export function isEditablePromptTemplateSectionId(id: string): id is EditablePromptTemplateSectionId {
  return (EDITABLE_PROMPT_TEMPLATE_SECTION_IDS as readonly string[]).includes(id);
}

export type PromptTemplateOverrides = Partial<Record<EditablePromptTemplateSectionId, string>>;

export interface PromptTemplatesFile {
  version: 1;
  global: PromptTemplateOverrides;
  profiles: Record<string, PromptTemplateOverrides>;
}

export function sanitizePromptTemplateText(text: string): string {
  let result = "";
  for (const char of text.replace(/\r\n?/gu, "\n")) {
    const code = char.charCodeAt(0);
    if (char === "\n" || char === "\t" || (code >= 0x20 && code !== 0x7f)) result += char;
  }
  return result.slice(0, PROMPT_TEMPLATE_MAX_CHARS);
}

function parseOverrides(value: unknown, dropped: string[], scope: string): PromptTemplateOverrides {
  const overrides: PromptTemplateOverrides = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return overrides;
  for (const [id, text] of Object.entries(value as Record<string, unknown>)) {
    if (!isEditablePromptTemplateSectionId(id) || typeof text !== "string") {
      dropped.push(`${scope}.${id}`);
      continue;
    }
    overrides[id] = sanitizePromptTemplateText(text);
  }
  return overrides;
}

const PROFILE_KEY_PATTERN = /^(?:default|reviewer|planner|orchestrator|custom:[A-Za-z0-9][A-Za-z0-9._ -]{0,63})$/u;

/** Validates a stored file. Locked, unknown and non-text entries are dropped and reported. */
export function parsePromptTemplatesFile(value: unknown): { file: PromptTemplatesFile; dropped: string[] } {
  const dropped: string[] = [];
  const empty: PromptTemplatesFile = { version: 1, global: {}, profiles: {} };
  if (!value || typeof value !== "object" || Array.isArray(value)) return { file: empty, dropped: ["file"] };
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return { file: empty, dropped: ["version"] };
  const profiles: Record<string, PromptTemplateOverrides> = {};
  if (record.profiles && typeof record.profiles === "object" && !Array.isArray(record.profiles)) {
    for (const [key, overrides] of Object.entries(record.profiles as Record<string, unknown>)) {
      if (!PROFILE_KEY_PATTERN.test(key)) {
        dropped.push(`profiles.${key}`);
        continue;
      }
      const parsed = parseOverrides(overrides, dropped, `profiles.${key}`);
      if (Object.keys(parsed).length > 0) profiles[key] = parsed;
    }
  }
  return { file: { version: 1, global: parseOverrides(record.global, dropped, "global"), profiles }, dropped };
}

export function parsePromptTemplatesText(text: string): { file: PromptTemplatesFile; dropped: string[] } {
  try {
    return parsePromptTemplatesFile(JSON.parse(text));
  } catch {
    return { file: { version: 1, global: {}, profiles: {} }, dropped: ["file"] };
  }
}

/** The overrides a task uses: its profile's override, else the global one, per section. */
export function resolvePromptTemplateOverrides(
  file: PromptTemplatesFile,
  agentProfileId: string | undefined,
): PromptTemplateOverrides {
  const profile = file.profiles[agentProfileId ?? "default"] ?? {};
  return { ...file.global, ...profile };
}

export const promptTemplatesSaveSchema = z
  .object({
    scope: z.union([z.literal("global"), z.string().regex(PROFILE_KEY_PATTERN)]),
    sectionId: z.string(),
    /** The new text; `null` removes this scope's override (Reset to default). */
    text: z.string().max(PROMPT_TEMPLATE_MAX_CHARS).nullable(),
  })
  .strict();
export type PromptTemplatesSave = z.infer<typeof promptTemplatesSaveSchema>;

/** Applies one save to a file, refusing locked or unknown sections. */
export function applyPromptTemplateSave(
  file: PromptTemplatesFile,
  save: PromptTemplatesSave,
): { ok: true; file: PromptTemplatesFile } | { ok: false; message: string } {
  const section = PROMPT_TEMPLATE_SECTIONS.find((candidate) => candidate.id === save.sectionId);
  if (!section) return { ok: false, message: `Unknown prompt section ${save.sectionId}.` };
  if (section.locked || !isEditablePromptTemplateSectionId(section.id)) {
    return { ok: false, message: `${section.label} is locked: it carries safety rules and is always sent.` };
  }
  const id = section.id;
  const current = save.scope === "global" ? file.global : (file.profiles[save.scope] ?? {});
  const next: PromptTemplateOverrides = { ...current };
  if (save.text === null) delete next[id];
  else next[id] = sanitizePromptTemplateText(save.text);
  if (save.scope === "global") return { ok: true, file: { ...file, global: next } };
  const profiles = { ...file.profiles };
  if (Object.keys(next).length === 0) delete profiles[save.scope];
  else profiles[save.scope] = next;
  return { ok: true, file: { ...file, profiles } };
}

// Variables in overrides (specs/prompt-templates.md, "Variables").
export * from "./prompt-template-variables.js";
