/**
 * A recipe run's limits (specs/recipes.md, "Extensions, tools and sub-recipes"): the tool list and
 * the MCP servers the recipe added. The runtime that creates the session keeps them as a snapshot
 * (`<cli storage>/session-recipe-limits/<id>.json`) and every later start of the session — a cold
 * resume, a rebuilt v4 runtime, a fork — applies the snapshot, so a tool limit never falls away.
 * A snapshot that exists but cannot be read refuses the start (fail closed).
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { orvletRecipeLimitsSchema, type OrvletRecipeLimits } from "@orvlet/shared";

const SNAPSHOT_DIR = "session-recipe-limits";
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class SessionRecipeLimitsUnreadableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("The recipe limits of this task could not be read; it is not started without them.", options);
    this.name = "SessionRecipeLimitsUnreadableError";
  }
}

function snapshotPath(cliStorageRoot: string, sessionId: string): string {
  if (!SAFE_SESSION_ID.test(sessionId)) throw new Error("session id is not a safe path segment");
  return join(cliStorageRoot, SNAPSHOT_DIR, `${sessionId}.json`);
}

export async function writeSessionRecipeLimits(
  cliStorageRoot: string,
  sessionId: string,
  limits: OrvletRecipeLimits,
): Promise<void> {
  const path = snapshotPath(cliStorageRoot, sessionId);
  await mkdir(join(cliStorageRoot, SNAPSHOT_DIR), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(orvletRecipeLimitsSchema.parse(limits))}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

/** The session's limits, null when it has none; throws when a snapshot exists but is invalid. */
export async function readSessionRecipeLimits(
  cliStorageRoot: string,
  sessionId: string,
): Promise<OrvletRecipeLimits | null> {
  if (!SAFE_SESSION_ID.test(sessionId)) return null;
  let text: string;
  try {
    text = await readFile(snapshotPath(cliStorageRoot, sessionId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SessionRecipeLimitsUnreadableError({ cause: error });
  }
  try {
    return orvletRecipeLimitsSchema.parse(JSON.parse(text));
  } catch (error) {
    throw new SessionRecipeLimitsUnreadableError({ cause: error });
  }
}

export async function deleteSessionRecipeLimits(cliStorageRoot: string, sessionId: string): Promise<void> {
  if (!SAFE_SESSION_ID.test(sessionId)) return;
  await rm(snapshotPath(cliStorageRoot, sessionId), { force: true });
}

/** A fork keeps its parent's limits (copied under the fork's id; unreadable → throws). */
export async function inheritSessionRecipeLimits(
  cliStorageRoot: string,
  parentSessionId: string,
  forkSessionId: string,
): Promise<OrvletRecipeLimits | null> {
  const limits = await readSessionRecipeLimits(cliStorageRoot, parentSessionId);
  if (limits) await writeSessionRecipeLimits(cliStorageRoot, forkSessionId, limits);
  return limits;
}

/**
 * The session's limits: the stored snapshot when there is one (a create never replaces it), else
 * the requested limits on create (persisted before the runtime starts).
 */
export async function establishSessionRecipeLimits(input: {
  cliStorageRoot: string;
  sessionId: string;
  requested: OrvletRecipeLimits | undefined;
  resume: boolean;
}): Promise<OrvletRecipeLimits | null> {
  const existing = await readSessionRecipeLimits(input.cliStorageRoot, input.sessionId);
  if (existing) return existing;
  if (input.resume || !input.requested) return null;
  await writeSessionRecipeLimits(input.cliStorageRoot, input.sessionId, input.requested);
  return input.requested;
}

/** The effective tool allowlist: the recipe's list, narrowed by any list the caller also sends. */
export function applyRecipeToolLimit(
  requested: readonly string[] | undefined,
  limits: OrvletRecipeLimits | null,
): string[] | undefined {
  const recipe = limits?.toolAllowlist;
  if (!recipe) return requested ? [...requested] : undefined;
  if (!requested) return [...recipe];
  return recipe.filter((tool) => requested.includes(tool));
}

/** Recipe servers first; other added servers only where the name is free. */
export function applyRecipeServers<T extends { name: string }>(
  others: readonly T[] | undefined,
  limits: OrvletRecipeLimits | null,
): T[] | undefined {
  const recipe = (limits?.mcpServers ?? []) as unknown as T[];
  if (recipe.length === 0) return others ? [...others] : undefined;
  const taken = new Set(recipe.map((server) => server.name));
  return [...recipe, ...(others ?? []).filter((server) => !taken.has(server.name))];
}
