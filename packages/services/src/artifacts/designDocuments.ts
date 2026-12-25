import {
  prepareSceneExportSchema,
  parseEditableScene,
  sceneJson,
} from "@orvlet/shared/editable-scene";
// Design canvas starter files (specs/design-canvas.md): `<workspace>/design/prototype-<n>.html` or
// `<workspace>/design/deck-<n>.slides.md`, created exclusively inside the project.
import { copyFile, lstat, mkdir, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { basename, extname, isAbsolute, join, sep } from "node:path";
import type { DesignSystemScope, IArtifactService } from "./artifact.js";
import { createWorkspaceTextFileEditor } from "../file/workspaceTextFileEdit.js";
import {
  DESIGN_DRAFTS_FOLDER,
  DESIGN_FOLDER,
  designDocumentTemplate,
  nextDesignDocumentName,
  type DesignDocumentKind,
  prepareDesignImplementationSchema,
  designImplementationSelectionSchema,
} from "@orvlet/shared/design-canvas";
import { canonicalArtifactManifestJson } from "@orvlet/shared/artifacts";
import { createVisualArtifactFile } from "./visualArtifactFile.js";

const MAX_ATTEMPTS = 20;

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

export async function createDesignDocumentFile(
  workspacePath: unknown,
  kind: unknown,
): Promise<string> {
  if (kind !== "prototype" && kind !== "slides" && kind !== "scene")
    throw new Error("Unknown design document kind.");
  if (typeof workspacePath !== "string" || !isAbsolute(workspacePath)) {
    throw new Error("The design canvas needs a project folder.");
  }
  const rootInfo = await lstat(workspacePath).catch(() => null);
  if (!rootInfo?.isDirectory()) throw new Error(`The folder ${workspacePath} does not exist.`);
  const root = await realpath(workspacePath);
  const folder = join(root, DESIGN_FOLDER);
  const existing = await lstat(folder).catch(() => null);
  if (existing?.isSymbolicLink())
    throw new Error(`${folder} is a link; the design canvas only writes inside the project.`);
  await mkdir(folder, { recursive: true });
  const folderReal = await realpath(folder);
  if (!isInside(root, folderReal)) throw new Error("The design folder is outside the project.");
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const name = nextDesignDocumentName(kind as DesignDocumentKind, await readdir(folderReal));
    const path = join(folderReal, name);
    try {
      await writeFile(path, designDocumentTemplate(kind as DesignDocumentKind), {
        flag: "wx",
        mode: 0o644,
      });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Could not find a free file name in the design folder.");
}

/** Draft folder of a task: `<root>/design-drafts/<hash of the task id>/`, created on demand. */
function draftFolderPath(draftsRoot: string, taskId: string): string {
  return join(draftsRoot, DESIGN_DRAFTS_FOLDER, createHash("sha256").update(taskId).digest("hex").slice(0, 24));
}

async function checkedDraftFolder(draftsRoot: string, taskId: string, create: boolean): Promise<string> {
  if (create) await mkdir(draftsRoot, { recursive: true });
  const root = await realpath(draftsRoot);
  const folder = draftFolderPath(root, taskId);
  for (const part of [join(root, DESIGN_DRAFTS_FOLDER), folder]) {
    if (create) {
      await mkdir(part, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    if (!(await lstat(part).catch(() => null))?.isDirectory() || await realpath(part) !== part) {
      throw new Error("Only this task's draft folder can be used.");
    }
  }
  return folder;
}

async function checkedDraftSource(draftsRoot: string, taskId: string, path: string) {
  const workspaceRoot = await checkedDraftFolder(draftsRoot, taskId, false).catch(() => null);
  const info = workspaceRoot && path === join(workspaceRoot, basename(path))
    ? await lstat(path).catch(() => null)
    : null;
  if (!workspaceRoot || !info?.isFile() || info.nlink !== 1 || await realpath(path) !== path) {
    throw new Error("Only this task's drafts can be used.");
  }
  return { workspaceRoot, path };
}

/** Writes a starter file exclusively into a draft folder outside every project. */
export async function createDesignDraftFile(draftsRoot: string, taskId: string, kind: unknown): Promise<string> {
  if (kind !== "prototype" && kind !== "slides") throw new Error("Only prototypes and slide decks can start as drafts.");
  const folder = await checkedDraftFolder(draftsRoot, taskId, true);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const name = nextDesignDocumentName(kind, await readdir(folder));
    const path = join(folder, name);
    try {
      await writeFile(path, designDocumentTemplate(kind), { flag: "wx", mode: 0o644 });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Could not find a free file name in the draft folder.");
}

/** Copies a draft into `<workspace>/design/`, to its own name or the next free `-<n>` name; the draft is kept. */
export async function saveDesignDraftFile(
  draftsRoot: string,
  taskId: string,
  workspacePath: string,
  draftPath: string,
): Promise<string> {
  if (!isAbsolute(workspacePath)) throw new Error("The design canvas needs a project folder.");
  const { path: source } = await checkedDraftSource(draftsRoot, taskId, draftPath);
  const root = await realpath(workspacePath);
  const folder = join(root, DESIGN_FOLDER);
  const existing = await lstat(folder).catch(() => null);
  if (existing?.isSymbolicLink())
    throw new Error(`${folder} is a link; the design canvas only writes inside the project.`);
  await mkdir(folder, { recursive: true });
  const folderReal = await realpath(folder);
  if (!isInside(root, folderReal)) throw new Error("The design folder is outside the project.");
  const name = basename(source);
  const ext = name.endsWith(".slides.md") ? ".slides.md" : extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 0; n < 1000; n += 1) {
    const target = join(folderReal, n === 0 ? name : `${stem}-${n + 1}${ext}`);
    try {
      await copyFile(source, target, 1 /* COPYFILE_EXCL: never overwrite */);
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Could not find a free file name in the design folder.");
}

/** Whether the task belongs to the workspace (the Host's task index), keyed like the index. */
export type DesignTaskWorkspaceCheck = (params: {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}) => Promise<boolean>;

/**
 * Adds `createDesignDocument` to an artifact service: check that the folder is the task's own
 * workspace, create the starter file, then capture it.
 */
export function withDesignDocuments(
  service: IArtifactService,
  checkTaskWorkspace: DesignTaskWorkspaceCheck,
  /** Folder that holds `design-drafts/`; without it every document is created in the project. */
  draftsRoot?: () => string,
): IArtifactService {
  const editor = createWorkspaceTextFileEditor();
  const isTaskWorkspace: DesignTaskWorkspaceCheck = async ({ taskId, workspacePath, workspaceIdentity }) => {
    if (workspaceIdentity !== undefined && typeof workspaceIdentity !== "string") return false;
    const identity = workspaceIdentity?.trim();
    return checkTaskWorkspace({ taskId, workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) });
  };
  const prototype = async ({ taskId, workspacePath, workspaceIdentity, path }: DesignSystemScope & { path: string }) => {
    if (!draftsRoot || typeof taskId !== "string" || !taskId.trim() || typeof workspacePath !== "string" ||
        (workspaceIdentity !== undefined && typeof workspaceIdentity !== "string") ||
        typeof path !== "string" || !/^prototype-[1-9]\d*\.html$/u.test(basename(path))) {
      throw new Error("Choose this task's HTML draft.");
    }
    if (!(await isTaskWorkspace({ taskId, workspacePath, workspaceIdentity }))) {
      throw new Error("This task does not belong to that project.");
    }
    const artifacts = await service.listArtifacts({ taskId });
    if (!artifacts.some(entry => entry.path === path && entry.kind === "html")) {
      throw new Error("Choose a prototype captured by this task.");
    }
    return checkedDraftSource(draftsRoot(), taskId, path);
  };
  const snapshot = async (
    taskId: string,
    root: string,
    artifacts: Awaited<ReturnType<IArtifactService["listArtifacts"]>>,
    artifactId: string,
    versionHash: string,
    kind: "html" | "markdown" | "svg",
  ) => {
    const artifact = artifacts.find((entry) => entry.artifactId === artifactId);
    if (!artifact || artifact.kind !== kind || artifact.latestVersionHash !== versionHash) {
      throw new Error("The design or decision version changed. Choose it again.");
    }
    const path = await realpath(artifact.path);
    if (!isInside(root, path)) throw new Error("The design must belong to this project.");
    const content = await service.readVersion({ taskId, artifactId, versionHash });
    const files = content.files.map((file) => {
      const bytes = Buffer.from(file.dataBase64, "base64");
      return {
        path: file.path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        size: bytes.length,
      };
    });
    if (
      createHash("sha256")
        .update(canonicalArtifactManifestJson({ entry: content.entry, files }))
        .digest("hex") !== versionHash
    ) {
      throw new Error("The saved design version is unavailable.");
    }
    const directory = path.slice(0, path.lastIndexOf(sep));
    for (const file of files) {
      const actual = await realpath(join(directory, file.path));
      if (!isInside(directory, actual)) throw new Error("The design asset is outside its folder.");
      const info = await stat(actual);
      if (!info.isFile() || info.size !== file.size)
        throw new Error("The design or decision file changed. Choose it again.");
      const digest = createHash("sha256");
      let size = 0;
      for await (const bytes of createReadStream(actual)) {
        size += bytes.length;
        if (size > file.size) throw new Error("The design file grew. Choose it again.");
        digest.update(bytes);
      }
      if (size !== file.size || digest.digest("hex") !== file.sha256) {
        throw new Error("The design or decision file changed. Choose it again.");
      }
    }
    const entry = content.files.find((file) => file.path === content.entry);
    if (!entry) throw new Error("The saved design entry is unavailable.");
    return {
      artifactId,
      path,
      versionHash,
      entry: content.entry,
      files,
      entryText: Buffer.from(entry.dataBase64, "base64").toString("utf8"),
    };
  };
  return {
    ...service,
    prepareSceneExport: async (raw) => {
      const params = prepareSceneExportSchema.parse(raw);
      if (!(await isTaskWorkspace(params)))
        throw new Error("This task does not belong to that project.");
      const value = await snapshot(
        params.taskId,
        await realpath(params.workspacePath),
        await service.listArtifacts({ taskId: params.taskId }),
        params.artifactId,
        params.versionHash,
        "svg",
      );
      if (!value.path.endsWith(".scene.svg")) throw new Error("This is not an editable scene.");
      return { ...params, path: value.path, data: sceneJson(parseEditableScene(value.entryText)) };
    },
    prepareDesignImplementation: async (raw) => {
      const params = prepareDesignImplementationSchema.parse(raw);
      const { taskId, workspacePath, workspaceIdentity, remoteSessionId } = params;
      if (!(await isTaskWorkspace({ taskId, workspacePath, workspaceIdentity }))) {
        throw new Error("This task does not belong to that project.");
      }
      const root = await realpath(workspacePath);
      const artifacts = await service.listArtifacts({ taskId });
      const prototype = await snapshot(
        taskId,
        root,
        artifacts,
        params.artifactId,
        params.versionHash,
        "html",
      );
      const decision = await snapshot(
        taskId,
        root,
        artifacts,
        params.decisionArtifactId,
        params.decisionVersionHash,
        "markdown",
      );
      return designImplementationSelectionSchema.parse({
        taskId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        prototype,
        decision,
        frame: { id: params.device },
      });
    },
    readDesignDraft: async (params) => editor.read(await prototype(params)),
    writeDesignDraft: async (params) => {
      const { content, expectedSha256 } = params;
      if (typeof content !== "string" || typeof expectedSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(expectedSha256)) {
        throw new Error("A draft edit requires text and the previous digest.");
      }
      return editor.write({ ...await prototype(params), content, expectedSha256 });
    },
    saveDesignDraft: async ({ taskId, workspacePath, workspaceIdentity, path: draftPath }) => {
      if (!draftsRoot) throw new Error("This host keeps no design drafts.");
      if (typeof workspacePath !== "string" || typeof taskId !== "string" || typeof draftPath !== "string") {
        throw new Error("The design canvas needs a project folder.");
      }
      if (!(await isTaskWorkspace({ taskId, workspacePath, workspaceIdentity }))) {
        throw new Error("This task does not belong to that project.");
      }
      const path = await saveDesignDraftFile(draftsRoot(), taskId, workspacePath, draftPath);
      return { ...(await service.captureVersion({ taskId, path })), path };
    },
    createDesignDocument: async ({ taskId, workspacePath, workspaceIdentity, kind, location }) => {
      if (typeof workspacePath !== "string" || typeof taskId !== "string") {
        throw new Error("The design canvas needs a project folder.");
      }
      if (!(await isTaskWorkspace({ taskId, workspacePath, workspaceIdentity }))) {
        throw new Error("This task does not belong to that project.");
      }
      const path =
        location === "draft" && draftsRoot
          ? await createDesignDraftFile(draftsRoot(), taskId, kind)
          : await createDesignDocumentFile(workspacePath, kind);
      return { ...(await service.captureVersion({ taskId, path })), path };
    },
    // Row 1850: keep an inline chart or diagram as a versioned artifact in the task's own project.
    createVisualArtifact: async ({ taskId, workspacePath, workspaceIdentity, title, format, content }) => {
      if (typeof workspacePath !== "string" || typeof taskId !== "string") {
        throw new Error("Saving an artifact needs a project folder.");
      }
      if (!(await isTaskWorkspace({ taskId, workspacePath, workspaceIdentity }))) {
        throw new Error("This task does not belong to that project.");
      }
      const path = await createVisualArtifactFile({ workspacePath, title, format, content });
      return { ...(await service.captureVersion({ taskId, path })), path };
    },
  };
}
