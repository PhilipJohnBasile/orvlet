// Which files the edit flow may track and send (specs/editor-edit-flow.md, "Files that are never
// tracked"): the real path must be a regular file inside the project's real root, and neither the
// path nor its real path may look like a file with secrets; hard-linked files are refused because
// their name says nothing about their content. Reads metadata only, never file content.
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  isRemoteWorkspaceIdentity,
  isSecretFilePath,
  type EditFlowPathsRequest,
  type EditFlowPathsResult,
} from "@orvlet/shared";

function isRemote(identity: string | undefined): boolean {
  const trimmed = identity?.trim();
  return Boolean(trimmed && (trimmed.startsWith("remote:") || isRemoteWorkspaceIdentity(trimmed)));
}

async function checkOne(realRoot: string, path: string): Promise<{ relativePath: string } | { reason: string }> {
  if (isSecretFilePath(path)) return { reason: "The file may contain secrets." };
  const real = await realpath(path).catch(() => undefined);
  if (!real) return { reason: "The file does not exist." };
  const inside = relative(realRoot, real);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) return { reason: "The file is outside the project." };
  if (isSecretFilePath(real)) return { reason: "The file may contain secrets." };
  const [linkInfo, info] = await Promise.all([lstat(path).catch(() => undefined), stat(real).catch(() => undefined)]);
  if (!info?.isFile() || !linkInfo) return { reason: "Not a regular file." };
  // Unlike the agent's Read, editor AI never needs installed packages: any hard link is refused.
  if (info.nlink > 1) return { reason: "The file has other names (hard links)." };
  return { relativePath: inside.split(sep).join("/") };
}

export async function checkEditFlowPaths(request: EditFlowPathsRequest): Promise<EditFlowPathsResult> {
  const result: EditFlowPathsResult = { accepted: [], refused: [] };
  if (isRemote(request.workspaceIdentity)) {
    for (const path of request.paths) result.refused.push({ path, reason: "Remote projects are not tracked." });
    return result;
  }
  const realRoot = await realpath(request.workspacePath).catch(() => undefined);
  for (const path of request.paths) {
    const checked = realRoot ? await checkOne(realRoot, path) : { reason: "The project folder does not exist." };
    if ("relativePath" in checked) result.accepted.push({ path, relativePath: checked.relativePath });
    else result.refused.push({ path, reason: checked.reason });
  }
  return result;
}

/** True when every relative path of a request resolves to an accepted file of the project. */
export async function editFlowFilesAllowed(request: { workspacePath: string; workspaceIdentity?: string; files: readonly { path: string }[] }): Promise<boolean> {
  const checked = await checkEditFlowPaths({
    workspacePath: request.workspacePath,
    ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
    paths: request.files.map((file) => join(request.workspacePath, file.path)),
  });
  return checked.refused.length === 0;
}
