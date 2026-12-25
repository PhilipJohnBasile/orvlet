/**
 * Node side of instance accounts (row 3066, row 3067): the Codex shadow home and the signed-in account
 * identity. Files are read or linked, never copied: a shadow home is not a clone of the shared home.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, realpath, rm, stat, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { buildExternalAgentEnv, displayCommandLine, type CustomExternalAgent, type ExternalAgentCatalogEntry, type ExternalAgentProtocol } from "./external-agents.js";

/** Files that belong to one login and so are never shared. */
const LOGIN_FILES = new Set(["auth.json", "auth.lock"]);
/** Folders every Codex home must share, so that threads continue across accounts. */
const SHARED_FOLDERS = ["sessions", "archived_sessions"];

export interface ShadowHomeResult {
  linked: string[];
  /** The shadow home has its own auth.json (the user has signed this account in). */
  hasLogin: boolean;
}

const expand = (value: string, home: string): string => (value.startsWith("~/") ? join(home, value.slice(2)) : value);

async function entryIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/** Resolve existing ancestors without creating missing folders or following a dangling link. */
async function physicalFolder(folder: string): Promise<string> {
  let parent = folder;
  while (!(await entryIfPresent(parent))) {
    if (dirname(parent) === parent) throw new Error("Cannot verify the account folder.");
    parent = dirname(parent);
  }
  const physical = await realpath(parent);
  if (!(await stat(physical)).isDirectory()) throw new Error("The account home must be a folder.");
  return join(physical, relative(parent, folder));
}

function accountPath(value: string, homeDir: string): string {
  const folder = expand(value, homeDir);
  if (!isAbsolute(folder) || value.split(sep).includes("..")) {
    throw new Error("Account homes must be absolute folders without parent traversal.");
  }
  return resolve(folder);
}

/** Settings checks the same boundary as launch without creating any folders. */
export async function checkInstanceHomes(entry: CustomExternalAgent, homeDir: string): Promise<void> {
  if (entry.instanceOf !== "codex" && entry.instanceOf !== "claude-code") return;
  const selected = entry.environment?.[entry.instanceOf === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"];
  if (!selected) throw new Error("The instance needs its own configuration folder.");
  if (entry.sharedHome) await checkShadowHomes(entry.sharedHome, selected, homeDir);
  else await physicalFolder(accountPath(selected, homeDir));
}

async function checkShadowHomes(sharedInput: string, shadowInput: string, homeDir: string) {
  const shared = accountPath(sharedInput, homeDir);
  const shadow = accountPath(shadowInput, homeDir);
  const [a, b] = await Promise.all([physicalFolder(shared), physicalFolder(shadow)]);
  const contains = (parent: string, child: string) => {
    const path = relative(parent, child);
    return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
  };
  if (contains(a, b) || contains(b, a)) throw new Error("The shadow home must be a different folder outside the shared home.");
  for (const folder of [shared, shadow]) {
    for (const name of LOGIN_FILES) {
      const file = await entryIfPresent(join(folder, name));
      if (file && (!file.isFile() || file.nlink !== 1)) throw new Error("Each Codex home must keep its own unlinked login files.");
    }
  }
  return { shared, shadow };
}

/**
 * Makes `shadowHome` share every entry of `sharedHome` by symbolic link, except the login files. The
 * shadow home keeps its own auth.json, which the user creates by signing in with that home. Nothing is
 * copied, and an existing real file in the shadow home is left as it is.
 */
export async function prepareShadowHome(
  sharedHomeInput: string,
  shadowHomeInput: string,
  homeDir: string = homedir(),
): Promise<ShadowHomeResult> {
  const { shared, shadow } = await checkShadowHomes(sharedHomeInput, shadowHomeInput, homeDir);
  await mkdir(shared, { recursive: true, mode: 0o700 });
  await mkdir(shadow, { recursive: true, mode: 0o700 });
  // Recheck after creation, including aliases on a case-insensitive volume.
  await checkShadowHomes(shared, shadow, homeDir);
  for (const folder of SHARED_FOLDERS) await mkdir(join(shared, folder), { recursive: true, mode: 0o700 });
  const linked: string[] = [];
  for (const name of await readdir(shared)) {
    if (LOGIN_FILES.has(name.toLowerCase())) continue;
    const target = join(shared, name);
    const link = join(shadow, name);
    const existing = await lstat(link).catch(() => undefined);
    if (existing?.isSymbolicLink()) {
      if ((await readlink(link)) === target) {
        linked.push(name);
        continue;
      }
      await rm(link);
    } else if (existing) {
      continue;
    }
    await symlink(target, link);
    linked.push(name);
  }
  // A link whose shared entry is gone would hide the real problem; drop it.
  for (const name of await readdir(shadow)) {
    if (LOGIN_FILES.has(name.toLowerCase())) continue;
    const link = join(shadow, name);
    const stat = await lstat(link).catch(() => undefined);
    if (!stat?.isSymbolicLink()) continue;
    const target = await readlink(link);
    if (target.startsWith(`${shared}/`) && !linked.includes(name)) await rm(link);
  }
  const auth = await entryIfPresent(join(shadow, "auth.json"));
  return { linked, hasLogin: auth?.isFile() === true && auth.nlink === 1 };
}

const digest = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 16);

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** A stable, non-reversible tag for the account a Codex home is signed in to; undefined when none. */
export async function codexAccountIdentity(codexHome: string): Promise<string | undefined> {
  const auth = await readJson(join(codexHome, "auth.json"));
  if (!auth) return undefined;
  const tokens = auth.tokens as { account_id?: unknown } | undefined;
  if (typeof tokens?.account_id === "string" && tokens.account_id) return digest(`chatgpt:${tokens.account_id}`);
  if (typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY) return digest(`key:${auth.OPENAI_API_KEY}`);
  return undefined;
}

/** The same for a Claude config folder (`<folder>/.claude.json`, or `~/.claude.json` for the default). */
export async function claudeAccountIdentity(configDir: string | undefined, homeDir: string): Promise<string | undefined> {
  const file = configDir ? join(configDir, ".claude.json") : join(homeDir, ".claude.json");
  const state = await readJson(file);
  const uuid = (state?.oauthAccount as { accountUuid?: unknown } | undefined)?.accountUuid;
  return typeof uuid === "string" && uuid ? digest(`claude:${uuid}`) : undefined;
}

/** The login identity of a catalog entry, for the conflict check. Reads two small files at most. */
export async function agentAccountIdentity(
  entry: Pick<ExternalAgentCatalogEntry, "id" | "integration" | "accountEnv" | "environment">,
  homeDir: string = homedir(),
): Promise<string | undefined> {
  const integration = entry.integration ?? entry.id;
  const name = entry.accountEnv?.[0];
  const configured = name ? entry.environment?.[name] : undefined;
  const dir = configured ? expand(configured, homeDir) : undefined;
  if (integration === "codex") return codexAccountIdentity(dir ?? join(homeDir, ".codex"));
  if (integration === "claude-code") return claudeAccountIdentity(dir, homeDir);
  return undefined;
}

/**
 * The catalog and the confirmed action independently resolve the same launch. A named instance
 * must never inherit the default logout, even if two cards use the same executable.
 */
export async function agentSignOutPlan(
  entry: ExternalAgentCatalogEntry,
  executable: string,
  protocol: ExternalAgentProtocol,
  source: Readonly<Record<string, string | undefined>>,
): Promise<{ command: string; args: readonly string[]; env: Record<string, string> } | undefined> {
  const args = entry.signOutArgs;
  if (!args || entry.disabled) return undefined;
  if (!entry.integration) {
    return { command: displayCommandLine(executable, args), args, env: buildExternalAgentEnv(source, entry.env) };
  }
  // ACP adapters can advertise their own session logout. A native logout needs a verifiable account folder.
  const codex = entry.integration === "codex" && protocol === "codex-app-server";
  const claude = entry.integration === "claude-code" && protocol === "claude-stream-json";
  const name = codex ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  const home = source.HOME;
  const value = entry.environment?.[name];
  if ((!codex && !claude) || !home || !isAbsolute(home) || !value || entry.environment?.HOME !== undefined) return undefined;
  if ([name, "HOME"].some((key) => entry.envValues?.[key] !== undefined || entry.sensitiveEnv?.includes(key))) return undefined;
  const env = buildExternalAgentEnv(source, [], { [name]: value });
  const selected = env[name];
  if (!selected || !isAbsolute(selected)) return undefined;
  try {
    const folder = await realpath(selected);
    const defaultFolder = await realpath(join(home, codex ? ".codex" : ".claude")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (folder === defaultFolder || folder === await realpath(home) || !(await lstat(selected)).isDirectory()) return undefined;
    if (entry.sharedHome) {
      const shared = expand(entry.sharedHome, home);
      if (!isAbsolute(shared) || folder === await realpath(shared)) return undefined;
    }
    const login = await lstat(join(folder, codex ? "auth.json" : ".claude.json"));
    if (!login.isFile() || login.nlink !== 1 || !(await agentAccountIdentity(entry, home))) return undefined;
  } catch {
    return undefined;
  }
  const scoped = codex ? ["-c", 'cli_auth_credentials_store="file"', ...args] : args;
  const command = displayCommandLine("env", [`${name}=${selected}`, executable, ...scoped]);
  return { command, args: scoped, env };
}
