// Local Host implementation of project instructions and pinned knowledge (specs/project-knowledge.md).
import { createHash } from "node:crypto";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AGENTS_MD_MAX_BYTES,
  composeProjectKnowledge,
  isRemoteWorkspaceIdentity,
  PROJECT_KNOWLEDGE_MAX_FILE_BYTES,
  PROJECT_KNOWLEDGE_MAX_PINS,
  PROJECT_KNOWLEDGE_TITLE,
  type PinnedKnowledgeSource,
  type ProjectKnowledgeView,
  type ProjectKnowledgeWorkspaceRef,
} from "@orvlet/shared";
import { scanForPromptInjection } from "@orvlet/shared/config-inheritance";
import { atomicWriteText } from "#src/fs/atomicFileUtils.js";
import type { WorkspaceInstructionContributor } from "#src/workspace-instructions/workspaceInstructions.js";
import type { IProjectKnowledgeService } from "./projectKnowledge.js";
import {
  AlwaysInstructionsRequestError,
  createAlwaysInstructionsAccess,
  type AlwaysInstructionsOptions,
} from "./alwaysInstructions.js";
import {
  createProjectKnowledgeStore,
  ProjectKnowledgeStoreError,
  type ProjectKnowledgeStore,
} from "./projectKnowledgeStore.js";

export const PROJECT_KNOWLEDGE_CONTRIBUTOR_ID = "project-knowledge";
const LOCAL_ONLY = "Instructions & knowledge is available for local projects only.";

export class ProjectKnowledgeRequestError extends Error {}

interface LocalProject {
  workspaceKey: string;
  root: string;
}

function isRemote(identity: string | undefined): boolean {
  return Boolean(identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)));
}

async function resolveProject(ref: ProjectKnowledgeWorkspaceRef): Promise<LocalProject> {
  if (!ref || typeof ref.workspacePath !== "string" || !isAbsolute(ref.workspacePath)) {
    throw new ProjectKnowledgeRequestError("A project folder is required.");
  }
  const identity = ref.workspaceIdentity?.trim();
  if (isRemote(identity)) throw new ProjectKnowledgeRequestError(LOCAL_ONLY);
  const root = resolve(ref.workspacePath);
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) throw new ProjectKnowledgeRequestError(`The project folder does not exist: ${root}`);
  return { workspaceKey: identity || ref.workspacePath, root };
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" ? false : !rel.startsWith("..") && !isAbsolute(rel);
}

/** Normalizes a user-supplied pin to a project-relative "/" path; throws when it cannot be pinned. */
async function normalizePin(root: string, input: string): Promise<string> {
  const trimmed = typeof input === "string" ? input.trim() : "";
  if (!trimmed) throw new ProjectKnowledgeRequestError("A file path is required.");
  const absolute = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed);
  if (!isInside(root, absolute)) {
    throw new ProjectKnowledgeRequestError(`${trimmed} is outside the project.`);
  }
  const [realRoot, realTarget] = await Promise.all([
    realpath(root),
    realpath(absolute).catch(() => null),
  ]);
  if (!realTarget) throw new ProjectKnowledgeRequestError(`${trimmed} does not exist.`);
  if (!isInside(realRoot, realTarget)) {
    throw new ProjectKnowledgeRequestError(`${trimmed} links to a file outside the project.`);
  }
  const info = await stat(realTarget);
  if (!info.isFile()) throw new ProjectKnowledgeRequestError(`${trimmed} is not a file.`);
  return relative(root, absolute).split(sep).join("/");
}

async function readPinnedSource(root: string, path: string): Promise<PinnedKnowledgeSource> {
  const absolute = resolve(root, path);
  if (!isInside(root, absolute)) return { path, status: "outside-project" };
  const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(absolute).catch(() => null)]);
  if (!realTarget) return { path, status: "missing" };
  if (!isInside(realRoot, realTarget)) return { path, status: "outside-project" };
  const info = await stat(realTarget).catch(() => null);
  if (!info?.isFile()) return { path, status: "missing" };
  if (info.size > PROJECT_KNOWLEDGE_MAX_FILE_BYTES) return { path, status: "too-large" };
  const bytes = await readFile(realTarget);
  if (bytes.subarray(0, 8192).includes(0)) return { path, status: "not-text" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { path, status: "not-text" };
  }
  const findings = scanForPromptInjection(text);
  if (findings.length > 0) {
    return { path, status: "blocked", reasons: findings.map((finding) => finding.label) };
  }
  return { path, text };
}

async function readAgentsMd(root: string): Promise<ProjectKnowledgeView["agentsMd"]> {
  const path = join(root, "AGENTS.md");
  const handle = await open(path, "r").catch((error: unknown) => {
    if ((error as { code?: unknown })?.code === "ENOENT") return null;
    throw error;
  });
  if (!handle) return { path, exists: false, text: "", sha256: null };
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ProjectKnowledgeRequestError("AGENTS.md is not a file.");
    const bytes = await handle.readFile();
    const hash = sha256(bytes);
    if (bytes.length > AGENTS_MD_MAX_BYTES) {
      return { path, exists: true, text: "", sha256: hash, tooLarge: true };
    }
    return { path, exists: true, text: bytes.toString("utf8"), sha256: hash };
  } finally {
    await handle.close();
  }
}

export interface CreateProjectKnowledgeServiceOptions {
  store?: ProjectKnowledgeStore;
  /** Instructions applied every turn (specs/personalization.md). */
  alwaysInstructions?: AlwaysInstructionsOptions;
}

export type ProjectKnowledgeServiceImpl = IProjectKnowledgeService & {
  /** Text for the workspace instructions hook, or undefined when nothing is pinned or readable. */
  composeForAgent(ref: ProjectKnowledgeWorkspaceRef): Promise<string | undefined>;
};

export function createProjectKnowledgeService(
  options: CreateProjectKnowledgeServiceOptions = {},
): ProjectKnowledgeServiceImpl {
  const store = options.store ?? createProjectKnowledgeStore();
  const alwaysInstructions = createAlwaysInstructionsAccess(options.alwaysInstructions);

  async function loadPins(project: LocalProject): Promise<{ pins: string[]; storeError?: string }> {
    try {
      return { pins: await store.getPins(project.workspaceKey) };
    } catch (error) {
      if (error instanceof ProjectKnowledgeStoreError) return { pins: [], storeError: error.message };
      throw error;
    }
  }

  async function compose(project: LocalProject, pins: readonly string[]) {
    const sources = await Promise.all(pins.map((path) => readPinnedSource(project.root, path)));
    return composeProjectKnowledge(sources);
  }

  async function view(project: LocalProject): Promise<ProjectKnowledgeView> {
    const [agentsMd, loaded] = await Promise.all([readAgentsMd(project.root), loadPins(project)]);
    const composition = await compose(project, loaded.pins);
    return {
      workspaceKey: project.workspaceKey,
      root: project.root,
      agentsMd,
      pinnedPaths: loaded.pins,
      entries: composition.entries,
      totalChars: composition.totalChars,
      budgetChars: composition.budgetChars,
      ...(loaded.storeError ? { storeError: loaded.storeError } : {}),
    };
  }

  return {
    async getProjectKnowledge(ref) {
      return view(await resolveProject(ref));
    },

    async saveAgentsMd(request) {
      const project = await resolveProject(request);
      if (typeof request.text !== "string") throw new ProjectKnowledgeRequestError("The text is missing.");
      if (Buffer.byteLength(request.text, "utf8") > AGENTS_MD_MAX_BYTES) {
        throw new ProjectKnowledgeRequestError("AGENTS.md can be at most 256 KiB.");
      }
      const current = await readAgentsMd(project.root);
      if ((current.sha256 ?? null) !== (request.expectedSha256 ?? null)) {
        throw new ProjectKnowledgeRequestError(
          "AGENTS.md changed on disk since it was opened. Reload to see the new content.",
        );
      }
      await atomicWriteText(current.path, request.text, { useFileLock: false });
      return view(project);
    },

    async setPinnedPaths(request) {
      const project = await resolveProject(request);
      if (!Array.isArray(request.pinnedPaths)) throw new ProjectKnowledgeRequestError("The pin list is missing.");
      if (request.pinnedPaths.length > PROJECT_KNOWLEDGE_MAX_PINS) {
        throw new ProjectKnowledgeRequestError(`At most ${PROJECT_KNOWLEDGE_MAX_PINS} files can be pinned.`);
      }
      const previous = new Set((await loadPins(project)).pins);
      const normalized: string[] = [];
      for (const input of request.pinnedPaths) {
        // A pin that already exists may have gone missing since; keeping or reordering it is allowed.
        const path = previous.has(input) ? input : await normalizePin(project.root, input);
        if (normalized.includes(path)) throw new ProjectKnowledgeRequestError(`${path} is already pinned.`);
        normalized.push(path);
      }
      try {
        await store.setPins(project.workspaceKey, normalized);
      } catch (error) {
        if (error instanceof ProjectKnowledgeStoreError) throw new ProjectKnowledgeRequestError(error.message);
        throw error;
      }
      return view(project);
    },

    async getAlwaysInstructions(ref) {
      return alwaysInstructions.getAlwaysInstructions(ref ?? {});
    },

    async saveAlwaysInstructions(request) {
      try {
        return await alwaysInstructions.saveAlwaysInstructions(request);
      } catch (error) {
        if (error instanceof AlwaysInstructionsRequestError) throw new ProjectKnowledgeRequestError(error.message);
        throw error;
      }
    },

    async composeForAgent(ref) {
      if (isRemote(ref.workspaceIdentity?.trim())) return undefined;
      const project = await resolveProject(ref);
      const loaded = await loadPins(project);
      if (loaded.storeError || loaded.pins.length === 0) return undefined;
      return (await compose(project, loaded.pins)).text;
    },
  };
}

/** Pinned knowledge for the workspace instructions hook; remote scopes get nothing. */
export function createProjectKnowledgeWorkspaceInstructionContributor(
  service: Pick<ProjectKnowledgeServiceImpl, "composeForAgent">,
): WorkspaceInstructionContributor {
  return {
    id: PROJECT_KNOWLEDGE_CONTRIBUTOR_ID,
    title: PROJECT_KNOWLEDGE_TITLE,
    async contribute(scope) {
      if (scope.remoteSessionId) return undefined;
      const identity = scope.workspaceIdentity?.trim();
      if (isRemote(identity)) return undefined;
      return service.composeForAgent({
        workspacePath: scope.workspacePath,
        ...(identity ? { workspaceIdentity: identity } : {}),
      });
    },
  };
}
