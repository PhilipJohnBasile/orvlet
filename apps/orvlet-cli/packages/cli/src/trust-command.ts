// `orvlet trust` (specs/headless-cli.md): folder trust from a terminal, written to the same
// `~/.orvlet/cli/folder-trust.json` the app uses (specs/tool-approvals.md, "Folder trust").
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import {
  EMPTY_FOLDER_TRUST_FILE,
  FOLDER_TRUST_PATH_SEGMENTS,
  folderTrustKey,
  parseFolderTrustText,
  serializeFolderTrustFile,
  withFolderTrustDecision,
  type FolderTrustDecision,
  type FolderTrustFile,
} from "@orvlet/shared/folder-trust";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";

const USAGE = `Usage:
  orvlet trust [path] [--yes]      Trust a folder (default: the current directory)
  orvlet trust --revoke [path]     Stop trusting a folder
  orvlet trust --list [--json]     List recorded folders
`;

const UNLOCKS = [
  "Trusting a folder lets code from it run on this Mac:",
  "  - language servers (the editor's and the agent's lsp_* tools), which load the project's own tools",
  "  - environment setup scripts, actions and dev servers",
  "  - recipe success checks",
  "  - project hooks (each still needs its own review)",
  "  - project MCP servers (each still needs its approval)",
  "  - plugins, plugin options and features the project's .orvlet/config.json turns on",
  "Proxy, certificate, storage and approval settings are never taken from the project.",
  "It does not approve agent commands: approval modes and rules are unchanged.",
].join("\n");

export interface TrustCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  now?: () => number;
}

export function folderTrustFileFor(env: NodeJS.ProcessEnv): string {
  return join(env.HOME?.trim() || homedir(), ...FOLDER_TRUST_PATH_SEGMENTS);
}

async function readTrustFile(path: string): Promise<{ ok: true; file: FolderTrustFile } | { ok: false; error: string }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, file: EMPTY_FOLDER_TRUST_FILE };
    return { ok: false, error: `${path} could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  const parsed = parseFolderTrustText(text);
  return parsed.ok ? parsed : { ok: false, error: `${path}: ${parsed.error} Orvlet did not change it.` };
}

async function confirm(context: TrustCommandContext, question: string): Promise<boolean> {
  const reader = createInterface({ input: context.stdin, output: context.stdout });
  try {
    const answer = (await reader.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    reader.close();
  }
}

async function record(context: TrustCommandContext, folder: string, decision: FolderTrustDecision): Promise<string | null> {
  const path = folderTrustFileFor(context.env);
  return withFileLock(path, async () => {
    const current = await readTrustFile(path);
    if (!current.ok) return current.error;
    const key = folderTrustKey({ workspacePath: folder })!;
    const next = withFolderTrustDecision(current.file, key, decision, "cli", (context.now ?? Date.now)());
    await atomicWritePrivateTextFile(path, serializeFolderTrustFile(next));
    return null;
  });
}

export async function runTrustCommand(context: TrustCommandContext): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...context.argv],
      allowPositionals: true,
      options: {
        yes: { type: "boolean", short: "y" },
        revoke: { type: "boolean" },
        list: { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 1;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    context.stdout.write(USAGE);
    return 0;
  }
  if (positionals.length > 1 || (values.list && (values.revoke || positionals.length > 0))) {
    context.stderr.write(USAGE);
    return 1;
  }

  if (values.list) {
    const path = folderTrustFileFor(context.env);
    const current = await readTrustFile(path);
    if (!current.ok) {
      context.stderr.write(`${current.error}\n`);
      return 1;
    }
    const entries = Object.entries(current.file.folders).sort(([left], [right]) => left.localeCompare(right));
    if (values.json) {
      context.stdout.write(`${JSON.stringify({ file: path, migrated: current.file.migrated === true, folders: Object.fromEntries(entries) }, null, 2)}\n`);
      return 0;
    }
    context.stdout.write(`${path}\n`);
    if (entries.length === 0) context.stdout.write("No folders are recorded.\n");
    for (const [key, entry] of entries) {
      context.stdout.write(`${entry.decision.padEnd(9)} ${key}  (${entry.source}, ${new Date(entry.decidedAt).toISOString()})\n`);
    }
    return 0;
  }

  const requested = resolve(context.cwd, typeof positionals[0] === "string" ? positionals[0] : ".");
  let folder: string;
  try {
    folder = await realpath(requested);
    if (!(await stat(folder)).isDirectory()) throw new Error("not a directory");
  } catch {
    context.stderr.write(`${requested} is not an existing folder.\n`);
    return 1;
  }

  if (values.revoke) {
    const failure = await record(context, folder, "untrusted");
    if (failure) {
      context.stderr.write(`${failure}\n`);
      return 1;
    }
    context.stdout.write(`No longer trusted: ${folder}\nIts language servers stop and no longer start.\n`);
    return 0;
  }

  context.stdout.write(`Folder: ${folder}\n${UNLOCKS}\n`);
  if (!values.yes) {
    if (!context.stdin.isTTY) {
      context.stderr.write("Pass --yes to trust without a prompt.\n");
      return 1;
    }
    if (!(await confirm(context, "Trust this folder? [y/N] "))) {
      context.stdout.write("Nothing was changed.\n");
      return 1;
    }
  }
  const failure = await record(context, folder, "trusted");
  if (failure) {
    context.stderr.write(`${failure}\n`);
    return 1;
  }
  context.stdout.write(`Trusted: ${folder}\n`);
  return 0;
}
