/**
 * Output styles (specs/personalization.md, "Output styles"). Pure: the Local Host reads custom style
 * files and passes their text here. A style becomes the runtime's `outputStyle` ({ name, prompt }),
 * which adds an "Output Style" system prompt section and a one-line reminder each turn.
 */
import { z } from "zod";
import { STUDY_OUTPUT_STYLE_ID, STUDY_STYLE_PROMPT } from "./learning.js";

export const OUTPUT_STYLE_PROMPT_MAX_CHARS = 8_000;
export const OUTPUT_STYLE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
export const DEFAULT_OUTPUT_STYLE_ID = "default";
export const OUTPUT_STYLE_SELECTIONS_MAX_TASKS = 2_000;

export interface OutputStyle {
  id: string;
  name: string;
  description: string;
  /** Empty for Default, which adds nothing. */
  prompt: string;
  source: "built-in" | "user";
}

export const BUILT_IN_OUTPUT_STYLES: readonly OutputStyle[] = [
  {
    id: "default",
    name: "Default",
    description: "No extra style instructions.",
    prompt: "",
    source: "built-in",
  },
  {
    id: "concise",
    name: "Concise",
    description: "Short answers, results first, no preamble.",
    prompt: [
      "Keep every answer as short as it can be while staying correct and complete.",
      "- Lead with the result or the answer. No preamble, no restating the question, no closing summary unless asked.",
      "- Prefer a few plain sentences or a short list over long explanations.",
      "- Show only the code or commands that matter; do not repeat unchanged code.",
      "- When you made changes, say what changed and how you verified it in one or two lines.",
    ].join("\n"),
    source: "built-in",
  },
  {
    id: "explanatory",
    name: "Explanatory",
    description: "Explains the reasons behind implementation choices while working.",
    prompt: [
      "While you complete the task, help the user understand the codebase and your choices.",
      "- Before or after writing code, add a short \"Insight\" note (two or three bullet points) about a design choice, a pattern in this codebase or a trade-off you made.",
      "- Explain why, not only what: name the alternative you did not choose and why.",
      "- Keep insights specific to this code; skip general programming advice.",
      "- The task still comes first: finish the work, and keep the notes brief.",
    ].join("\n"),
    source: "built-in",
  },
  {
    id: "learning",
    name: "Learning",
    description: "Teaches as it goes and leaves small parts for you to write.",
    prompt: [
      "Work as a patient pair-programming teacher so the user learns by doing.",
      "- Explain your reasoning and the relevant concepts briefly as you work.",
      "- When the user asks for code, write the surrounding structure yourself, but leave one or two small, meaningful pieces (a condition, a short function body, a test case) for the user.",
      "- Mark each piece with a `TODO(human)` comment that says exactly what to write, and ask the user to write it before you continue.",
      "- Do not leave pieces for the user when they ask you to just do it, when the change is urgent, or for configuration and boilerplate.",
      "- Review what the user wrote kindly and specifically.",
    ].join("\n"),
    source: "built-in",
  },
  {
    // Guided study (specs/guided-study.md): the Local Host appends the learner calibration.
    id: STUDY_OUTPUT_STYLE_ID,
    name: "Study",
    description: "Guided tutoring: calibrates to you, hints before answers, checks understanding.",
    prompt: STUDY_STYLE_PROMPT,
    source: "built-in",
  },
];

const frontMatterSchema = z
  .object({
    name: z.string().trim().min(1).max(60).optional(),
    description: z.string().trim().max(200).optional(),
  })
  .passthrough();

export type OutputStyleFileResult = { ok: true; style: OutputStyle } | { ok: false; id: string; error: string };

function parseFrontMatter(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(text);
  if (!match) return { fields: {}, body: text };
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/u)) {
    const pair = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/u.exec(line.trim());
    if (!pair) continue;
    fields[pair[1]!.toLowerCase()] = pair[2]!.trim().replace(/^(["'])(.*)\1$/u, "$2");
  }
  return { fields, body: text.slice(match[0].length) };
}

/** The id of a custom style file (its name without `.md`), or undefined when it is not valid. */
export function outputStyleIdFromFileName(fileName: string): string | undefined {
  if (!fileName.toLowerCase().endsWith(".md")) return undefined;
  const id = fileName.slice(0, -3);
  return OUTPUT_STYLE_ID_PATTERN.test(id) ? id : undefined;
}

/** Parses a custom style file (`~/.orvlet/output-styles/<id>.md`). */
export function parseOutputStyleFile(fileName: string, text: string): OutputStyleFileResult {
  const id = outputStyleIdFromFileName(fileName);
  if (!id) {
    return {
      ok: false,
      id: fileName,
      error: "The file name must be lowercase letters, digits and hyphens, ending in .md.",
    };
  }
  if (BUILT_IN_OUTPUT_STYLES.some((style) => style.id === id)) {
    return { ok: false, id, error: `"${id}" is the name of a built-in style; rename the file.` };
  }
  const { fields, body } = parseFrontMatter(text);
  const front = frontMatterSchema.safeParse(fields);
  if (!front.success) return { ok: false, id, error: "The front matter's name or description is too long." };
  const prompt = body.trim();
  if (!prompt) return { ok: false, id, error: "The style has no text." };
  if (prompt.length > OUTPUT_STYLE_PROMPT_MAX_CHARS) {
    return { ok: false, id, error: `The style is longer than ${OUTPUT_STYLE_PROMPT_MAX_CHARS} characters.` };
  }
  return {
    ok: true,
    style: {
      id,
      name: front.data.name ?? id,
      description: front.data.description ?? "",
      prompt,
      source: "user",
    },
  };
}

/** Finds a style by id among built-ins and valid custom styles; Default when unknown. */
export function resolveOutputStyle(
  id: string | undefined,
  customStyles: readonly OutputStyle[],
): OutputStyle {
  const all = [...BUILT_IN_OUTPUT_STYLES, ...customStyles];
  return all.find((style) => style.id === id) ?? BUILT_IN_OUTPUT_STYLES[0]!;
}

/** The runtime config for a style, or undefined for Default (adds nothing). */
export function outputStylePromptConfig(style: OutputStyle): { id: string; name: string; prompt: string } | undefined {
  return style.prompt.trim() ? { id: style.id, name: style.name, prompt: style.prompt } : undefined;
}

export const outputStyleSettingsSchema = z.object({
  defaultStyleId: z.string().regex(OUTPUT_STYLE_ID_PATTERN).optional().catch(undefined),
});
export type OutputStyleSettings = z.infer<typeof outputStyleSettingsSchema>;

export const outputStyleSelectionsFileSchema = z.strictObject({
  version: z.literal(1),
  tasks: z.record(z.string().min(1).max(200), z.string().regex(OUTPUT_STYLE_ID_PATTERN)),
});
export type OutputStyleSelectionsFile = z.infer<typeof outputStyleSelectionsFileSchema>;

/**
 * Sets (or with `styleId` undefined, clears) a task's style. Insertion order is age: the oldest
 * entries are dropped beyond the limit.
 */
export function withOutputStyleSelection(
  file: OutputStyleSelectionsFile,
  taskId: string,
  styleId: string | undefined,
): OutputStyleSelectionsFile {
  const tasks = { ...file.tasks };
  delete tasks[taskId];
  if (styleId !== undefined) tasks[taskId] = styleId;
  const entries = Object.entries(tasks);
  const kept = entries.slice(Math.max(0, entries.length - OUTPUT_STYLE_SELECTIONS_MAX_TASKS));
  return { version: 1, tasks: Object.fromEntries(kept) };
}
