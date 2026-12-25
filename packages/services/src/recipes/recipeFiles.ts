// Recipe files on the local Host (specs/recipes.md, "Files"). Asynchronous I/O only.
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import {
  RECIPE_FOLDER_SEGMENTS,
  RECIPE_MAX_FILE_BYTES,
  RECIPE_MAX_FILES_PER_FOLDER,
  RECIPE_NAME_PATTERN,
  validateRecipeDefinition,
  type RecipeDefinition,
  type RecipeListing,
  type RecipeScope,
  type RecipeSummary,
} from "@orvlet/shared";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { atomicWriteText } from "#src/fs/atomicFileUtils.js";

export class RecipeRequestError extends Error {}

const RECIPE_EXTENSIONS = new Set([".yaml", ".yml"]);

export function resolveUserHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || homedir();
}

export function recipeFolder(scope: RecipeScope, projectRoot: string, home: string): string {
  return join(scope === "project" ? projectRoot : home, ...RECIPE_FOLDER_SEGMENTS);
}

export function hashRecipeText(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Parses YAML text and validates it; every issue names its field. */
export function parseRecipeText(
  text: string,
): { ok: true; recipe: RecipeDefinition } | { ok: false; issues: string[] } {
  let raw: unknown;
  try {
    raw = parseYaml(text, { prettyErrors: false });
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return { ok: false, issues: [`YAML syntax error: ${message}`] };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, issues: ["recipe: the file must contain a mapping (key: value pairs)"] };
  }
  return validateRecipeDefinition(raw);
}

export async function readRecipeFile(
  scope: RecipeScope,
  folder: string,
  fileName: string,
): Promise<RecipeSummary> {
  const name = fileName.slice(0, -extname(fileName).length);
  const filePath = join(folder, fileName);
  const base = { id: `${scope}:${name}`, scope, name, filePath };
  if (!RECIPE_NAME_PATTERN.test(name)) {
    return {
      ...base,
      contentHash: "",
      issues: ["The file name must use lowercase letters, digits, - or _ (at most 64 characters)."],
    };
  }
  const info = await stat(filePath);
  if (!info.isFile()) return { ...base, contentHash: "", issues: ["The path is not a file."] };
  if (info.size > RECIPE_MAX_FILE_BYTES) {
    return { ...base, contentHash: "", issues: [`The file is larger than ${RECIPE_MAX_FILE_BYTES} bytes.`] };
  }
  const bytes = await readFile(filePath);
  const contentHash = hashRecipeText(bytes);
  const parsed = parseRecipeText(bytes.toString("utf8"));
  return parsed.ok ? { ...base, contentHash, recipe: parsed.recipe } : { ...base, contentHash, issues: parsed.issues };
}

async function listFolder(scope: RecipeScope, folder: string, errors: string[]): Promise<RecipeSummary[]> {
  let names: string[];
  try {
    names = (await readdir(folder)).filter((name) => RECIPE_EXTENSIONS.has(extname(name).toLowerCase()));
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      errors.push(`${folder} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    return [];
  }
  names.sort((a, b) => a.localeCompare(b));
  if (names.length > RECIPE_MAX_FILES_PER_FOLDER) {
    errors.push(`${folder} has more than ${RECIPE_MAX_FILES_PER_FOLDER} recipes; only the first ones are listed.`);
    names = names.slice(0, RECIPE_MAX_FILES_PER_FOLDER);
  }
  const results = await Promise.all(
    names.map(async (name) => {
      try {
        return await readRecipeFile(scope, folder, name);
      } catch (error) {
        const stem = name.slice(0, -extname(name).length);
        return {
          id: `${scope}:${stem}`,
          scope,
          name: stem,
          filePath: join(folder, name),
          contentHash: "",
          issues: [`The file could not be read: ${error instanceof Error ? error.message : String(error)}`],
        } satisfies RecipeSummary;
      }
    }),
  );
  return results;
}

export async function listRecipeFiles(projectRoot: string, home: string): Promise<RecipeListing> {
  const errors: string[] = [];
  const projectFolder = recipeFolder("project", projectRoot, home);
  const userFolder = recipeFolder("user", projectRoot, home);
  const [project, user] = await Promise.all([
    listFolder("project", projectFolder, errors),
    listFolder("user", userFolder, errors),
  ]);
  return { recipes: [...project, ...user], errors, projectFolder, userFolder };
}

/** Finds a recipe by id (`<scope>:<name>`), reading the file again. */
export async function findRecipe(recipeId: string, projectRoot: string, home: string): Promise<RecipeSummary> {
  const separator = recipeId.indexOf(":");
  const scope = recipeId.slice(0, separator);
  const name = recipeId.slice(separator + 1);
  if ((scope !== "project" && scope !== "user") || !RECIPE_NAME_PATTERN.test(name)) {
    throw new RecipeRequestError(`Unknown recipe: ${recipeId}`);
  }
  const folder = recipeFolder(scope, projectRoot, home);
  for (const extension of [".yaml", ".yml"]) {
    const exists = await stat(join(folder, `${name}${extension}`)).catch(() => null);
    if (exists) return readRecipeFile(scope, folder, `${name}${extension}`);
  }
  throw new RecipeRequestError(`The recipe ${name} no longer exists.`);
}

/** Writes a validated recipe as YAML; refuses an existing file unless `overwrite` is set. */
export async function writeRecipeFile(input: {
  scope: RecipeScope;
  name: string;
  recipe: RecipeDefinition;
  projectRoot: string;
  home: string;
  overwrite?: boolean;
}): Promise<RecipeSummary> {
  if (!RECIPE_NAME_PATTERN.test(input.name)) {
    throw new RecipeRequestError(
      "The file name must use lowercase letters, digits, - or _ (at most 64 characters).",
    );
  }
  const folder = recipeFolder(input.scope, input.projectRoot, input.home);
  const fileName = `${input.name}.yaml`;
  if (!input.overwrite) {
    for (const extension of [".yaml", ".yml"]) {
      if (await stat(join(folder, `${input.name}${extension}`)).catch(() => null)) {
        throw new RecipeRequestError(`A recipe named ${input.name} already exists.`);
      }
    }
  }
  const text = stringifyYaml(input.recipe, { lineWidth: 0 });
  const checked = parseRecipeText(text);
  if (!checked.ok) throw new RecipeRequestError(checked.issues.join("\n"));
  await atomicWriteText(join(folder, fileName), text, { useFileLock: false });
  return readRecipeFile(input.scope, folder, fileName);
}
