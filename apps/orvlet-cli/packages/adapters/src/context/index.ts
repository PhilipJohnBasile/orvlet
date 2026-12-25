// ============================================================
// Node Context Source Adapter
// ============================================================

import { open, readFile, stat } from "node:fs/promises";
import { arch, homedir, release } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { formatLocalIsoDate } from "@orvlet/contracts";
import type {
  ContextSourceDiagnostic,
  ContextSourcePort,
  ContextSourceRequest,
  ContextSourceSnapshot,
  EnvInfo,
  NestedInstructionFile,
  NestedInstructionFilesRequest,
  PackageManager,
  ProjectContext,
  ProjectType,
  ResolvedUserInstructionSource,
  ResolvedUserInstructions,
  UserInstructionsOptions,
} from "@orvlet/contracts";
import { defaultHarnessEvolutionDir, loadActiveHarness } from "@orvlet/shared/harness-evolution-store-node";
import { resolveGitSnapshot } from "./git-snapshot.js";
import {
  DEFAULT_INSTRUCTION_PRIORITY_FILES,
  INSTRUCTION_FILE_MAX_BYTES,
  WORKSPACE_INSTRUCTIONS_TOTAL_MAX_BYTES,
  findInstructionFileChain,
  resolveNestedInstructionFiles,
} from "./instruction-files.js";

const DEFAULT_PRIORITY_FILES = [...DEFAULT_INSTRUCTION_PRIORITY_FILES];
const DEFAULT_MAX_BYTES = INSTRUCTION_FILE_MAX_BYTES;

export interface NodeContextSourceAdapterOptions {
  env?: NodeJS.ProcessEnv;
}

export class NodeContextSourceAdapter implements ContextSourcePort {
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: NodeContextSourceAdapterOptions = {}) {
    this.env = options.env ?? process.env;
  }

  async resolveContextSources(request: ContextSourceRequest): Promise<ContextSourceSnapshot> {
    const workingDirectory = resolve(request.workingDirectory);
    const diagnostics: ContextSourceDiagnostic[] = [];
    const projectRoot = await findProjectRoot(workingDirectory);

    const envInfo =
      request.envInfo ??
      (await this.detectEnvInfo(workingDirectory, request.effectiveShellDisplayName));
    const userInstructions = request.userInstructions
      ? await resolveUserInstructions(
          {
            ...request.userInstructions,
            workingDirectory: request.userInstructions.workingDirectory ?? workingDirectory,
            projectRoot: request.userInstructions.projectRoot ?? projectRoot ?? undefined,
          },
          diagnostics,
          this.env,
        )
      : undefined;
    const projectContext =
      request.projectContext ?? (projectRoot ? await detectProjectContext(projectRoot) : undefined);

    // The harness the user promoted after diff review (row 1596); fail-closed, never throws.
    const activeHarness = await loadActiveHarness(defaultHarnessEvolutionDir(this.env));

    return {
      workingDirectory,
      envInfo,
      currentDate: request.currentDate ?? formatLocalIsoDate(new Date()),
      userInstructions,
      projectContext,
      ...(activeHarness
        ? {
            promotedHarness: {
              text: activeHarness.text,
              runId: activeHarness.pointer.runId,
              candidateId: activeHarness.pointer.candidateId,
              sha256: activeHarness.pointer.appliedSha256,
            },
          }
        : {}),
      diagnostics,
    };
  }

  async resolveNestedInstructionFiles(
    request: NestedInstructionFilesRequest,
  ): Promise<NestedInstructionFile[]> {
    return resolveNestedInstructionFiles(request, findProjectRoot);
  }

  private async detectEnvInfo(
    workingDirectory: string,
    effectiveShellDisplayName?: string,
  ): Promise<EnvInfo> {
    const shellPath = this.env.SHELL ?? this.env.ComSpec ?? this.env.COMSPEC ?? "";
    const shell = effectiveShellDisplayName ?? (shellPath ? basename(shellPath) : "unknown");
    const gitSnapshot = await resolveGitSnapshot(workingDirectory);
    return {
      cwd: workingDirectory,
      platform: process.platform,
      shell,
      osVersion: `${process.platform} ${release()} ${arch()}`,
      nodeVersion: process.version,
      ...gitSnapshot,
    };
  }
}

/**
 * The workspace's AGENTS.md chain (`AGENTS.override.md` in place of `AGENTS.md` per folder), from
 * the repository root down to `workingDirectory`, outermost first; links out of the repository are
 * not followed. Used by Review changes for its review-rules sections (specs/change-review.md).
 */
export async function findWorkspaceInstructionFiles(
  workingDirectory: string,
): Promise<Array<{ filePath: string; fileName: string }>> {
  return await findInstructionFileChain(
    workingDirectory,
    await findProjectRoot(workingDirectory),
    [...DEFAULT_INSTRUCTION_PRIORITY_FILES],
  );
}

export function createNodeContextSourceAdapter(
  options: NodeContextSourceAdapterOptions = {},
): NodeContextSourceAdapter {
  return new NodeContextSourceAdapter(options);
}

async function resolveUserInstructions(
  options: UserInstructionsOptions,
  diagnostics: ContextSourceDiagnostic[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedUserInstructions | undefined> {
  const priorityFiles = options.priorityFiles ?? DEFAULT_PRIORITY_FILES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const projectRoot = options.projectRoot ?? (await findProjectRoot(options.workingDirectory));

  const defaultUserInstructionFile = await findDefaultUserInstructionFile(priorityFiles, env);
  // Every AGENTS.md from the repository root down to the working folder, outermost first.
  const workspaceInstructionFiles = await findInstructionFileChain(
    options.workingDirectory,
    projectRoot,
    priorityFiles,
  );
  const candidates = dedupeInstructionFileCandidates([
    defaultUserInstructionFile
      ? { ...defaultUserInstructionFile, scope: "user" as const }
      : undefined,
    ...workspaceInstructionFiles.map((file) => ({ ...file, scope: "workspace" as const })),
  ]);
  const sources: ResolvedUserInstructionSource[] = [];
  let workspaceBudget = WORKSPACE_INSTRUCTIONS_TOTAL_MAX_BYTES;

  for (const candidate of candidates) {
    const isWorkspace = candidate.scope === "workspace";
    if (isWorkspace && workspaceBudget <= 0) {
      diagnostics.push({
        code: "user_instructions_budget",
        message: "Workspace instructions exceed the total size limit; this file was not loaded",
        path: candidate.filePath,
      });
      // Named in the prompt instead of dropped silently (specs/instruction-controls.md).
      const size = await stat(candidate.filePath).then((info) => info.size).catch(() => undefined);
      if (size !== undefined) {
        sources.push({
          scope: candidate.scope,
          filePath: candidate.filePath,
          fileName: candidate.fileName,
          content: "",
          bytesRead: 0,
          sizeBytes: size,
          truncated: true,
          limitBytes: 0,
          notLoaded: true,
        });
      }
      continue;
    }
    const source = await readInstructionSource(
      candidate,
      isWorkspace ? Math.min(maxBytes, workspaceBudget) : maxBytes,
      diagnostics,
    );
    if (source) {
      if (isWorkspace) workspaceBudget -= source.bytesRead;
      sources.push(source);
    }
  }

  if (sources.length === 0) return undefined;

  return mergeInstructionSources(sources);
}

/**
 * Reads at most `maxBytes` bytes (never the whole file) and drops a multi-byte character the limit
 * cuts in two, so the text never ends in a replacement character or exceeds the limit.
 */
async function readFirstTextBytes(path: string, maxBytes: number): Promise<string> {
  const handle = await open(path, "r");
  let bytes: Buffer;
  try {
    const buffer = Buffer.alloc(Math.max(0, maxBytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    bytes = buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  return bytes.subarray(0, completeUtf8Length(bytes)).toString("utf8");
}

/** Length of `bytes` without a trailing incomplete UTF-8 sequence. */
function completeUtf8Length(bytes: Uint8Array): number {
  // Look back over at most three continuation bytes for the lead byte of the last character.
  for (let back = 1; back <= Math.min(4, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return needed > back ? bytes.length - back : bytes.length;
  }
  return bytes.length;
}

type InstructionFileCandidate = {
  filePath: string;
  fileName: string;
  scope: ResolvedUserInstructionSource["scope"];
};

function dedupeInstructionFileCandidates(
  candidates: Array<InstructionFileCandidate | undefined>,
): InstructionFileCandidate[] {
  const seen = new Set<string>();
  const deduped: InstructionFileCandidate[] = [];

  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = resolve(candidate.filePath);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(candidate);
  }

  return deduped;
}

async function readInstructionSource(
  candidate: InstructionFileCandidate,
  maxBytes: number,
  diagnostics: ContextSourceDiagnostic[],
): Promise<ResolvedUserInstructionSource | undefined> {
  try {
    const info = await stat(candidate.filePath);
    const bytesToRead = Math.min(info.size, maxBytes);
    const content = await readFirstTextBytes(candidate.filePath, bytesToRead);
    return {
      scope: candidate.scope,
      filePath: candidate.filePath,
      fileName: candidate.fileName,
      content,
      bytesRead: Buffer.byteLength(content),
      sizeBytes: info.size,
      truncated: info.size > maxBytes,
      ...(info.size > maxBytes ? { limitBytes: maxBytes } : {}),
    };
  } catch (error) {
    diagnostics.push({
      code: "user_instructions_read_failed",
      message: error instanceof Error ? error.message : "Failed to read user instructions",
      path: candidate.filePath,
    });
    return undefined;
  }
}

function mergeInstructionSources(
  sources: ResolvedUserInstructionSource[],
): ResolvedUserInstructions {
  const primary = sources.find((source) => source.scope === "workspace") ?? sources[0];
  const content = sources.map((source) => source.content).join("\n\n");

  return {
    filePath: primary.filePath,
    fileName: primary.fileName,
    content,
    bytesRead: sources.reduce((sum, source) => sum + source.bytesRead, 0),
    sizeBytes: sources.reduce((sum, source) => sum + source.sizeBytes, 0),
    truncated: sources.some((source) => source.truncated),
    sources,
  };
}

async function findDefaultUserInstructionFile(
  priorityFiles: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ filePath: string; fileName: string } | undefined> {
  // `~/.orvlet/AGENTS.override.md` takes the place of `~/.orvlet/AGENTS.md`
  // (specs/instruction-controls.md); other priority names are project-only.
  for (const fileName of priorityFiles) {
    if (fileName !== "AGENTS.md" && fileName !== "AGENTS.override.md") continue;
    const filePath = join(resolveUserHomeDir(env), ".orvlet", fileName);
    if (await isFile(filePath)) return { filePath, fileName };
  }

  return undefined;
}

function resolveUserHomeDir(env: NodeJS.ProcessEnv): string {
  const envHome = env.HOME?.trim();
  return envHome && envHome.length > 0 ? envHome : homedir();
}

async function detectProjectContext(projectRoot: string): Promise<ProjectContext> {
  let type: ProjectType = "unknown";
  let packageManager: PackageManager | undefined;
  let scripts: Record<string, string> | undefined;
  const buildFiles: string[] = [];

  const packageJsonPath = join(projectRoot, "package.json");
  if (await isFile(packageJsonPath)) {
    try {
      const pkg = JSON.parse(await readFile(packageJsonPath, "utf8")) as {
        scripts?: unknown;
      };
      type = "node";
      if (pkg.scripts && typeof pkg.scripts === "object") {
        scripts = pkg.scripts as Record<string, string>;
      }
    } catch {
      type = "node";
    }
  }

  if (type === "unknown") {
    const pythonIndicators = ["requirements.txt", "pyproject.toml", "setup.py", "Pipfile"];
    for (const file of pythonIndicators) {
      if (await isFile(join(projectRoot, file))) {
        type = "python";
        break;
      }
    }
  }

  if (type === "unknown" && (await isFile(join(projectRoot, "Cargo.toml")))) {
    type = "rust";
  }
  if (type === "unknown" && (await isFile(join(projectRoot, "go.mod")))) {
    type = "go";
  }
  if (type === "unknown") {
    for (const file of ["pom.xml", "build.gradle", "build.gradle.kts"]) {
      if (await isFile(join(projectRoot, file))) {
        type = "java";
        break;
      }
    }
  }

  if (await isFile(join(projectRoot, "pnpm-lock.yaml"))) {
    packageManager = "pnpm";
  } else if (await isFile(join(projectRoot, "yarn.lock"))) {
    packageManager = "yarn";
  } else if (await isFile(join(projectRoot, "bun.lockb"))) {
    packageManager = "bun";
  } else if (await isFile(join(projectRoot, "package-lock.json"))) {
    packageManager = "npm";
  }

  for (const file of ["Makefile", "docker-compose.yml", "docker-compose.yaml", "Dockerfile"]) {
    if (await isFile(join(projectRoot, file))) {
      buildFiles.push(file);
    }
  }

  return {
    type,
    packageManager,
    scripts,
    buildFiles: buildFiles.length > 0 ? buildFiles : undefined,
  };
}

async function findProjectRoot(startDir: string): Promise<string | null> {
  let current = resolve(startDir);

  while (current !== dirname(current)) {
    if (await hasGitMarker(current)) return current;
    current = dirname(current);
  }

  return null;
}

async function hasGitMarker(directory: string): Promise<boolean> {
  try {
    await stat(join(directory, ".git"));
    return true;
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile();
  } catch {
    return false;
  }
}
