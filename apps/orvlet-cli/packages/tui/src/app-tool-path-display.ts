import { posix } from "node:path";

type PathApi = typeof posix;

export function formatToolFilePath(
  filePath: string | undefined,
  workspaceDirectory: string | undefined,
): string | undefined {
  const rawPath = filePath?.trim();
  if (!rawPath) return undefined;

  const pathApi = posix;
  if (!workspaceDirectory) return pathApi.normalize(rawPath);

  const workspaceRoot = pathApi.resolve(workspaceDirectory);
  const targetPath = pathApi.isAbsolute(rawPath)
    ? pathApi.normalize(rawPath)
    : pathApi.resolve(workspaceRoot, rawPath);
  const relativePath = pathApi.relative(workspaceRoot, targetPath);

  if (isWorkspaceRelativePath(relativePath, pathApi)) {
    return relativePath.length === 0 ? "." : relativePath;
  }

  return targetPath;
}

function isWorkspaceRelativePath(relativePath: string, pathApi: PathApi): boolean {
  if (relativePath.length === 0) return true;
  if (pathApi.isAbsolute(relativePath)) return false;
  return relativePath !== ".." && !relativePath.startsWith(`..${pathApi.sep}`);
}
