import {
  PROJECT_MEMORY_REVIEW_UNAVAILABLE_ERROR_CODE,
  type IMemoryService,
  type ProjectMemoryFileSummary,
  type ProjectMemoryWorkspaceSummary,
} from "./memory.js";
import type { IOrvletAgentService } from "#src/orvlet-agent/orvletAgent.js";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { readProjectMemoryFileFromStableHandle } from "#src/memory/projectMemoryStableRead.js";
import { getOrvletDataRootDir } from "#src/paths.js";
import type { MemoryReorganizeHost } from "#src/memory/memoryReorganizeService.js";
import type { ReviewFeedbackMemoryHost } from "#src/memory/reviewFeedbackMemory.js";

const PROJECT_MEMORY_INDEX_FILE_NAME = "MEMORY.md";
const PROJECT_MEMORY_DIRECTORY_NAME = "memory";
const PROJECT_KEY_SUFFIX_PATTERN = /^(.*)-[a-f0-9]{16}$/i;

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function getProjectMemoriesRoot(): string {
  return join(getOrvletDataRootDir(), "cli", "memories", "projects");
}

function isValidPathSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    basename(value) === value &&
    !value.includes("/") &&
    !value.includes("\\")
  );
}

function isProjectMemoryFileName(fileName: string): boolean {
  return (
    fileName === PROJECT_MEMORY_INDEX_FILE_NAME ||
    (fileName.endsWith(".md") && fileName !== PROJECT_MEMORY_INDEX_FILE_NAME)
  );
}

function resolveWorkspaceLabel(workspaceId: string): string {
  const slug = PROJECT_KEY_SUFFIX_PATTERN.exec(workspaceId)?.[1];
  return slug?.trim() || workspaceId;
}

async function isPlainDirectory(path: string): Promise<boolean> {
  try {
    const metadata = await lstat(path);
    return metadata.isDirectory() && !metadata.isSymbolicLink();
  } catch (error) {
    if (isNotFoundError(error)) {
      return false;
    }
    throw error;
  }
}

async function requirePlainDirectory(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error(`Project Memory directory is not a regular directory: ${path}`);
  }
}

async function requireProjectMemoriesRoot(): Promise<string> {
  const projectsRoot = getProjectMemoriesRoot();
  // Only the test workspace At the child’s list, projectsRoot symlink will give list/read Follow out to the local data directory.
  await requirePlainDirectory(projectsRoot);
  return projectsRoot;
}

async function requireExactProjectMemoryFile(
  memoryRoot: string,
  fileName: string,
): Promise<string> {
  const memoryEntries = await readdir(memoryRoot, { withFileTypes: true });
  const fileEntry = memoryEntries.find((entry) => entry.name === fileName);
  const requestedFilePath = join(memoryRoot, fileName);
  if (!fileEntry) {
    // The document does not exist when the original continues to be transmitted ENOENT; Only the size of the name can be rejected to read.
    await lstat(requestedFilePath);
    throw new Error(`Project Memory file name does not match exactly: ${fileName}`);
  }
  if (!fileEntry.isFile() || fileEntry.isSymbolicLink()) {
    throw new Error(`Project Memory file is not a regular file: ${fileName}`);
  }
  return requestedFilePath;
}

async function assertContainedProjectMemoryPath(
  projectsRoot: string,
  targetPath: string,
): Promise<void> {
  const projectsRootRealPath = await realpath(projectsRoot);
  const targetRealPath = await realpath(targetPath);
  const relativePath = relative(projectsRootRealPath, targetRealPath);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new Error(`Project Memory path is outside the local profile: ${targetPath}`);
  }
}

function compareProjectMemoryFiles(
  left: ProjectMemoryFileSummary,
  right: ProjectMemoryFileSummary,
): number {
  if (left.kind !== right.kind) {
    return left.kind === "index" ? -1 : 1;
  }
  return left.name.localeCompare(right.name, "en");
}

/** `<slug>-<16 hex>`: the folder ids the viewer lists and the management agent accepts. */
const PROJECT_MEMORY_FOLDER_ID_PATTERN = /^[a-z0-9._-]{1,48}-[a-f0-9]{16}$/u;

type MemoryReviewAgent = Pick<IOrvletAgentService, "reviewProjectMemory" | "reviseProjectMemory">;

function reviewFolderId(workspaceId: string): string {
  if (!isValidPathSegment(workspaceId) || !PROJECT_MEMORY_FOLDER_ID_PATTERN.test(workspaceId)) {
    throw new Error("Invalid Project Memory path");
  }
  return workspaceId;
}

function reviewUnavailable(): Error {
  return Object.assign(new Error("Memory review is available for memories on this Mac."), {
    code: PROJECT_MEMORY_REVIEW_UNAVAILABLE_ERROR_CODE,
  });
}

/**
 * The Settings memory viewer reads the folder itself (read-only); review and revisions go to the
 * CLI's management agent, the owner of the memory store (specs/memory-review-corrections.md).
 */
export function createMemoryService(
  dependencies: { reviewAgent?: MemoryReviewAgent; reorganize?: MemoryReorganizeHost; reviewFeedback?: ReviewFeedbackMemoryHost } = {},
): IMemoryService {
  const reorganize = (): MemoryReorganizeHost => {
    if (!dependencies.reorganize) throw reviewUnavailable();
    return dependencies.reorganize;
  };
  async function listProjectMemories(): Promise<ProjectMemoryWorkspaceSummary[]> {
    let projectsRoot: string;
    let projectEntries;
    try {
      projectsRoot = await requireProjectMemoriesRoot();
      projectEntries = await readdir(projectsRoot, { withFileTypes: true });
    } catch (error) {
      if (isNotFoundError(error)) {
        return [];
      }
      throw error;
    }

    const workspaces: ProjectMemoryWorkspaceSummary[] = [];
    for (const projectEntry of projectEntries) {
      if (!projectEntry.isDirectory() || projectEntry.isSymbolicLink()) {
        continue;
      }

      const workspaceId = projectEntry.name;
      const workspaceRoot = join(projectsRoot, workspaceId);
      const memoryRoot = join(workspaceRoot, PROJECT_MEMORY_DIRECTORY_NAME);
      if (!(await isPlainDirectory(workspaceRoot)) || !(await isPlainDirectory(memoryRoot))) {
        continue;
      }

      let memoryEntries;
      try {
        memoryEntries = await readdir(memoryRoot, { withFileTypes: true });
      } catch (error) {
        // After checking the directory Memory Agent It is still possible to delete the directory; catalog The picture just jumped away workspace.
        if (isNotFoundError(error)) {
          continue;
        }
        throw error;
      }
      const files: ProjectMemoryFileSummary[] = [];
      for (const memoryEntry of memoryEntries) {
        if (
          !memoryEntry.isFile() ||
          memoryEntry.isSymbolicLink() ||
          !isProjectMemoryFileName(memoryEntry.name)
        ) {
          continue;
        }

        const filePath = join(memoryRoot, memoryEntry.name);
        let fileMetadata;
        try {
          fileMetadata = await lstat(filePath);
        } catch (error) {
          // readdir Post-factal documents may be sent and deleted; it no longer belongs to this read-only snapshot.
          if (isNotFoundError(error)) {
            continue;
          }
          throw error;
        }
        if (!fileMetadata.isFile() || fileMetadata.isSymbolicLink()) {
          continue;
        }
        files.push({
          name: memoryEntry.name,
          path: filePath,
          kind: memoryEntry.name === PROJECT_MEMORY_INDEX_FILE_NAME ? "index" : "item",
          size: fileMetadata.size,
          updatedAt: fileMetadata.mtimeMs,
        });
      }

      if (files.length === 0) {
        continue;
      }

      files.sort(compareProjectMemoryFiles);
      workspaces.push({
        id: workspaceId,
        label: resolveWorkspaceLabel(workspaceId),
        updatedAt: Math.max(...files.map((file) => file.updatedAt)),
        files,
      });
    }

    workspaces.sort(
      (left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id, "en"),
    );
    return workspaces;
  }

  async function readProjectMemoryFile(params: {
    workspaceId: string;
    fileName: string;
  }): Promise<{ content: string; updatedAt: number }> {
    if (
      !isValidPathSegment(params.workspaceId) ||
      !isValidPathSegment(params.fileName) ||
      !isProjectMemoryFileName(params.fileName)
    ) {
      throw new Error("Invalid Project Memory path");
    }

    const projectsRoot = await requireProjectMemoriesRoot();
    const workspaceRoot = join(projectsRoot, params.workspaceId);
    const memoryRoot = join(workspaceRoot, PROJECT_MEMORY_DIRECTORY_NAME);
    await requirePlainDirectory(workspaceRoot);
    await requirePlainDirectory(memoryRoot);

    // Small writing non-sensitive file system will enable the request name to make different size writing disks file, to circumvent catalog The white list.
    const filePath = await requireExactProjectMemoryFile(memoryRoot, params.fileName);
    return readProjectMemoryFileFromStableHandle({
      fileName: params.fileName,
      filePath,
      validatePath: async () => {
        await requireProjectMemoriesRoot();
        await requirePlainDirectory(workspaceRoot);
        await requirePlainDirectory(memoryRoot);
        await requireExactProjectMemoryFile(memoryRoot, params.fileName);
        await assertContainedProjectMemoryPath(projectsRoot, filePath);
      },
    });
  }

  return {
    listProjectMemories,
    readProjectMemoryFile,
    async reviewProjectMemory(params) {
      const agent = dependencies.reviewAgent;
      if (!agent?.reviewProjectMemory) throw reviewUnavailable();
      return agent.reviewProjectMemory({ folderId: reviewFolderId(params.workspaceId) });
    },
    async reviseProjectMemory(params) {
      const agent = dependencies.reviewAgent;
      if (!agent?.reviseProjectMemory) throw reviewUnavailable();
      return agent.reviseProjectMemory({ folderId: reviewFolderId(params.workspaceId), revision: params.revision });
    },
    async previewReviewFeedback(params) {
      if (!dependencies.reviewFeedback) throw reviewUnavailable();
      return await dependencies.reviewFeedback.preview(params);
    },
    async saveReviewFeedback(params) {
      if (!dependencies.reviewFeedback) throw reviewUnavailable();
      return await dependencies.reviewFeedback.save(params);
    },
    listReorganizeTasks: async (params) => reorganize().listReorganizeTasks(params),
    startMemoryReorganize: async (params) => reorganize().startMemoryReorganize(params),
    getMemoryReorganize: async (params) => reorganize().getMemoryReorganize(params),
    cancelMemoryReorganize: async (params) => reorganize().cancelMemoryReorganize(params),
    acceptMemoryReorganize: async (params) => reorganize().acceptMemoryReorganize(params),
    discardMemoryReorganize: async (params) => reorganize().discardMemoryReorganize(params),
  };
}
