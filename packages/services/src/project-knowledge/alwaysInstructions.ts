// Instructions applied every turn (specs/personalization.md): the Local Host reads and writes the
// user's and a local project's file for the editors and reports whether each will be applied. The
// agent runtime reads the same files itself every turn.
import { createHash } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import {
  ALWAYS_INSTRUCTIONS_MAX_CHARS,
  ALWAYS_INSTRUCTIONS_PROJECT_PATH_SEGMENTS,
  ALWAYS_INSTRUCTIONS_READ_MAX_BYTES,
  ALWAYS_INSTRUCTIONS_USER_PATH_SEGMENTS,
  normalizeAlwaysInstructionsText,
  type AlwaysInstructionsFileView,
  type AlwaysInstructionsView,
  type SaveAlwaysInstructionsRequest,
} from "@orvlet/shared/always-instructions";
import { folderTrustKey, isFolderTrustedForAutomation } from "@orvlet/shared/folder-trust";
import { atomicWriteText } from "#src/fs/atomicFileUtils.js";
import { readFolderTrustFile, resolveFolderTrustPath } from "#src/system/folderTrustSettings.js";

/** Largest text the editors save; the runtime uses at most the first 4,000 characters. */
const MAX_SAVED_CHARS = ALWAYS_INSTRUCTIONS_MAX_CHARS * 4;

export class AlwaysInstructionsRequestError extends Error {}

export interface AlwaysInstructionsOptions {
  /** Home of the user whose `~/.orvlet` holds the file; defaults to `$HOME`. */
  homeDir?: () => string;
  /** Folder trust file; defaults to `~/.orvlet/cli/folder-trust.json`. */
  folderTrustPath?: () => string;
}

function sha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

async function readFileView(path: string): Promise<AlwaysInstructionsFileView> {
  const handle = await open(path, "r").catch((error: unknown) => {
    if ((error as { code?: unknown })?.code === "ENOENT") return null;
    throw error;
  });
  if (!handle) return { path, exists: false, text: "", sha256: null };
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new AlwaysInstructionsRequestError(`${path} is not a file.`);
    const buffer = Buffer.alloc(Math.min(info.size, ALWAYS_INSTRUCTIONS_READ_MAX_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, bytesRead);
    return { path, exists: true, text: bytes.toString("utf8"), sha256: sha256(bytes) };
  } finally {
    await handle.close();
  }
}

function isRemote(identity: string | undefined): boolean {
  return Boolean(identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)));
}

export function createAlwaysInstructionsAccess(options: AlwaysInstructionsOptions = {}) {
  const home = options.homeDir ?? (() => process.env.HOME?.trim() || homedir());
  const trustPath = options.folderTrustPath ?? (() => resolveFolderTrustPath());
  const userPath = (): string => join(home(), ...ALWAYS_INSTRUCTIONS_USER_PATH_SEGMENTS);

  function projectRoot(ref: { workspacePath?: string; workspaceIdentity?: string }): string | undefined {
    if (!ref.workspacePath || !isAbsolute(ref.workspacePath)) return undefined;
    if (isRemote(ref.workspaceIdentity?.trim())) return undefined;
    return resolve(ref.workspacePath);
  }

  async function view(ref: { workspacePath?: string; workspaceIdentity?: string }): Promise<AlwaysInstructionsView> {
    const user = await readFileView(userPath());
    const root = projectRoot(ref);
    const result: AlwaysInstructionsView = {
      user: { ...user, applied: normalizeAlwaysInstructionsText(user.text) !== undefined },
    };
    if (!root) return result;
    const project = await readFileView(join(root, ...ALWAYS_INSTRUCTIONS_PROJECT_PATH_SEGMENTS));
    const hasText = normalizeAlwaysInstructionsText(project.text) !== undefined;
    let trusted = false;
    if (hasText) {
      const loaded = await readFolderTrustFile(trustPath());
      trusted = isFolderTrustedForAutomation({
        file: loaded.file,
        readError: Boolean(loaded.error),
        key: folderTrustKey({ workspacePath: ref.workspacePath!, workspaceIdentity: ref.workspaceIdentity }),
      });
    }
    result.project = {
      ...project,
      applied: hasText && trusted,
      ...(hasText && !trusted ? { skippedReason: "This folder is not trusted." } : {}),
    };
    return result;
  }

  return {
    getAlwaysInstructions: view,

    async saveAlwaysInstructions(request: SaveAlwaysInstructionsRequest): Promise<AlwaysInstructionsView> {
      if (typeof request?.text !== "string") throw new AlwaysInstructionsRequestError("The text is missing.");
      if (request.text.length > MAX_SAVED_CHARS) {
        throw new AlwaysInstructionsRequestError(`The instructions can be at most ${MAX_SAVED_CHARS} characters.`);
      }
      let path: string;
      if (request.scope === "user") {
        path = userPath();
      } else if (request.scope === "project") {
        const root = projectRoot(request);
        if (!root) throw new AlwaysInstructionsRequestError("Project instructions are available for local projects only.");
        path = join(root, ...ALWAYS_INSTRUCTIONS_PROJECT_PATH_SEGMENTS);
      } else {
        throw new AlwaysInstructionsRequestError("Unknown scope.");
      }
      const current = await readFileView(path);
      if ((current.sha256 ?? null) !== (request.expectedSha256 ?? null)) {
        throw new AlwaysInstructionsRequestError(
          "The instructions changed on disk since they were opened. Reload to see the new text.",
        );
      }
      await mkdir(dirname(path), { recursive: true });
      await atomicWriteText(path, request.text, { useFileLock: false });
      return view(request.scope === "project" ? request : { workspacePath: request.workspacePath, workspaceIdentity: request.workspaceIdentity });
    },
  };
}
