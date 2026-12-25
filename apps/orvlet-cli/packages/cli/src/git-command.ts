// `orvlet git [history | show <commit> | diff <from> <to> | blame <file> | conflicts]`
// (specs/git-cli-open.md): opens the current repository's Git workbench view in the running app
// through the MCP bridge (`git.open`, specs/mcp-server-mode.md). Git runs here read-only to resolve
// the repository, refs and path; invalid input is reported without contacting the app. The command
// never changes the repository, never starts the app, never queues and never retries.
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { mcpBridgeParamsSchemas, type McpBridgeGitView } from "@orvlet/shared/mcp-bridge";
import { callMcpBridge, McpBridgeClientError, resolveMcpBridgeFilePath } from "./mcp-serve/bridge-client.js";

const OPEN_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 10_000;

export const GIT_USAGE = [
  "Usage: orvlet git [history]              Commit graph of this repository",
  "       orvlet git show <commit>          One commit's changes",
  "       orvlet git diff <from> <to>       Changes between two refs",
  "       orvlet git blame <file>           Blame for a file",
  "       orvlet git conflicts              Files with merge conflicts",
  "Options: --bridge-file <path>",
  "",
  "Opens the view in the running Orvlet app's Git workbench, in the window that has this repository",
  "as a project. It only opens views; Git changes still happen in the app. Needs Settings → MCP →",
  "Use Orvlet from other apps.",
  "",
].join("\n");

export interface GitCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  version: string;
  cwd?: () => string;
  /** Replaced in tests. */
  call?: typeof callMcpBridge;
}

type Parsed =
  | { help: true }
  | { error: string }
  | { view: McpBridgeGitView; args: string[]; bridgeFile?: string };

const ARITY: Record<string, { view: McpBridgeGitView; count: number }> = {
  history: { view: "history", count: 0 },
  log: { view: "history", count: 0 },
  show: { view: "commit", count: 1 },
  diff: { view: "compare", count: 2 },
  blame: { view: "blame", count: 1 },
  conflicts: { view: "conflicts", count: 0 },
};

export function parseGitCommandArgs(argv: readonly string[]): Parsed {
  const positionals: string[] = [];
  let bridgeFile: string | undefined;
  let endOfOptions = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (!endOfOptions && (arg === "--help" || arg === "-h")) return { help: true };
    if (!endOfOptions && arg === "--") {
      endOfOptions = true;
    } else if (!endOfOptions && arg === "--bridge-file") {
      bridgeFile = argv[index + 1];
      if (!bridgeFile) return { error: "--bridge-file needs a path." };
      index += 1;
    } else if (!endOfOptions && arg.startsWith("--bridge-file=")) {
      bridgeFile = arg.slice("--bridge-file=".length);
    } else if (!endOfOptions && arg.startsWith("-")) {
      return { error: `Unknown option: ${arg}` };
    } else {
      positionals.push(arg);
    }
  }
  const [name = "history", ...rest] = positionals;
  const entry = ARITY[name];
  if (!entry) return { error: `Unknown git view: ${name}` };
  if (rest.length !== entry.count) {
    return { error: `orvlet git ${name} takes ${entry.count === 0 ? "no arguments" : entry.count === 1 ? "one argument" : `${entry.count} arguments`}.` };
  }
  return { view: entry.view, args: rest, ...(bridgeFile ? { bridgeFile } : {}) };
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Read-only Git through the hardened runner at `read` (specs/git-hardening.md). */
async function runGit(cwd: string, args: string[]): Promise<GitResult> {
  const result = await runHardenedGit(cwd, args, { trust: "read", timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: 1024 * 1024 }).catch(
    (error: unknown) => ({ exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error), abnormal: true }),
  );
  return { code: result.abnormal ? 1 : (result.exitCode ?? 1), stdout: result.stdout, stderr: result.stderr };
}

class GitInputError extends Error {}

async function resolveCommit(root: string, ref: string): Promise<string> {
  if (!ref || ref.startsWith("-")) throw new GitInputError(`Unknown revision: ${ref}`);
  const result = await runGit(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  const id = result.stdout.trim();
  if (result.code !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(id)) throw new GitInputError(`Unknown revision: ${ref}`);
  return id;
}

async function resolveTrackedPath(root: string, cwd: string, file: string): Promise<string> {
  const absolute = isAbsolute(file) ? file : resolve(cwd, file);
  let canonical: string;
  try {
    canonical = await realpath(absolute);
  } catch {
    // A deleted tracked file is still blamable at HEAD; fall back to the lexical path.
    canonical = absolute;
  }
  const inside = relative(root, canonical);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) {
    throw new GitInputError(`${file} is not inside this repository.`);
  }
  const path = inside.split(sep).join("/");
  const tracked = await runGit(root, ["ls-files", "--error-unmatch", "--", path]);
  if (tracked.code !== 0) throw new GitInputError(`${file} is not tracked by Git.`);
  return path;
}

/** Resolves the bridge request in `cwd`; throws GitInputError for invalid input. */
export async function buildGitOpenRequest(cwd: string, view: McpBridgeGitView, args: readonly string[]) {
  const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || !top.stdout.trim()) throw new GitInputError("This folder is not inside a Git repository.");
  const root = await realpath(top.stdout.trim());
  const folder = await realpath(cwd);
  const base = { workspace: root, cwd: folder, view };
  let request: Record<string, unknown>;
  switch (view) {
    case "commit":
      request = { ...base, commit: await resolveCommit(root, args[0] as string) };
      break;
    case "compare":
      request = { ...base, from: await resolveCommit(root, args[0] as string), to: await resolveCommit(root, args[1] as string) };
      break;
    case "blame":
      request = { ...base, path: await resolveTrackedPath(root, folder, args[0] as string) };
      break;
    default:
      request = base;
  }
  const parsed = mcpBridgeParamsSchemas["git.open"].safeParse(request);
  if (!parsed.success) throw new GitInputError(parsed.error.issues[0]?.message ?? "Invalid request.");
  return parsed.data;
}

const DESCRIBE: Record<McpBridgeGitView, string> = {
  history: "history",
  commit: "the commit",
  compare: "the diff",
  blame: "blame",
  conflicts: "conflicts",
};

export async function runGitCommand(context: GitCommandContext): Promise<number> {
  const parsed = parseGitCommandArgs(context.argv);
  if ("help" in parsed) {
    context.stdout.write(GIT_USAGE);
    return 0;
  }
  if ("error" in parsed) {
    context.stderr.write(`${parsed.error}\n\n${GIT_USAGE}`);
    return 1;
  }
  let request: Awaited<ReturnType<typeof buildGitOpenRequest>>;
  try {
    request = await buildGitOpenRequest(context.cwd?.() ?? process.cwd(), parsed.view, parsed.args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    context.stderr.write(`${message}${message.endsWith(".") ? "" : "."} Nothing was opened.\n`);
    return 1;
  }
  try {
    await (context.call ?? callMcpBridge)("git.open", request, {
      bridgeFilePath: parsed.bridgeFile ?? resolveMcpBridgeFilePath(context.env),
      client: { name: "orvlet git", version: context.version },
      timeoutMs: OPEN_TIMEOUT_MS,
    });
  } catch (error) {
    const message = error instanceof McpBridgeClientError || error instanceof Error ? error.message : String(error);
    context.stderr.write(`${message}\n`);
    return 1;
  }
  context.stdout.write(`Opened ${DESCRIBE[parsed.view]} of ${request.workspace} in Orvlet.\n`);
  return 0;
}
