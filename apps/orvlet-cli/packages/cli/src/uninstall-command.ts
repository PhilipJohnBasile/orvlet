// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `orvlet uninstall` (specs/cli-uninstall.md): prints what it will remove, asks before deleting user
// data (default: keep), refuses without a terminal unless --yes, and reports every item. It runs only
// when the user types it and touches nothing outside Orvlet's own files.
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, parse } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { detectCliInstallSource } from "./update-command.js";

export interface UninstallCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  /** Injectable for tests; default: the running process. */
  install?: { isSea: boolean; execPath: string; scriptPath: string | undefined };
  /** Injectable for tests; default: the user's home directory. */
  home?: string;
}

export type UninstallItemKind = "executable" | "previous" | "staged" | "data";
export type UninstallOutcome = "removed" | "kept" | "not found" | "failed";

export interface UninstallItem {
  kind: UninstallItemKind;
  path: string;
  description: string;
}

const USAGE = "Usage: orvlet uninstall [--yes] [--delete-data]\n";

function currentInstall(): NonNullable<UninstallCommandContext["install"]> {
  let isSea = false;
  try {
    isSea = (process.getBuiltinModule?.("node:sea") as { isSea?: () => boolean } | undefined)?.isSea?.() === true;
  } catch {
    isSea = false;
  }
  return { isSea, execPath: process.execPath, scriptPath: process.argv[1] };
}

/** The user data folder Orvlet itself uses; refused when it would be the home directory or a root. */
export async function resolveUserDataDirectory(env: NodeJS.ProcessEnv, home: string): Promise<string | null> {
  const path = env.ORVLET_STORAGE_DIR?.trim() || join(home, ".orvlet");
  const real = await realpath(path).catch(() => path);
  const realHome = await realpath(home).catch(() => home);
  if (real === realHome || real === parse(real).root || dirname(real) === real) return null;
  return path;
}

/** Everything the command would remove for a standalone binary; items that do not exist are listed too. */
export async function planUninstall(binaryPath: string, dataDirectory: string | null): Promise<UninstallItem[]> {
  const directory = dirname(binaryPath);
  const items: UninstallItem[] = [{ kind: "executable", path: binaryPath, description: "the orvlet executable" }];
  items.push({ kind: "previous", path: `${binaryPath}.previous`, description: "the previous binary kept by orvlet update" });
  const entries = await readdir(directory).catch(() => [] as string[]);
  for (const name of entries.filter((entry) => entry.startsWith(".orvlet-update-")).sort()) {
    items.push({ kind: "staged", path: join(directory, name), description: "an unfinished update download" });
  }
  if (dataDirectory) items.push({ kind: "data", path: dataDirectory, description: "your Orvlet data (settings, sessions, memory)" });
  return items;
}

type Ask = (question: string, assumeYes: boolean, assumed: boolean) => Promise<boolean>;

/** One readline interface for the whole run, so piped answers are not lost between questions. */
function createAsker(context: UninstallCommandContext): { ask: Ask; close: () => void } {
  let reader: ReturnType<typeof createInterface> | null = null;
  return {
    async ask(question, assumeYes, assumed) {
      if (assumeYes) return assumed;
      reader ??= createInterface({ input: context.stdin, output: context.stdout });
      const answer = (await reader.question(question).catch(() => "")).trim().toLowerCase();
      return answer === "y" || answer === "yes";
    },
    close() {
      reader?.close();
    },
  };
}

export async function runUninstallCommand(context: UninstallCommandContext): Promise<number> {
  let values: { yes?: boolean; "delete-data"?: boolean; help?: boolean };
  try {
    values = parseArgs({
      args: [...context.argv],
      options: { yes: { type: "boolean" }, "delete-data": { type: "boolean" }, help: { type: "boolean", short: "h" } },
      allowPositionals: false,
      strict: true,
    }).values;
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    context.stdout.write(USAGE);
    return 0;
  }
  const install = context.install ?? currentInstall();
  const source = detectCliInstallSource(install);
  if (source !== "standalone") {
    const why =
      source === "app-bundle"
        ? "This orvlet comes with the Orvlet app. Remove the app itself to uninstall it."
        : source === "source"
          ? "This orvlet runs from a source checkout. Delete the checkout to remove it."
          : "This orvlet is not a standalone binary, so there is nothing for it to uninstall.";
    context.stdout.write(`${why}\n`);
    return 1;
  }
  const assumeYes = values.yes === true;
  if (!assumeYes && !context.stdin.isTTY) {
    context.stderr.write("Pass --yes to uninstall without a prompt. Nothing was changed.\n");
    return 1;
  }

  const asker = createAsker(context);
  try {
    return await uninstall(context, asker.ask, install.execPath, assumeYes, values["delete-data"] === true);
  } finally {
    asker.close();
  }
}

async function uninstall(
  context: UninstallCommandContext,
  confirm: Ask,
  binaryPath: string,
  assumeYes: boolean,
  deleteDataFlag: boolean,
): Promise<number> {
  const dataDirectory = await resolveUserDataDirectory(context.env, context.home ?? homedir());
  const items = await planUninstall(binaryPath, dataDirectory);
  const present = new Set<string>();
  for (const item of items) if (await lstat(item.path).then(() => true, () => false)) present.add(item.path);

  context.stdout.write("orvlet uninstall will remove:\n");
  for (const item of items) {
    if (item.kind === "data") continue;
    context.stdout.write(`  ${present.has(item.path) ? "•" : "·"} ${item.path} (${item.description}${present.has(item.path) ? "" : ", not found"})\n`);
  }
  context.stdout.write("  Orvlet changed no shell profile or PATH entry, so none is removed. Other tools' files are never touched.\n");
  if (dataDirectory) {
    context.stdout.write(`Your data lives in ${dataDirectory}${present.has(dataDirectory) ? "" : " (not found)"}. It is kept unless you choose to delete it.\n`);
  }

  if (!(await confirm(`Uninstall orvlet from ${basename(dirname(binaryPath))}? [y/N] `, assumeYes, true))) {
    context.stderr.write("Uninstall cancelled. Nothing was changed.\n");
    return 1;
  }
  let deleteData = false;
  if (dataDirectory && present.has(dataDirectory)) {
    deleteData = deleteDataFlag
      ? true
      : await confirm(`Also delete your data in ${dataDirectory}? This cannot be undone. [y/N] `, assumeYes, false);
  }

  const results: Array<{ item: UninstallItem; outcome: UninstallOutcome; detail?: string }> = [];
  // The executable goes last so an interrupted run still leaves a working command.
  const ordered = [...items.filter((item) => item.kind !== "executable"), ...items.filter((item) => item.kind === "executable")];
  for (const item of ordered) {
    if (item.kind === "data" && !deleteData) {
      results.push({ item, outcome: present.has(item.path) ? "kept" : "not found" });
      continue;
    }
    if (!present.has(item.path)) {
      results.push({ item, outcome: "not found" });
      continue;
    }
    try {
      await rm(item.path, { recursive: item.kind === "data", force: false });
      results.push({ item, outcome: "removed" });
    } catch (error) {
      results.push({ item, outcome: "failed", detail: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const { item, outcome, detail } of results) {
    context.stdout.write(`${outcome.padEnd(9)} ${item.path}${detail ? ` (${detail})` : ""}\n`);
  }
  return results.some((entry) => entry.outcome === "failed") ? 1 : 0;
}
