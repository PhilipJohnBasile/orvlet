import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";

interface ProjectMemoryRootInput {
  cliStorageRoot: string;
  workspaceIdentity?: string;
  workspacePath: string;
}

export function resolveProjectMemoryRoot(input: ProjectMemoryRootInput): string {
  const workspaceIdentity = input.workspaceIdentity?.trim();
  const normalizedWorkspacePath = resolve(input.workspacePath);
  const keySource = workspaceIdentity || normalizedWorkspacePath;
  const hash = createHash("sha256").update(keySource).digest("hex").slice(0, 16);
  const slug = workspaceIdentity
    ? "project"
    : sanitizeProjectSlug(basename(normalizedWorkspacePath) || "project");

  return join(input.cliStorageRoot, "memories", "projects", `${slug}-${hash}`, "memory");
}

/**
 * The CLI storage root a project memory folder was resolved from (`<root>/memories/projects/<key>/memory`),
 * or undefined when the path does not have that shape.
 */
export function cliStorageRootFromMemoryRoot(memoryRoot: string): string | undefined {
  const memoryFolder = resolve(memoryRoot);
  const projectFolder = dirname(memoryFolder);
  const projectsFolder = dirname(projectFolder);
  const memoriesFolder = dirname(projectsFolder);
  if (
    basename(memoryFolder) !== "memory" ||
    basename(projectsFolder) !== "projects" ||
    basename(memoriesFolder) !== "memories"
  ) {
    return undefined;
  }
  return dirname(memoriesFolder);
}

function sanitizeProjectSlug(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug.length > 0 ? slug : "project";
}
