// Project images for answer cards (specs/linked-places.md, "Images"): a PNG, JPEG, WebP or GIF file
// inside a local project, at most 2 MiB, returned as a data URL. Nothing outside the project's real
// path, no links and no network.
import { lstat, readFile, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { ILearningService } from "./learning.js";

export const PROJECT_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

export class ProjectImageError extends Error {}

function imageType(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && String.fromCharCode(...bytes.subarray(0, 6)).match(/^GIF8[79]a$/u)) return "image/gif";
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "image/webp";
  return null;
}

export function createProjectImageReader(): Pick<ILearningService, "readProjectImage"> {
  return {
    async readProjectImage(params) {
      const identity = typeof params?.workspaceIdentity === "string" ? params.workspaceIdentity.trim() : "";
      if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)))
        throw new ProjectImageError("Images are shown for local projects only.");
      const path = typeof params?.path === "string" ? params.path : "";
      if (
        !path ||
        path.length > 500 ||
        path.startsWith("/") ||
        path.includes("\\") ||
        path.includes("://") ||
        path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
      )
        throw new ProjectImageError("An image is a relative path inside the project.");
      if (typeof params.workspacePath !== "string" || !params.workspacePath.trim()) throw new ProjectImageError("A project is required.");
      let target: string;
      try {
        const root = await realpath(params.workspacePath);
        target = await realpath(join(root, path));
        if (!target.startsWith(root + sep)) throw new ProjectImageError("The image is outside the project.");
      } catch (error) {
        if (error instanceof ProjectImageError) throw error;
        throw new ProjectImageError("The image file is missing.");
      }
      const info = await lstat(target);
      if (!info.isFile()) throw new ProjectImageError("The image is not a file.");
      if (info.size > PROJECT_IMAGE_MAX_BYTES) throw new ProjectImageError("The image is larger than 2 MiB.");
      const bytes = await readFile(target);
      const type = imageType(bytes);
      if (!type) throw new ProjectImageError("The file is not a PNG, JPEG, WebP or GIF image.");
      return { dataUrl: `data:${type};base64,${bytes.toString("base64")}` };
    },
  };
}
