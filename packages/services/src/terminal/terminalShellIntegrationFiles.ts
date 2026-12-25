// Writes the shell integration scripts (specs/terminal-workbench.md, "Shell integration") into a
// private folder, only when their content changed.
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { buildShellIntegrationFiles } from "@orvlet/shared/terminal-shell-integration";

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

export async function ensureShellIntegrationFiles(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  for (const [relativePath, content] of Object.entries(buildShellIntegrationFiles())) {
    const path = join(dir, relativePath);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if ((await readIfPresent(path)) === content) continue;
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, path);
  }
}
