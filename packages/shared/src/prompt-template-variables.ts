// Variables in prompt template overrides (specs/prompt-templates.md, "Variables"). Pure: the
// runtime supplies the values once per task; unknown or malformed placeholders stay as written.
// Overrides render through a small Jinja-compatible subset (variables, conditionals, loops and
// filters) so templates can branch on the task context without evaluating arbitrary code.

import { renderJinjaTemplate } from "./prompt-template-jinja.js";

export const PROMPT_VARIABLES_FILE_NAME = "prompt-variables.json";
export const PROMPT_VARIABLE_MAX_COUNT = 50;
export const PROMPT_VARIABLE_VALUE_MAX_CHARS = 200;
const PROJECT_VARIABLE_NAME_PATTERN = /^[a-z][a-z0-9_]{0,39}$/u;

export const PROMPT_TEMPLATE_BUILTIN_VARIABLES = [
  { name: "workspace", description: "The project folder's name" },
  { name: "workspace_path", description: "The project folder's path" },
  { name: "git_branch", description: "The current Git branch" },
  { name: "date", description: "The task's current date" },
  { name: "session_start", description: "When the task's context was built" },
  { name: "os", description: "Platform and version" },
  { name: "model", description: "The task's model (provider/model)" },
  { name: "profile", description: "The main-agent profile" },
] as const;

export type PromptTemplateBuiltinVariable = (typeof PROMPT_TEMPLATE_BUILTIN_VARIABLES)[number]["name"];

export interface PromptTemplateVariables {
  builtin: Partial<Record<PromptTemplateBuiltinVariable, string>>;
  project: Record<string, string>;
}

function cleanValue(value: string): string {
  let result = "";
  for (const char of value.replace(/[\r\n\t]+/gu, " ")) {
    const code = char.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) result += char;
  }
  return result.trim().slice(0, PROMPT_VARIABLE_VALUE_MAX_CHARS);
}

/** Fills in known variables and Jinja-compatible blocks; unknown expressions stay as written. */
export function interpolatePromptTemplateText(text: string, variables: PromptTemplateVariables): string {
  const builtin = Object.fromEntries(
    Object.entries(variables.builtin).map(([name, value]) => [name, cleanValue(value)]),
  );
  const project = Object.fromEntries(
    Object.entries(variables.project).map(([name, value]) => [name, cleanValue(value)]),
  );
  return renderJinjaTemplate(text, {
    ...builtin,
    var: project,
    variables: project,
    true: true,
    false: false,
    none: null,
  });
}

export function interpolatePromptTemplateOverrides<T extends Record<string, string | undefined>>(
  overrides: T,
  variables: PromptTemplateVariables,
): T {
  const result: Record<string, string | undefined> = {};
  for (const [id, text] of Object.entries(overrides)) {
    result[id] = text === undefined ? undefined : interpolatePromptTemplateText(text, variables);
  }
  return result as T;
}

/** Validates `<project>/.orvlet/prompt-variables.json`; invalid entries are dropped and named. */
export function parsePromptVariablesText(text: string): { variables: Record<string, string>; dropped: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { variables: {}, dropped: ["file"] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { variables: {}, dropped: ["file"] };
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) return { variables: {}, dropped: ["version"] };
  const variables: Record<string, string> = {};
  const dropped: string[] = [];
  const entries =
    record.variables && typeof record.variables === "object" && !Array.isArray(record.variables)
      ? Object.entries(record.variables as Record<string, unknown>)
      : [];
  for (const [name, value] of entries) {
    if (
      !PROJECT_VARIABLE_NAME_PATTERN.test(name) ||
      typeof value !== "string" ||
      Object.keys(variables).length >= PROMPT_VARIABLE_MAX_COUNT
    ) {
      dropped.push(name);
      continue;
    }
    variables[name] = cleanValue(value);
  }
  return { variables, dropped };
}
