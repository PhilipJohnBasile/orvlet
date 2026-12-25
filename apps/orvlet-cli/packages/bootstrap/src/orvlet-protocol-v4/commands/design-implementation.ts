import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { canonicalArtifactManifestJson, ARTIFACT_LIMITS } from "@orvlet/shared/artifacts";
import {
  designImplementationSelectionSchema,
  type DesignImplementationSelection,
} from "@orvlet/shared/design-canvas";

export class DesignImplementationRejectedError extends Error {
  constructor(
    readonly reasonCode: string,
    message: string,
  ) {
    super(message);
    this.name = "DesignImplementationRejectedError";
  }
}

const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const inside = (root: string, path: string) =>
  path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** Called under the existing CommandInbox session gate, before any input side effects. */
export async function validateDesignImplementationSelection(
  raw: DesignImplementationSelection,
  owner: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    workspaceKey?: string;
  },
): Promise<void> {
  const selection = designImplementationSelectionSchema.parse(raw);
  if (
    selection.taskId !== owner.taskId ||
    selection.workspacePath !== owner.workspacePath ||
    (selection.workspaceIdentity?.trim() || selection.workspacePath) !==
      (owner.workspaceIdentity?.trim() || owner.workspaceKey || owner.workspacePath)
  ) {
    throw new DesignImplementationRejectedError(
      "guard.designSelectionOwner",
      "The chosen design belongs to another task or project. Choose it again.",
    );
  }
  try {
    const root = await realpath(owner.workspacePath);
    for (const snapshot of [selection.prototype, selection.decision]) {
      if (
        !isAbsolute(snapshot.path) ||
        !inside(root, snapshot.path) ||
        (await realpath(snapshot.path)) !== snapshot.path ||
        basename(snapshot.path) !== snapshot.entry
      ) {
        throw new Error("The selected file is outside the project or moved.");
      }
      const expectedKind = snapshot === selection.prototype ? /\.html?$/i : /\.(md|markdown)$/i;
      if (!expectedKind.test(snapshot.path)) throw new Error("The selected file type changed.");
      const paths = new Set(snapshot.files.map((file) => file.path));
      const entry = snapshot.files.find((file) => file.path === snapshot.entry);
      if (
        paths.size !== snapshot.files.length ||
        !entry ||
        snapshot.files.reduce((sum, file) => sum + file.size, 0) >
          ARTIFACT_LIMITS.versionMaxBytes ||
        hash(canonicalArtifactManifestJson(snapshot)) !== snapshot.versionHash ||
        Buffer.byteLength(snapshot.entryText, "utf8") !== entry.size ||
        hash(snapshot.entryText) !== entry.sha256 ||
        hash(`${owner.taskId}\0${snapshot.path}`).slice(0, 24) !== snapshot.artifactId
      ) {
        throw new Error("The saved design context is invalid.");
      }
      const directory = dirname(snapshot.path);
      for (const file of snapshot.files) {
        const path = await realpath(join(directory, file.path));
        if (!inside(directory, path)) throw new Error("An asset left the design folder.");
        const info = await stat(path);
        if (!info.isFile() || info.size !== file.size)
          throw new Error("The selected file changed.");
        const digest = createHash("sha256");
        let size = 0;
        for await (const bytes of createReadStream(path)) {
          size += bytes.length;
          if (size > file.size) throw new Error("The selected file grew.");
          digest.update(bytes);
        }
        if (size !== file.size || digest.digest("hex") !== file.sha256)
          throw new Error("The selected file changed.");
      }
    }
  } catch {
    throw new DesignImplementationRejectedError(
      "guard.designSelectionStale",
      "The chosen design or decision document changed or is unavailable. Choose it again.",
    );
  }
}
