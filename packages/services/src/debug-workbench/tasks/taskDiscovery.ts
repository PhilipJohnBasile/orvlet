// Task discovery for the Tasks section (specs/workspace-tasks.md, "Discovery"): package.json
// scripts, Makefile targets and Cargo commands of the workspace root. Read-only.
import { access, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { WorkspaceTask } from "@orvlet/shared/debug-workbench";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_PER_SOURCE = 200;
const CARGO_COMMANDS = ["build", "check", "test", "run", "clippy"] as const;
const MAKEFILES = ["GNUmakefile", "makefile", "Makefile"];

/** A discovered task and how to run it (never through a shell). */
export interface RunnableTask extends WorkspaceTask {
  program: string;
  args: string[];
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readSmall(path: string): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/** The package manager a Node project uses, from its lockfile. */
export async function detectPackageManager(root: string): Promise<"pnpm" | "yarn" | "bun" | "npm"> {
  if (await exists(join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (await exists(join(root, "yarn.lock"))) return "yarn";
  if ((await exists(join(root, "bun.lock"))) || (await exists(join(root, "bun.lockb")))) return "bun";
  return "npm";
}

/** Explicit Makefile targets: not special targets, pattern rules or variable assignments. */
export function makeTargets(text: string): string[] {
  const targets: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^([A-Za-z0-9_][A-Za-z0-9_.\-/]*(?:\s+[A-Za-z0-9_][A-Za-z0-9_.\-/]*)*)\s*::?(?!=)/u.exec(line);
    if (!match) continue;
    for (const name of match[1]!.split(/\s+/u)) {
      if (name.includes("%") || name.startsWith(".") || targets.includes(name)) continue;
      targets.push(name);
      if (targets.length >= MAX_PER_SOURCE) return targets;
    }
  }
  return targets;
}

export async function discoverWorkspaceTasks(root: string): Promise<RunnableTask[]> {
  const tasks: RunnableTask[] = [];
  const packageText = await readSmall(join(root, "package.json"));
  if (packageText !== null) {
    try {
      const parsed: unknown = JSON.parse(packageText);
      const scripts = typeof parsed === "object" && parsed !== null ? (parsed as { scripts?: unknown }).scripts : undefined;
      if (typeof scripts === "object" && scripts !== null) {
        const manager = await detectPackageManager(root);
        for (const [name, body] of Object.entries(scripts as Record<string, unknown>).slice(0, MAX_PER_SOURCE)) {
          // A name starting with "-" would be read as an option of the package manager.
          if (typeof body !== "string" || !name.trim() || name.startsWith("-")) continue;
          tasks.push({
            id: `npm:${name}`,
            source: "npm",
            name,
            command: `${manager} run ${name}`,
            detail: body.slice(0, 1024),
            program: manager,
            args: ["run", name],
          });
        }
      }
    } catch {
      // A package.json that is not JSON declares no scripts.
    }
  }
  for (const file of MAKEFILES) {
    const text = await readSmall(join(root, file));
    if (text === null) continue;
    for (const target of makeTargets(text)) {
      tasks.push({ id: `make:${target}`, source: "make", name: target, command: `make ${target}`, program: "make", args: [target] });
    }
    break;
  }
  if (await exists(join(root, "Cargo.toml"))) {
    for (const command of CARGO_COMMANDS) {
      tasks.push({ id: `cargo:${command}`, source: "cargo", name: command, command: `cargo ${command}`, program: "cargo", args: [command] });
    }
  }
  return tasks;
}
