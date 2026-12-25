// Workflow files (specs/terminal-workbench.md, "Workflows"): Markdown in the personal folder
// `<data folder>/workflows` and the project folder `<project>/.orvlet/workflows`. Regular files only
// (symbolic links are skipped), at most 200 per folder and 256 KiB each.
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  TERMINAL_WORKFLOWS_PER_SOURCE,
  TERMINAL_WORKFLOW_MAX_BYTES,
  terminalWorkflowNameSchema,
  type TerminalWorkflowFile,
  type TerminalWorkflowSource,
} from "@orvlet/shared/terminal-workbench-protocol";

export function createTerminalWorkflowFiles(params: { personalDir: string }) {
  async function folderFor(source: TerminalWorkflowSource, workspacePath?: string): Promise<string> {
    if (source === "personal") return params.personalDir;
    if (!workspacePath) throw new Error("Project workflows need a local project folder.");
    const info = await stat(workspacePath).catch(() => null);
    if (!info?.isDirectory()) throw new Error("The project folder does not exist.");
    return join(workspacePath, ".orvlet", "workflows");
  }

  async function readFolder(source: TerminalWorkflowSource, folder: string, warnings: string[]): Promise<TerminalWorkflowFile[]> {
    let names: string[];
    try {
      names = await readdir(folder);
    } catch {
      return [];
    }
    const files: TerminalWorkflowFile[] = [];
    for (const entry of names.sort()) {
      if (!entry.endsWith(".md")) continue;
      const name = entry.slice(0, -3);
      if (!terminalWorkflowNameSchema.safeParse(name).success) {
        warnings.push(`Skipped ${entry}: names use lower-case letters, digits and hyphens.`);
        continue;
      }
      if (files.length >= TERMINAL_WORKFLOWS_PER_SOURCE) {
        warnings.push(`Only the first ${TERMINAL_WORKFLOWS_PER_SOURCE} workflows of a folder are shown.`);
        break;
      }
      const path = join(folder, entry);
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile()) continue;
      if (info.size > TERMINAL_WORKFLOW_MAX_BYTES) {
        warnings.push(`Skipped ${entry}: larger than 256 KiB.`);
        continue;
      }
      const markdown = await readFile(path, "utf8").catch(() => null);
      if (markdown === null) continue;
      files.push({ source, name, markdown, updatedAt: Math.round(info.mtimeMs) });
    }
    return files;
  }

  return {
    async list(workspacePath?: string): Promise<{ workflows: TerminalWorkflowFile[]; warnings: string[] }> {
      const warnings: string[] = [];
      const workflows = await readFolder("personal", params.personalDir, warnings);
      if (workspacePath) {
        const folder = await folderFor("project", workspacePath).catch(() => null);
        if (folder) workflows.unshift(...(await readFolder("project", folder, warnings)));
      }
      return { workflows, warnings };
    },
    async save(request: { source: TerminalWorkflowSource; workspacePath?: string; name: string; markdown: string }) {
      const folder = await folderFor(request.source, request.workspacePath);
      await mkdir(folder, { recursive: true, mode: request.source === "personal" ? 0o700 : 0o755 });
      const path = join(folder, `${request.name}.md`);
      const existing = await lstat(path).catch(() => null);
      if (existing && !existing.isFile()) throw new Error("A workflow with this name is not a regular file.");
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, request.markdown, { mode: request.source === "personal" ? 0o600 : 0o644 });
      await rename(temporary, path);
      const info = await lstat(path);
      return { source: request.source, name: request.name, markdown: request.markdown, updatedAt: Math.round(info.mtimeMs) };
    },
    async remove(request: { source: TerminalWorkflowSource; workspacePath?: string; name: string }): Promise<boolean> {
      const folder = await folderFor(request.source, request.workspacePath);
      const path = join(folder, `${request.name}.md`);
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile()) return false;
      await rm(path);
      return true;
    },
  };
}
