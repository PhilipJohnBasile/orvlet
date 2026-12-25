// Discovery of config from other agent tools for one local workspace folder
// (specs/config-inheritance.md, "Sources"). Reads files in place; copies nothing.

import { join, resolve } from "node:path";
import type { DiscoveredInheritedItem, InheritedScope, NativeInventory } from "@orvlet/shared/config-inheritance";
import { realPathStaysInside, realpathOrUndefined } from "@orvlet/shared/node";
import {
  ancestorDirectories,
  findRepositoryRoot,
  frontmatterString,
  isDirectory,
  isFile,
  isPathInside,
  listFilesRecursive,
  listSubdirectories,
  readBoundedFile,
  splitFrontmatter,
} from "./discoveryFs.js";
import {
  discoverClaudeSettings,
  discoverListedMarkdown,
  discoverMcpServers,
  discoverOpenCodeMcpServers,
  discoverSkills,
  type RawInheritedMcpServer,
} from "./discoveryOther.js";
import { discoverTextFile, displayPathFor, itemId, type TextDiscoveryContext, type TextFileSpec } from "./discoveryText.js";

export interface DiscoveryInput {
  workspacePath: string;
  homeDirectory: string;
}

export interface DiscoveryResult {
  items: DiscoveredInheritedItem[];
  native: NativeInventory;
  diagnostics: string[];
  /** Source-file values of MCP servers by item id. Host-only; never part of a view. */
  mcpConfigs: Map<string, RawInheritedMcpServer>;
}

/** Per folder the runtime reads the first existing name (specs/instruction-controls.md). */
const NATIVE_INSTRUCTION_FILE_NAMES = ["AGENTS.override.md", "AGENTS.md"] as const;
/** The runtime's limits (apps/orvlet-cli/packages/adapters/src/context/instruction-files.ts). */
const NATIVE_INSTRUCTION_FILE_MAX_BYTES = 100 * 1024;
const NATIVE_INSTRUCTIONS_TOTAL_MAX_BYTES = 200 * 1024;

interface NativeInstructionFile {
  path: string;
  name: string;
  scope: InheritedScope;
  /** Set for an `AGENTS.md` that an `AGENTS.override.md` in the same folder replaces. */
  shadowedBy?: string;
  /** A symbolic link whose real path leaves the project; the runtime treats it as missing. */
  linksOutside?: true;
}

/**
 * The folder's instruction files in priority order. With `containRoot` (a real path), a file whose
 * real path leaves it is listed as a link outside the project and does not count, so the next name
 * is the active one, as in the runtime (specs/instruction-controls.md, "Links").
 */
async function nativeFilesOfFolder(
  directory: string,
  scope: InheritedScope,
  containRoot?: string,
): Promise<NativeInstructionFile[]> {
  const found: NativeInstructionFile[] = [];
  let active: string | undefined;
  for (const name of NATIVE_INSTRUCTION_FILE_NAMES) {
    const path = join(directory, name);
    if (!(await isFile(path))) continue;
    if (containRoot !== undefined && !(await realPathStaysInside(containRoot, path))) {
      found.push({ path, name, scope, linksOutside: true });
      continue;
    }
    found.push(active === undefined ? { path, name, scope } : { path, name, scope, shadowedBy: active });
    active ??= path;
  }
  return found;
}

/**
 * Mirrors the agent runtime's instruction walk (apps/orvlet-cli/packages/adapters/src/context): the
 * user file, then every folder from the repository root down to the workspace (only the nearest
 * folder with a file when there is no repository), `AGENTS.override.md` first in each folder.
 */
async function findNativeAgentsFiles(
  workspacePath: string,
  repositoryRoot: string | null,
  home: string,
): Promise<NativeInstructionFile[]> {
  // The user's own folder is not limited.
  const files = await nativeFilesOfFolder(join(home, ".orvlet"), "user");
  const ancestors = ancestorDirectories(workspacePath, repositoryRoot);
  if (repositoryRoot) {
    // A project file may link only inside the real repository root.
    const realRoot = await realpathOrUndefined(repositoryRoot);
    if (!realRoot) return files;
    for (const directory of [...ancestors].reverse()) {
      files.push(...(await nativeFilesOfFolder(directory, "project", realRoot)));
    }
    return files;
  }
  for (const directory of ancestors) {
    // Without a repository, a file may link only inside the folder it was found in.
    const realFolder = await realpathOrUndefined(directory);
    if (!realFolder) continue;
    const found = await nativeFilesOfFolder(directory, "project", realFolder);
    files.push(...found);
    if (found.some((file) => !file.linksOutside)) break;
  }
  return files;
}

/**
 * The project's active instruction files as the runtime reads them (outermost first, the
 * `AGENTS.override.md` of a folder in place of its `AGENTS.md`, links out of the project skipped),
 * without the user file. Used for repository review rules of scheduled reviews
 * (specs/change-review.md, "Repository review rules").
 */
export async function findProjectInstructionFiles(workspacePath: string): Promise<string[]> {
  const resolved = resolve(workspacePath);
  const repositoryRoot = await findRepositoryRoot(resolved);
  // The user-scope entry is dropped below; the user's own file is not part of the project chain.
  const files = await findNativeAgentsFiles(resolved, repositoryRoot, resolved);
  return files
    .filter((file) => file.scope === "project" && !file.shadowedBy && !file.linksOutside)
    .map((file) => file.path);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  const kib = bytes / 1024;
  return `${kib >= 10 ? Math.round(kib) : Math.round(kib * 10) / 10} KB`;
}

function nativeDisplayPath(context: TextDiscoveryContext, path: string): string {
  return displayPathFor(context, isPathInside(context.projectBoundary, path) ? "project" : "user", path);
}

async function readSkillNames(roots: readonly string[], names: Map<string, string>, context: TextDiscoveryContext) {
  for (const root of roots) {
    const directories = [root, ...(await listSubdirectories(root).catch(() => [] as string[]))];
    for (const directory of directories) {
      const skillPath = join(directory, "SKILL.md");
      const file = await readBoundedFile(skillPath).catch(() => null);
      if (!file) continue;
      const name = frontmatterString(splitFrontmatter(file.text).data, "name") ?? directory.split(/[\\/]/u).at(-1)!;
      if (!names.has(name)) names.set(name, nativeDisplayPath(context, skillPath));
    }
  }
}

async function readMcpServerNames(
  files: ReadonlyArray<{ path: string; key: "mcp.servers" | "mcpServers" }>,
  names: Map<string, string>,
  context: TextDiscoveryContext,
) {
  for (const { path, key } of files) {
    const file = await readBoundedFile(path, { maxBytes: 1024 * 1024 }).catch(() => null);
    if (!file) continue;
    let json: unknown;
    try {
      json = JSON.parse(file.text);
    } catch {
      continue;
    }
    const container =
      key === "mcpServers"
        ? (json as { mcpServers?: unknown } | null)?.mcpServers
        : (json as { mcp?: { servers?: unknown } } | null)?.mcp?.servers;
    if (!container || typeof container !== "object" || Array.isArray(container)) continue;
    for (const name of Object.keys(container)) {
      if (!names.has(name)) names.set(name, nativeDisplayPath(context, path));
    }
  }
}

export async function discoverInheritedConfig(input: DiscoveryInput): Promise<DiscoveryResult> {
  const workspacePath = resolve(input.workspacePath);
  const home = resolve(input.homeDirectory);
  const repositoryRoot = await findRepositoryRoot(workspacePath);
  const nativeAgents = await findNativeAgentsFiles(workspacePath, repositoryRoot, home);
  const context: TextDiscoveryContext = {
    workspacePath,
    homeDirectory: home,
    projectBoundary: repositoryRoot ?? workspacePath,
    nativeInstructionPaths: new Set(
      nativeAgents.filter((file) => !file.shadowedBy && !file.linksOutside).map((file) => resolve(file.path)),
    ),
    diagnostics: [],
  };
  const items: DiscoveredInheritedItem[] = [];
  const mcpConfigs = new Map<string, RawInheritedMcpServer>();
  const ancestors = ancestorDirectories(workspacePath, repositoryRoot);
  const at = (...segments: string[]) => join(workspacePath, ...segments);
  const inHome = (...segments: string[]) => join(home, ...segments);
  const addText = async (spec: TextFileSpec) => {
    const item = await discoverTextFile(spec, context);
    if (item) items.push(item);
  };

  // Orvlet's own instruction files, listed for provenance and duplicate detection.
  // The same per-file and total limits, in the same order, as the runtime (specs/instruction-controls.md).
  const nativeTexts: Array<{ displayPath: string; text: string }> = [];
  let projectBudget = NATIVE_INSTRUCTIONS_TOTAL_MAX_BYTES;
  for (const native of nativeAgents) {
    const { path, scope, name } = native;
    const displayPath = displayPathFor(context, scope, path);
    if (native.linksOutside) {
      // Listed without reading the target: it is outside the project and the runtime ignores it.
      items.push({
        id: itemId("orvlet", scope, "instructions", displayPath),
        tool: "orvlet",
        scope,
        kind: "instructions",
        name,
        path,
        displayPath,
        sizeBytes: 0,
        truncated: false,
        activation: { mode: "always" },
        nativeState: "ignored",
        note: "Ignored: links outside the project",
      });
      continue;
    }
    const overBudget = !native.shadowedBy && scope === "project" && projectBudget <= 0;
    const limit =
      scope === "project"
        ? Math.min(NATIVE_INSTRUCTION_FILE_MAX_BYTES, Math.max(projectBudget, 0))
        : NATIVE_INSTRUCTION_FILE_MAX_BYTES;
    const file = await readBoundedFile(path, { maxBytes: Math.max(limit, 1) }).catch(() => null);
    if (!file) continue;
    const base = {
      id: itemId("orvlet", scope, "instructions", displayPath),
      tool: "orvlet" as const,
      scope,
      kind: "instructions" as const,
      name,
      path,
      displayPath,
      sizeBytes: file.sizeBytes,
      activation: { mode: "always" as const },
    };
    if (native.shadowedBy) {
      items.push({
        ...base,
        truncated: false,
        nativeState: "shadowed",
        note: "Shadowed by AGENTS.override.md in the same folder",
      });
      continue;
    }
    if (overBudget) {
      items.push({
        ...base,
        truncated: true,
        nativeState: "notLoaded",
        note: `Not loaded: this file is ${formatBytes(file.sizeBytes)} and the instruction files together exceed ${formatBytes(NATIVE_INSTRUCTIONS_TOTAL_MAX_BYTES)}.`,
      });
      continue;
    }
    const truncated = file.sizeBytes > limit;
    if (scope === "project") projectBudget -= Buffer.byteLength(file.text);
    nativeTexts.push({ displayPath, text: file.text });
    items.push({
      ...base,
      truncated,
      ...(truncated
        ? {
            note: `Warning: this file is ${formatBytes(file.sizeBytes)}; only the first ${formatBytes(limit)} reach the model.`,
          }
        : {}),
    });
  }

  // Orvlet rules (specs/scoped-rules.md): Orvlet's own content, with Cursor-style activation.
  for (const folder of [at(".orvlet", "rules"), at(".agents", "rules")]) {
    for (const path of await listFilesRecursive(folder, [".md", ".mdc"]).catch(() => [] as string[])) {
      await addText({ tool: "orvlet", scope: "project", kind: "rule", path, dialect: "cursor", baseDirectory: workspacePath });
    }
  }

  // Claude Code.
  for (const directory of ancestors) {
    await addText({ tool: "claude", scope: "project", kind: "instructions", path: join(directory, "CLAUDE.md"), imports: true });
    await addText({
      tool: "claude",
      scope: "project",
      kind: "instructions",
      path: join(directory, ".claude", "CLAUDE.md"),
      imports: true,
    });
  }
  items.push(...(await discoverSkills("claude", "project", at(".claude", "skills"), context)));
  items.push(...(await discoverMcpServers("claude", "project", at(".mcp.json"), context, mcpConfigs)));
  items.push(...(await discoverListedMarkdown("claude", "project", "command", at(".claude", "commands"), context)));
  items.push(...(await discoverListedMarkdown("claude", "project", "agent", at(".claude", "agents"), context)));
  items.push(...(await discoverClaudeSettings("project", at(".claude", "settings.json"), context)));
  items.push(...(await discoverClaudeSettings("project", at(".claude", "settings.local.json"), context)));
  await addText({ tool: "claude", scope: "user", kind: "instructions", path: inHome(".claude", "CLAUDE.md"), imports: true });
  items.push(...(await discoverSkills("claude", "user", inHome(".claude", "skills"), context)));
  items.push(...(await discoverListedMarkdown("claude", "user", "command", inHome(".claude", "commands"), context)));
  items.push(...(await discoverListedMarkdown("claude", "user", "agent", inHome(".claude", "agents"), context)));

  // Codex.
  items.push(...(await discoverSkills("codex", "project", at(".codex", "skills"), context)));
  items.push(...(await discoverListedMarkdown("codex", "project", "command", at(".codex", "prompts"), context)));
  await addText({ tool: "codex", scope: "user", kind: "instructions", path: inHome(".codex", "AGENTS.md") });
  items.push(...(await discoverSkills("codex", "user", inHome(".codex", "skills"), context)));
  items.push(...(await discoverListedMarkdown("codex", "user", "command", inHome(".codex", "prompts"), context)));

  // Cursor.
  for (const path of await listFilesRecursive(at(".cursor", "rules"), [".mdc", ".md"]).catch((error: unknown) => {
    context.diagnostics.push(`.cursor/rules could not be listed: ${error instanceof Error ? error.message : String(error)}`);
    return [] as string[];
  })) {
    await addText({ tool: "cursor", scope: "project", kind: "rule", path, dialect: "cursor", baseDirectory: workspacePath });
  }
  await addText({ tool: "cursor", scope: "project", kind: "instructions", path: at(".cursorrules") });
  items.push(...(await discoverMcpServers("cursor", "project", at(".cursor", "mcp.json"), context, mcpConfigs)));
  items.push(...(await discoverMcpServers("cursor", "user", inHome(".cursor", "mcp.json"), context, mcpConfigs)));

  // Windsurf.
  for (const path of await listFilesRecursive(at(".windsurf", "rules"), [".md"], { maxDepth: 0 }).catch(() => [] as string[])) {
    await addText({ tool: "windsurf", scope: "project", kind: "rule", path, dialect: "windsurf", baseDirectory: workspacePath });
  }
  await addText({ tool: "windsurf", scope: "project", kind: "instructions", path: at(".windsurfrules") });
  await addText({
    tool: "windsurf",
    scope: "user",
    kind: "instructions",
    path: inHome(".codeium", "windsurf", "memories", "global_rules.md"),
  });

  // Cline: `.clinerules` is a file or a folder of Markdown files.
  if (await isDirectory(at(".clinerules"))) {
    for (const path of await listFilesRecursive(at(".clinerules"), [".md", ".txt"], { maxDepth: 2 }).catch(() => [] as string[])) {
      await addText({ tool: "cline", scope: "project", kind: "instructions", path, name: displayPathFor(context, "project", path) });
    }
  } else {
    await addText({ tool: "cline", scope: "project", kind: "instructions", path: at(".clinerules") });
  }

  // GitHub Copilot.
  await addText({ tool: "copilot", scope: "project", kind: "instructions", path: at(".github", "copilot-instructions.md") });
  for (const path of await listFilesRecursive(at(".github", "instructions"), [".instructions.md"]).catch(() => [] as string[])) {
    await addText({ tool: "copilot", scope: "project", kind: "rule", path, dialect: "copilot", baseDirectory: workspacePath });
  }

  // Gemini CLI.
  for (const directory of ancestors) {
    await addText({ tool: "gemini", scope: "project", kind: "instructions", path: join(directory, "GEMINI.md"), imports: true });
  }
  await addText({ tool: "gemini", scope: "user", kind: "instructions", path: inHome(".gemini", "GEMINI.md"), imports: true });

  // OpenCode: `opencode.json(c)` MCP servers; agents and commands are listed only. The project
  // AGENTS.md OpenCode reads is Orvlet's own file and is not listed again.
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    items.push(...(await discoverOpenCodeMcpServers("project", at(name), context, mcpConfigs)));
  }
  for (const folder of ["agent", "agents"]) {
    items.push(...(await discoverListedMarkdown("opencode", "project", "agent", at(".opencode", folder), context)));
  }
  for (const folder of ["command", "commands"]) {
    items.push(...(await discoverListedMarkdown("opencode", "project", "command", at(".opencode", folder), context)));
  }
  const openCodeHome = (...segments: string[]) => inHome(".config", "opencode", ...segments);
  await addText({ tool: "opencode", scope: "user", kind: "instructions", path: openCodeHome("AGENTS.md") });
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    items.push(...(await discoverOpenCodeMcpServers("user", openCodeHome(name), context, mcpConfigs)));
  }
  for (const folder of ["agent", "agents"]) {
    items.push(...(await discoverListedMarkdown("opencode", "user", "agent", openCodeHome(folder), context)));
  }
  for (const folder of ["command", "commands"]) {
    items.push(...(await discoverListedMarkdown("opencode", "user", "command", openCodeHome(folder), context)));
  }

  // Orvlet names that win over inherited skills and MCP servers.
  const skillNames = new Map<string, string>();
  await readSkillNames(
    [
      inHome(".orvlet", "skills"),
      inHome(".agents", "skills"),
      ...ancestors.flatMap((directory) => [join(directory, ".orvlet", "skills"), join(directory, ".agents", "skills")]),
    ],
    skillNames,
    context,
  );
  const mcpServerNames = new Map<string, string>();
  await readMcpServerNames(
    [
      { path: inHome(".orvlet", "cli", "config.json"), key: "mcp.servers" },
      { path: at(".orvlet", "config.json"), key: "mcp.servers" },
      { path: inHome(".agents", "mcp.json"), key: "mcpServers" },
      { path: at(".agents", "mcp.json"), key: "mcpServers" },
    ],
    mcpServerNames,
    context,
  );

  return {
    items,
    native: { instructionTexts: nativeTexts, skillNames, mcpServerNames },
    diagnostics: context.diagnostics,
    mcpConfigs,
  };
}
