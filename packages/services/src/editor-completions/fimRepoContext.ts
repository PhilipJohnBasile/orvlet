import { createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import {
  COMPLETION_CONTEXT_FILE_BYTES, COMPLETION_PACKED_FILE_BYTES, isSecretFilePath,
  type EditorCompletionRequest, type FimRepoContext,
} from "@orvlet/shared";
import { checkEditFlowPaths } from "./editFlowPaths.js";

async function readCheckedSnippet(path: string, canonical: string, maxBytes: number): Promise<string | undefined> {
  // Pin the handle and verify it still identifies the admitted in-project name before use.
  const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n) return;
    if (maxBytes > COMPLETION_CONTEXT_FILE_BYTES && before.size > BigInt(maxBytes)) return;
    const allocSize = Math.min(maxBytes, Math.max(1, Number(before.size)));
    const buffer = Buffer.alloc(allocSize);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (await realpath(path) !== canonical) return;
    const after = await stat(canonical, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs || after.nlink !== 1n) return;
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes.includes(0)) return;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: before.size > BigInt(bytesRead) });
  } finally {
    await handle.close();
  }
}

export interface AdmittedContext extends FimRepoContext {
  target: string;
  files: { name: string; relativePath: string; text: string }[];
}

export function createFimIndexOwner() {
  const hostKey = randomBytes(32);
  return (workspace: Pick<EditorCompletionRequest, "workspaceIdentity" | "workspacePath">) =>
    createHmac("sha256", hostKey).update(workspace.workspaceIdentity?.trim() || workspace.workspacePath).digest("hex");
}

export async function readFimRepoContext(
  request: EditorCompletionRequest,
  options?: { readonly maxFileBytes?: number },
): Promise<AdmittedContext | undefined> {
  const maxBytes = Math.min(COMPLETION_PACKED_FILE_BYTES, Math.max(1, options?.maxFileBytes ?? COMPLETION_CONTEXT_FILE_BYTES));
  const extension = extname(request.path).toLowerCase();
  const paths = [...new Set(request.contextPaths)].filter((path) => {
    const local = relative(request.workspacePath, path);
    return extension && extname(path).toLowerCase() === extension && path !== request.path &&
      local && !isAbsolute(local) && !local.startsWith("..");
  });
  const [root, active] = await Promise.all([request.workspacePath, request.path].map((path) => realpath(path).catch(() => null)));
  if (!root || !active) return;
  const target = relative(root, active);
  if (!target || isAbsolute(target) || target.startsWith("..") || isSecretFilePath(active)) return;
  const { accepted } = await checkEditFlowPaths({ workspacePath: root, workspaceIdentity: request.workspaceIdentity, paths });
  const seen = new Set([active]);
  const files: AdmittedContext["files"] = [];
  for (const { path, relativePath } of accepted) {
    const canonical = join(root, relativePath);
    if (seen.has(canonical) || isSecretFilePath(canonical)) continue;
    seen.add(canonical);
    const text = await readCheckedSnippet(path, canonical, maxBytes).catch(() => undefined);
    if (text) files.push({ name: basename(path), relativePath, text });
  }
  return { target, activeFile: request.fileName, files };
}
