// `orvlet memory export|verify|import|undo` (specs/memory-snapshots.md): sealed copies of this
// directory's project memory folder. Files only; no model, network or task storage.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { loadBootstrapModule } from "./bootstrap-loader.js";

export const MEMORY_COMMAND_USAGE = `Usage:
  orvlet memory export --out <file> [--cwd <directory>]
      Write a sealed snapshot (SHA-256) of this directory's project memories, active and archived.
      The file is created with owner-only permissions and is never overwritten.
  orvlet memory verify <file> [--json]
      Check the snapshot's entry hashes and digest offline. This proves the file is intact, not who wrote it.
  orvlet memory import <file> [--dry-run] [--json] [--cwd <directory>]
      Import a verified snapshot into this directory's project memories. Existing names are left alone,
      secrets and exclusions are refused, and every imported memory becomes the model's (not pinned,
      not user-approved) with an importedFrom record. Prints an undo id.
  orvlet memory undo <undo id> [--cwd <directory>]
      Undo an import. Active memories it created move to the archive; archived copies it added are
      removed (the snapshot still holds them).
Exit 0: done; 2: the snapshot does not verify (nothing imported); 3: imported with some entries left out;
1: invalid invocation or unreadable files.
`;

export interface MemoryCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Tests pin the clock. */
  now?: () => Date;
}

const VALUE_FLAGS = new Set(["--out"]);
const BOOLEAN_FLAGS = new Set(["--json", "--dry-run"]);

function parseArguments(argv: readonly string[]): { positional: string[]; values: Map<string, string>; flags: Set<string> } | string {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const [name, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (VALUE_FLAGS.has(name)) {
      const value = inline ?? argv[++index];
      if (!value) return `${name} needs a value.`;
      if (values.has(name)) return `${name} was given twice.`;
      values.set(name, value);
    } else if (BOOLEAN_FLAGS.has(arg)) {
      flags.add(arg);
    } else if (arg.startsWith("-")) {
      return `Unknown option ${arg}.`;
    } else {
      positional.push(arg);
    }
  }
  return { positional, values, flags };
}

async function openProjectStore(context: MemoryCommandContext) {
  const [bootstrap, core, fs] = await Promise.all([loadBootstrapModule(), import("@orvlet/core"), import("@orvlet/adapters/fs")]);
  // A project's own config never decides where its memories are read or written.
  const cliStorageRoot = bootstrap.resolveCliStorageRoot(context.env, { skipProjectConfig: true });
  const rootDir = core.resolveProjectMemoryRoot({ cliStorageRoot, workspacePath: context.cwd });
  return { core, store: new core.FileMemoryStore({ fileSystem: fs.createNodeFileSystemAdapter(), rootDir }), rootDir };
}

export async function runMemoryCommand(context: MemoryCommandContext): Promise<number> {
  const [action, ...rest] = context.argv;
  if (!action || action === "--help" || action === "-h") {
    (action ? context.stdout : context.stderr).write(MEMORY_COMMAND_USAGE);
    return action ? 0 : 1;
  }
  const parsed = parseArguments(rest);
  const usage = (message: string) => {
    context.stderr.write(`${message}\n\n${MEMORY_COMMAND_USAGE}`);
    return 1;
  };
  if (typeof parsed === "string") return usage(parsed);
  const { positional, values, flags } = parsed;
  const json = flags.has("--json");
  const now = context.now ?? (() => new Date());
  try {
    if (action === "export") {
      const out = values.get("--out");
      if (!out || positional.length > 0 || flags.size > 0) return usage("export needs --out <file> and nothing else.");
      const { core, store, rootDir } = await openProjectStore(context);
      const snapshot = await core.exportMemorySnapshot(store, now().toISOString());
      const target = resolve(context.cwd, out);
      try {
        await writeFile(target, core.serializeMemorySnapshot(snapshot), { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          context.stderr.write(`${JSON.stringify(target)} already exists; choose a new file name.\n`);
          return 1;
        }
        throw error;
      }
      const archived = snapshot.entries.filter((entry) => entry.state === "archived").length;
      context.stdout.write(
        `Exported ${snapshot.entries.length - archived} memories and ${archived} archived memories from ${JSON.stringify(rootDir)}\n` +
          `to ${JSON.stringify(target)}.\nDigest: ${snapshot.digest}\n`,
      );
      return 0;
    }
    if (action === "verify" || action === "import") {
      if (positional.length !== 1 || values.size > 0) return usage(`${action} needs exactly one snapshot file.`);
      if (action === "verify" && flags.has("--dry-run")) return usage("verify has no --dry-run.");
      const core = await import("@orvlet/core");
      const text = await readFile(resolve(context.cwd, positional[0]!), "utf8");
      const { verification, snapshot } = core.verifyMemorySnapshot(text);
      if (action === "verify" || !snapshot) {
        if (json) context.stdout.write(`${JSON.stringify(verification, null, 2)}\n`);
        else if (verification.valid) {
          context.stdout.write(
            `Intact: ${verification.active} memories and ${verification.archived} archived memories.\nDigest: ${verification.digest}\n` +
              "This proves the file was not changed since it was sealed, not who sealed it.\n",
          );
        } else {
          context.stdout.write(`Does not verify; nothing was imported.\n${verification.problems.map((problem) => `  - ${problem}`).join("\n")}\n`);
        }
        return verification.valid ? 0 : 2;
      }
      const { store, rootDir } = await openProjectStore(context);
      const at = now();
      const changeId = `import-${snapshot.digest.slice(0, 12)}-${at.getTime().toString(36)}`;
      const result = await core.importMemorySnapshot({
        store,
        snapshot,
        changeId,
        importedAt: at.toISOString(),
        dryRun: flags.has("--dry-run"),
      });
      const left = result.items.filter((item) => item.outcome !== "imported");
      if (json) context.stdout.write(`${JSON.stringify({ memoryFolder: rootDir, ...result }, null, 2)}\n`);
      else {
        context.stdout.write(
          `${result.dryRun ? "Would import" : "Imported"} ${result.imported} of ${result.items.length} memories into ${JSON.stringify(rootDir)}.\n`,
        );
        if (result.imported > 0) {
          context.stdout.write("Imported memories are marked as the model's, are not pinned and keep an importedFrom record; review them in Settings > Memory.\n");
        }
        for (const item of left) context.stdout.write(`  ${item.outcome === "exists" ? "Kept" : "Refused"} ${item.state} ${item.name}: ${item.reason}\n`);
        if (result.changeId) context.stdout.write(`Undo with: orvlet memory undo ${result.changeId}\n`);
      }
      return left.length > 0 ? 3 : 0;
    }
    if (action === "undo") {
      if (positional.length !== 1 || values.size > 0 || flags.size > 0) return usage("undo needs exactly one undo id.");
      const { store } = await openProjectStore(context);
      const journal = await store.undoChange(positional[0]!);
      context.stdout.write(`Undid ${journal.changeId}: the ${journal.names.length} imported memories are no longer active (active ones are in the archive).\n`);
      return 0;
    }
    return usage(`Unknown memory action ${JSON.stringify(action)}.`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    context.stderr.write(
      `${code === "ENOENT" ? "The file does not exist." : code === "EACCES" ? "The file cannot be read or written." : error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}
