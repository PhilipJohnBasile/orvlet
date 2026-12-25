// Recipes (specs/recipes.md): the file schema, value validation and prompt rendering. Pure: YAML is
// parsed by the Host; this module validates the parsed value so the UI and Host share one rule set.
import { z } from "zod";
import type { ModelSelection } from "./model-selection.js";
import { hasUnsafeDisplayCharacters, isForbiddenServerEnvName } from "./server-env-policy.js";

export const RECIPE_FILE_VERSION = 1;
export const RECIPE_MAX_FILE_BYTES = 64 * 1024;
export const RECIPE_MAX_FILES_PER_FOLDER = 200;
export const RECIPE_MAX_PARAMETERS = 20;
export const RECIPE_MAX_RETRIES = 3;
export const RECIPE_DEFAULT_CHECK_TIMEOUT_SECONDS = 300;
export const RECIPE_CHECK_OUTPUT_TAIL_CHARS = 4_000;
/** Project and user recipe folders, relative to the project root or the home folder. */
export const RECIPE_FOLDER_SEGMENTS = [".orvlet", "recipes"] as const;
export const RECIPE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PARAMETER_KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const PLACEHOLDER_PATTERN = /\{\{\s*([^{}]*?)\s*\}\}/g;
const STRING_VALUE_MAX = 2_000;
const TEXT_VALUE_MAX = 20_000;
export const RECIPE_MAX_EXTENSIONS = 10;
export const RECIPE_MAX_SUB_RECIPES = 10;
const EXTENSION_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const RECIPE_ID_PATTERN = /^(project|user):[a-z0-9][a-z0-9_-]{0,63}$/;

export const recipeParameterTypeSchema = z.enum(["string", "text", "number", "boolean", "select"]);
export type RecipeParameterType = z.infer<typeof recipeParameterTypeSchema>;

const recipeParameterSchema = z.strictObject({
  key: z.string().regex(PARAMETER_KEY_PATTERN, "must be lowercase letters, digits or _ and start with a letter"),
  type: recipeParameterTypeSchema,
  description: z.string().max(500).optional(),
  required: z.boolean().optional(),
  default: z.union([z.string().max(TEXT_VALUE_MAX), z.number(), z.boolean()]).optional(),
  options: z.array(z.string().min(1).max(200)).min(1).max(50).optional(),
});
export type RecipeParameter = z.infer<typeof recipeParameterSchema>;

export const recipeModeSchema = z.enum(["build", "plan"]);

/**
 * An MCP server the recipe enables for its run (specs/recipes.md, "Extensions"): a command server
 * or a URL server. No headers: a recipe never carries credentials.
 */
const recipeCommandExtensionSchema = z.strictObject({
  name: z.string().regex(EXTENSION_NAME_PATTERN, "must be 1-64 letters, digits, _ or -"),
  command: z.string().trim().min(1).max(500),
  args: z.array(z.string().max(1_000)).max(50).optional(),
  env: z.record(z.string().regex(ENV_NAME_PATTERN, "must be an environment variable name"), z.string().max(2_000)).optional(),
});
const recipeUrlExtensionSchema = z.strictObject({
  name: z.string().regex(EXTENSION_NAME_PATTERN, "must be 1-64 letters, digits, _ or -"),
  url: z.string().trim().url().max(2_000),
  transport: z.enum(["http", "sse"]).optional(),
});
export const recipeExtensionSchema = z.union([recipeCommandExtensionSchema, recipeUrlExtensionSchema]);
export type RecipeExtension = z.infer<typeof recipeExtensionSchema>;

/** Other recipes this recipe runs after it finishes (specs/recipes.md, "Sub-recipes"). */
const recipeSubRecipesSchema = z.strictObject({
  mode: z.enum(["sequential", "parallel"]).optional(),
  recipes: z
    .array(
      z.strictObject({
        recipe: z.string().regex(RECIPE_ID_PATTERN, 'must be "project:<name>" or "user:<name>"'),
        values: z.record(z.string(), z.union([z.string().max(TEXT_VALUE_MAX), z.number(), z.boolean()])).optional(),
      }),
    )
    .min(1)
    .max(RECIPE_MAX_SUB_RECIPES),
});

export const recipeDefinitionSchema = z.strictObject({
  version: z.literal(RECIPE_FILE_VERSION),
  title: z.string().trim().min(1).max(120),
  description: z.string().max(1_000).optional(),
  instructions: z.string().max(TEXT_VALUE_MAX).optional(),
  prompt: z.string().trim().min(1).max(TEXT_VALUE_MAX),
  parameters: z.array(recipeParameterSchema).max(RECIPE_MAX_PARAMETERS).optional(),
  settings: z
    .strictObject({
      model: z
        .string()
        .regex(/^[^/\s]+\/\S+$/, 'must be "<provider id>/<model id>"')
        .optional(),
      reasoning: z.string().trim().min(1).max(40).optional(),
      mode: recipeModeSchema.optional(),
    })
    .optional(),
  successCheck: z
    .strictObject({
      command: z.string().trim().min(1).max(2_000),
      maxRetries: z.number().int().min(0).max(RECIPE_MAX_RETRIES).optional(),
      timeoutSeconds: z.number().int().min(10).max(1_800).optional(),
    })
    .optional(),
  schedule: z.strictObject({ cron: z.string().trim().min(9).max(120) }).optional(),
  extensions: z.array(recipeExtensionSchema).min(1).max(RECIPE_MAX_EXTENSIONS).optional(),
  /** The only tools the run may use (narrowing only; approvals still ask as usual). */
  tools: z.array(z.string().trim().min(1).max(200)).min(1).max(200).optional(),
  subRecipes: recipeSubRecipesSchema.optional(),
});
export type RecipeDefinition = z.infer<typeof recipeDefinitionSchema>;

export type RecipeValidation =
  | { ok: true; recipe: RecipeDefinition }
  | { ok: false; issues: string[] };

function formatPath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const part of path) {
    if (typeof part === "number") out += `[${part}]`;
    else out += out ? `.${String(part)}` : String(part);
  }
  return out;
}

/** Placeholder keys used in a text, in first-use order. */
export function extractRecipePlaceholders(text: string | undefined): string[] {
  if (!text) return [];
  const keys: string[] = [];
  for (const match of text.matchAll(PLACEHOLDER_PATTERN)) {
    const key = match[1] ?? "";
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

function parameterIssues(parameter: RecipeParameter, index: number): string[] {
  const at = `parameters[${index}]`;
  const issues: string[] = [];
  if (parameter.type === "select" && !parameter.options) {
    issues.push(`${at}.options: a select parameter needs options`);
  }
  if (parameter.type !== "select" && parameter.options) {
    issues.push(`${at}.options: only select parameters have options`);
  }
  if (parameter.options && new Set(parameter.options).size !== parameter.options.length) {
    issues.push(`${at}.options: options must be unique`);
  }
  if (parameter.default !== undefined) {
    const problem = checkValue(parameter, parameter.default);
    if (problem) issues.push(`${at}.default: ${problem}`);
  }
  return issues;
}

/** Validates a parsed recipe file. Every issue names its field. */
export function validateRecipeDefinition(raw: unknown): RecipeValidation {
  const parsed = recipeDefinitionSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => {
        const path = formatPath(issue.path);
        if (issue.code === "unrecognized_keys") {
          const keys = issue.keys.join(", ");
          return `${path ? `${path}: ` : ""}unknown key${issue.keys.length > 1 ? "s" : ""} ${keys}`;
        }
        return `${path || "recipe"}: ${issue.message}`;
      }),
    };
  }
  const recipe = parsed.data;
  const issues: string[] = [];
  const parameters = recipe.parameters ?? [];
  const keys = new Set<string>();
  parameters.forEach((parameter, index) => {
    if (keys.has(parameter.key)) issues.push(`parameters[${index}].key: "${parameter.key}" is declared twice`);
    keys.add(parameter.key);
    issues.push(...parameterIssues(parameter, index));
  });
  for (const field of ["instructions", "prompt"] as const) {
    for (const key of extractRecipePlaceholders(recipe[field])) {
      if (!keys.has(key)) {
        issues.push(`${field}: uses {{${key}}} but no parameter named "${key}" is declared`);
      }
    }
  }
  if (recipe.successCheck?.command.includes("{{")) {
    issues.push("successCheck.command: parameters cannot be used in the check command");
  }
  const extensionNames = new Set<string>();
  (recipe.extensions ?? []).forEach((extension, index) => {
    const at = `extensions[${index}]`;
    if (extensionNames.has(extension.name.toLowerCase())) issues.push(`${at}.name: "${extension.name}" is declared twice`);
    extensionNames.add(extension.name.toLowerCase());
    const fields = "command" in extension
      ? [extension.command, ...(extension.args ?? []), ...Object.values(extension.env ?? {})]
      : [extension.url];
    if (fields.some((field) => field.includes("{{"))) {
      issues.push(`${at}: parameters cannot be used in an extension`);
    }
    if ([extension.name, ...fields].some((field) => hasUnsafeDisplayCharacters(field))) {
      issues.push(`${at}: control or text-direction characters are not allowed`);
    }
    if ("command" in extension) {
      for (const name of Object.keys(extension.env ?? {})) {
        // The same list as orvlet:// links (specs/orvlet-links.md), for every recipe source.
        if (isForbiddenServerEnvName(name)) issues.push(`${at}.env.${name}: this variable cannot be set by a recipe`);
      }
    }
    if ("url" in extension && !/^https?:\/\//iu.test(extension.url)) {
      issues.push(`${at}.url: must be an http or https URL`);
    }
  });
  const subIds = new Set<string>();
  (recipe.subRecipes?.recipes ?? []).forEach((entry, index) => {
    if (subIds.has(entry.recipe)) issues.push(`subRecipes.recipes[${index}].recipe: "${entry.recipe}" is listed twice`);
    subIds.add(entry.recipe);
  });
  return issues.length > 0 ? { ok: false, issues } : { ok: true, recipe };
}

function checkValue(parameter: RecipeParameter, value: unknown): string | null {
  switch (parameter.type) {
    case "string":
      if (typeof value !== "string") return "must be text";
      if (/[\r\n]/.test(value)) return "must be a single line";
      return value.length > STRING_VALUE_MAX ? `must be at most ${STRING_VALUE_MAX} characters` : null;
    case "text":
      if (typeof value !== "string") return "must be text";
      return value.length > TEXT_VALUE_MAX ? `must be at most ${TEXT_VALUE_MAX} characters` : null;
    case "number": {
      const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
      return Number.isFinite(number) ? null : "must be a number";
    }
    case "boolean":
      return value === true || value === false || value === "true" || value === "false"
        ? null
        : "must be true or false";
    case "select":
      return typeof value === "string" && parameter.options?.includes(value)
        ? null
        : "must be one of the options";
  }
}

export type RecipeValues = Record<string, string | number | boolean | undefined>;

/** Validates parameter values; returns the text substituted for each key. */
export function resolveRecipeValues(
  recipe: RecipeDefinition,
  values: RecipeValues,
): { ok: true; values: Record<string, string> } | { ok: false; issues: string[] } {
  const resolved: Record<string, string> = {};
  const issues: string[] = [];
  const declared = new Set((recipe.parameters ?? []).map((parameter) => parameter.key));
  for (const key of Object.keys(values)) {
    if (!declared.has(key)) issues.push(`${key}: this recipe has no such parameter`);
  }
  for (const parameter of recipe.parameters ?? []) {
    const given = values[parameter.key];
    const blank = given === undefined || (typeof given === "string" && given.trim() === "");
    const value = blank ? parameter.default : given;
    if (value === undefined || (typeof value === "string" && value.trim() === "" && parameter.type !== "text")) {
      if (parameter.required) issues.push(`${parameter.key}: a value is required`);
      resolved[parameter.key] = "";
      continue;
    }
    const problem = checkValue(parameter, value);
    if (problem) {
      issues.push(`${parameter.key}: ${problem}`);
      continue;
    }
    resolved[parameter.key] =
      parameter.type === "number" ? String(Number(value)) : parameter.type === "boolean" ? String(value === true || value === "true") : String(value);
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, values: resolved };
}

function substitute(text: string, values: Record<string, string>): string {
  return text.replace(PLACEHOLDER_PATTERN, (whole, key: string) => values[key] ?? whole);
}

/** Renders the first message: instructions, a blank line, then the prompt. */
export function renderRecipePrompt(
  recipe: RecipeDefinition,
  values: RecipeValues,
): { ok: true; text: string } | { ok: false; issues: string[] } {
  const resolved = resolveRecipeValues(recipe, values);
  if (!resolved.ok) return resolved;
  const parts = [recipe.instructions?.trim(), recipe.prompt.trim()]
    .filter((part): part is string => Boolean(part))
    .map((part) => substitute(part, resolved.values));
  return { ok: true, text: parts.join("\n\n") };
}

/** `provider/model` → a model selection; the provider is the part before the first "/". */
export function parseRecipeModel(model: string | undefined, reasoning?: string): ModelSelection | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return undefined;
  return {
    providerId: model.slice(0, slash),
    modelId: model.slice(slash + 1),
    ...(reasoning ? { options: { reasoningLevel: reasoning } } : {}),
  };
}

export function formatRecipeModel(selection: ModelSelection | null | undefined): string | undefined {
  return selection ? `${selection.providerId}/${selection.modelId}` : undefined;
}

/** A file name derived from a title: lowercase words joined by "-". */
export function slugifyRecipeName(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return slug || "recipe";
}

export type RecipeScope = "project" | "user";

export interface RecipeWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface RecipeSummary {
  /** `<scope>:<name>` */
  id: string;
  scope: RecipeScope;
  name: string;
  filePath: string;
  /** SHA-256 of the file bytes the listing read; `startRun` refuses a file that changed since. */
  contentHash: string;
  recipe?: RecipeDefinition;
  issues?: string[];
}

export interface RecipeListing {
  recipes: RecipeSummary[];
  /** Folders that could not be read (not missing ones), with the reason. */
  errors: string[];
  projectFolder: string;
  userFolder: string;
}

export interface RecipeDraft {
  title: string;
  prompt: string;
  model?: string;
}

export interface SaveRecipeRequest extends RecipeWorkspaceRef {
  scope: RecipeScope;
  name: string;
  recipe: unknown;
  overwrite?: boolean;
}

export interface StartRecipeRunRequest extends RecipeWorkspaceRef {
  recipeId: string;
  contentHash: string;
  values: RecipeValues;
  /**
   * SHA-256 of each sub-recipe file the dialog showed (specs/recipes.md, "Sub-recipes"); a
   * sub-recipe whose file changed since is refused when its turn comes.
   */
  subRecipeHashes?: Record<string, string>;
}

export interface ScheduleRecipeRequest extends StartRecipeRunRequest {
  cron: string;
}

export type RecipeRunStatus =
  | "running"
  | "checking"
  | "retrying"
  | "passed"
  | "check-failed"
  | "check-unavailable"
  | "agent-failed"
  | "stopped"
  | "completed";

export const RECIPE_RUN_ACTIVE_STATUSES: readonly RecipeRunStatus[] = ["running", "checking", "retrying"];

export interface RecipeRunSnapshot {
  runId: string;
  recipeId: string;
  recipeTitle: string;
  taskId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  status: RecipeRunStatus;
  retriesUsed: number;
  maxRetries: number;
  check?: {
    command: string;
    sandbox?: string;
    lastExitCode?: number | null;
    lastOutputTail?: string;
    timedOut?: boolean;
  };
  error?: string;
  /** MCP servers the recipe enabled for this run (names). */
  extensions?: string[];
  /** The run that started this one as a sub-recipe. */
  parentRunId?: string;
  /** Sub-recipes of this run, in order, with their run ids once started. */
  subRuns?: Array<{ recipeId: string; runId?: string; status: RecipeRunStatus | "pending" | "skipped"; error?: string }>;
  startedAt: number;
  updatedAt: number;
}

/** The follow-up turn sent after a failed check. */
export function buildSuccessCheckFollowUp(input: {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  retry: number;
  maxRetries: number;
}): string {
  const tail = input.output.slice(-RECIPE_CHECK_OUTPUT_TAIL_CHARS).trimEnd();
  return [
    `The success check failed (retry ${input.retry} of ${input.maxRetries}).`,
    `Command: ${input.command}`,
    input.timedOut ? "Result: timed out" : `Exit code: ${input.exitCode ?? "none (terminated)"}`,
    "Last output:",
    "```text",
    tail || "(no output)",
    "```",
    "Fix the cause so the check passes. The check runs again when you finish.",
  ].join("\n");
}
