// Workspace validation, file loading and run environment construction for project environments.
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  getEnvironmentWorkspaceKey,
  isRemoteWorkspaceIdentity,
  PROJECT_ENVIRONMENT_FILE_RELATIVE_PATH,
  ORVLET_TOOL_ENV_PASSTHROUGH_ENV_KEY,
  readOrvletToolEnvPassthroughEnv,
  type EnvironmentRunKind,
  type EnvironmentWorkspaceRef,
  type ProjectEnvironmentDefinition,
  type ProjectEnvironmentFileState,
} from "@orvlet/shared";
import {
  credentialKeyForEnvironmentSecret,
  hashEnvironmentFileContent,
  MAX_ENVIRONMENT_FILE_BYTES,
  parseEnvironmentFile,
} from "./environmentFile.js";

export class EnvironmentRequestError extends Error {}

export interface LocalProject {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  root: string;
}

export async function assertDirectory(path: string, label: string): Promise<string> {
  if (typeof path !== "string" || !isAbsolute(path)) {
    throw new EnvironmentRequestError(`${label} must be an absolute path.`);
  }
  const root = resolve(path);
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) {
    throw new EnvironmentRequestError(`${label} is not a folder: ${root}`);
  }
  return root;
}

/** Validates that the reference names a local project folder owned by this Host. */
export async function resolveLocalProject(ref: EnvironmentWorkspaceRef): Promise<LocalProject> {
  if (!ref || typeof ref.workspacePath !== "string") {
    throw new EnvironmentRequestError("A project folder is required.");
  }
  const identity = ref.workspaceIdentity?.trim();
  if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity))) {
    throw new EnvironmentRequestError(
      "Project environments are available for local projects only.",
    );
  }
  const root = await assertDirectory(ref.workspacePath, "The project folder");
  return {
    workspaceKey: getEnvironmentWorkspaceKey(ref),
    workspacePath: ref.workspacePath,
    ...(identity ? { workspaceIdentity: identity } : {}),
    root,
  };
}

export function environmentFilePath(root: string): string {
  return join(root, ...PROJECT_ENVIRONMENT_FILE_RELATIVE_PATH.split("/"));
}

export async function loadEnvironmentFile(root: string): Promise<ProjectEnvironmentFileState> {
  const filePath = environmentFilePath(root);
  let content: string;
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      return { status: "invalid", filePath, contentHash: "", issues: ["The path is not a file."] };
    }
    if (info.size > MAX_ENVIRONMENT_FILE_BYTES) {
      return {
        status: "invalid",
        filePath,
        contentHash: "",
        issues: [`The file is larger than ${MAX_ENVIRONMENT_FILE_BYTES} bytes.`],
      };
    }
    content = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as { code?: unknown })?.code === "ENOENT") return { status: "missing", filePath };
    return {
      status: "invalid",
      filePath,
      contentHash: "",
      issues: [`The file could not be read: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  const contentHash = hashEnvironmentFileContent(content);
  const parsed = parseEnvironmentFile(content);
  return parsed.ok
    ? { status: "ok", filePath, contentHash, definition: parsed.definition }
    : { status: "invalid", filePath, contentHash, issues: parsed.issues };
}

/** Resolves a project-relative cwd and refuses paths outside the root. */
export function resolveInsideRoot(root: string, relativeCwd: string | undefined): string {
  if (!relativeCwd) return root;
  const target = resolve(root, relativeCwd);
  const rel = relative(root, target);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new EnvironmentRequestError("The working directory must be inside the project.");
  }
  return target;
}

export interface SecretReader {
  load(key: string): Promise<string | null>;
}

export async function findMissingSecrets(
  definition: ProjectEnvironmentDefinition,
  secrets: SecretReader | undefined,
): Promise<string[]> {
  const names = [...new Set(Object.values(definition.secrets))];
  const missing: string[] = [];
  for (const name of names) {
    const value = secrets ? await secrets.load(credentialKeyForEnvironmentSecret(name)).catch(() => null) : null;
    if (value === null || value === undefined) missing.push(name);
  }
  return missing;
}

export interface BuildRunEnvInput {
  kind: EnvironmentRunKind;
  projectRoot: string;
  definition: ProjectEnvironmentDefinition | null;
  secrets?: SecretReader;
  worktreePath?: string;
  baseEnv?: NodeJS.ProcessEnv;
}

/** Host runtime env + restored proxy/CA passthrough + [env] + secrets + ORVLET_* run context. */
export async function buildRunEnv(input: BuildRunEnvInput): Promise<NodeJS.ProcessEnv> {
  const base = input.baseEnv ?? process.env;
  const env: NodeJS.ProcessEnv = { ...base, ...readOrvletToolEnvPassthroughEnv(base) };
  delete env[ORVLET_TOOL_ENV_PASSTHROUGH_ENV_KEY];
  if (input.definition) {
    Object.assign(env, input.definition.env);
    for (const [variable, credentialName] of Object.entries(input.definition.secrets)) {
      const value = input.secrets
        ? await input.secrets.load(credentialKeyForEnvironmentSecret(credentialName)).catch(() => null)
        : null;
      if (typeof value === "string") env[variable] = value;
    }
  }
  env.BROWSER = "none";
  env.ORVLET_PROJECT_PATH = input.projectRoot;
  env.ORVLET_RUN_KIND = input.kind;
  if (input.worktreePath) {
    env.ORVLET_WORKTREE_PATH = input.worktreePath;
    env.ORVLET_SOURCE_WORKSPACE_PATH = input.projectRoot;
  }
  return env;
}
