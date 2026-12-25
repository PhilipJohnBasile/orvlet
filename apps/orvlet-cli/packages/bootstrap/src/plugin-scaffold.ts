// Plugin creator (specs/plugin-creator.md): writes a valid plugin inside a local development
// marketplace and validates it with the same validator as `orvlet plugins validate`.

import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { validateOrvletPluginPath, type ValidateOrvletPluginPathOptions } from "./plugins.js";

export const PLUGIN_SCAFFOLD_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const SCAFFOLD_VERSION = "0.1.0";

export type CreateOrvletPluginScaffoldOptions = Omit<ValidateOrvletPluginPathOptions, "path"> & {
  directory: string;
};

export type OrvletPluginScaffoldDiagnostics = Awaited<ReturnType<typeof validateOrvletPluginPath>>;

export interface OrvletPluginScaffoldResult {
  directory: string;
  marketplace: string;
  plugin: string;
  /** Written files, relative to `directory`. */
  files: string[];
  ok: boolean;
  diagnostics: OrvletPluginScaffoldDiagnostics;
  /** The commands that try the plugin; not run by the creator. */
  next: string[];
}

/** A refusal before anything was written (bad name, directory in the way). */
export class PluginScaffoldError extends Error {
  override name = "PluginScaffoldError";
}

function skeleton(name: string): Array<[string, string]> {
  const description = `A new Orvlet plugin: ${name}. Describe what it does here.`;
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const root = `plugins/${name}`;
  return [
    [
      ".claude-plugin/marketplace.json",
      json({
        name: `${name}-dev`,
        owner: { name: "Local development" },
        plugins: [{ name, source: `./${root}`, description, version: SCAFFOLD_VERSION }],
      }),
    ],
    [`${root}/.claude-plugin/plugin.json`, json({ name, version: SCAFFOLD_VERSION, description })],
    [
      `${root}/skills/${name}/SKILL.md`,
      [
        "---",
        `name: ${name}`,
        `description: Explain when the agent should use this skill. Replace this text with a specific description of ${name}.`,
        "---",
        "",
        `# ${name}`,
        "",
        "Write the instructions the agent follows when this skill applies: the steps, the tools to use,",
        "and what a good result looks like. Keep it short and concrete.",
        "",
      ].join("\n"),
    ],
    [
      `${root}/commands/${name}.md`,
      [
        "---",
        `description: Run the ${name} plugin's example command`,
        "---",
        "",
        `Use the ${name} skill to help with: $ARGUMENTS`,
        "",
      ].join("\n"),
    ],
    [
      `${root}/README.md`,
      [
        `# ${name}`,
        "",
        "A plugin created with `orvlet plugins create`. It contains one skill and one slash command and runs",
        "no hooks, MCP servers or programs until you add them.",
        "",
        "- Edit `skills/`, `commands/` and `.claude-plugin/plugin.json`, then check them with",
        "  `orvlet plugins validate <the marketplace folder that contains plugins/>`.",
        "- Try it: `orvlet plugins marketplace add <the marketplace folder>`, then",
        `  \`orvlet plugins install ${name}@${name}-dev\`.`,
        `- After a change, run \`orvlet plugins marketplace update ${name}-dev\` and \`orvlet plugins update ${name}\`.`,
        "",
      ].join("\n"),
    ],
  ];
}

/** A POSIX shell word for a printed command: plain when safe, otherwise single-quoted. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_/.:@%+=,-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

async function assertEmptyOrMissing(directory: string): Promise<void> {
  let info;
  try {
    info = await lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  // A symbolic link would send the files somewhere the user did not name.
  if (info.isSymbolicLink()) throw new PluginScaffoldError(`${directory} is a symbolic link; choose a real folder`);
  if (!info.isDirectory() || (await readdir(directory)).length > 0) {
    throw new PluginScaffoldError(`${directory} already exists and is not empty`);
  }
}

export async function createOrvletPluginScaffold(
  options: CreateOrvletPluginScaffoldOptions,
): Promise<OrvletPluginScaffoldResult> {
  const directory = resolve(options.directory);
  const name = basename(directory);
  if (!PLUGIN_SCAFFOLD_NAME_PATTERN.test(name)) {
    throw new PluginScaffoldError(`Plugin name must be lowercase letters, digits and hyphens: ${name}`);
  }
  await assertEmptyOrMissing(directory);
  const files = skeleton(name);
  for (const [relativePath, content] of files) {
    const target = join(directory, relativePath);
    await mkdir(join(target, ".."), { recursive: true });
    // `wx`: never overwrite a file that appeared after the emptiness check.
    await writeFile(target, content, { encoding: "utf8", flag: "wx" });
  }
  const { directory: _directory, ...validateOptions } = options;
  const diagnostics = await validateOrvletPluginPath({ ...validateOptions, path: directory });
  return {
    directory,
    marketplace: `${name}-dev`,
    plugin: name,
    files: files.map(([relativePath]) => relativePath),
    ok: !diagnostics.some((diagnostic) => diagnostic.severity === "error"),
    diagnostics,
    next: [`orvlet plugins marketplace add ${shellQuote(directory)}`, `orvlet plugins install ${name}@${name}-dev`],
  };
}
