/**
 * Accounts of external-agent instances (specs/multi-ai-chat.md, "Instances", rows 3066 and 3067).
 * Pure rules: which home an instance's threads live in, whether a task may move between two instances,
 * and when two instances show the same login. Nothing here reads a file.
 */
import type { ExternalAgentCatalogEntry } from "./external-agents.js";

/** Normalises a configured folder: `~/` is the user's home, trailing slashes are dropped. */
function normaliseHome(value: string, home: string | undefined): string {
  const expanded = home && value.startsWith("~/") ? `${home}${value.slice(1)}` : value;
  return expanded.length > 1 ? expanded.replace(/\/+$/u, "") : expanded;
}

const DEFAULT_HOMES: Readonly<Record<string, string>> = { CLAUDE_CONFIG_DIR: "~/.claude", CODEX_HOME: "~/.codex" };

/**
 * The folder that holds an entry's threads. An unset or empty account variable is the integration's
 * default folder (the default instance, or an instance whose account variable is empty). A Codex instance with a shared home keeps its
 * threads in that shared home; its shadow home holds only the login.
 */
export function agentThreadHome(
  entry: Pick<ExternalAgentCatalogEntry, "accountEnv" | "environment" | "sharedHome">,
  home?: string,
): string {
  if (entry.sharedHome) return normaliseHome(entry.sharedHome, home);
  const name = entry.accountEnv?.[0];
  const configured = name ? entry.environment?.[name] : undefined;
  if (configured) return normaliseHome(configured, home);
  return name && DEFAULT_HOMES[name] ? normaliseHome(DEFAULT_HOMES[name], home) : "";
}

type SwitchEntry = Pick<ExternalAgentCatalogEntry, "id" | "integration" | "accountEnv" | "environment" | "sharedHome">;

/** The integration an entry belongs to: an instance names it, a built-in or custom entry is its own. */
export const agentIntegration = (entry: Pick<ExternalAgentCatalogEntry, "id" | "integration">): string =>
  entry.integration ?? entry.id;

/**
 * Whether an existing task may move from one agent to another. Instances of one integration share a
 * task only when their thread home is the same folder; another integration is an ordinary handoff.
 * The caller gives each entry its integration's `accountEnv` (an instance carries it from its parent).
 */
export function canSwitchAgent(
  from: SwitchEntry,
  to: SwitchEntry,
  home?: string,
): { ok: true } | { ok: false; reason: string } {
  const sameIntegration = agentIntegration(from) === agentIntegration(to);
  if (!sameIntegration && from.id !== to.id) return { ok: true };
  if (sameIntegration && agentThreadHome(from, home) === agentThreadHome(to, home)) return { ok: true };
  return {
    ok: false,
    reason: `${to.id} keeps its threads in a different folder from ${from.id}, so this task cannot continue there. Pick an instance that uses the same ${from.accountEnv?.[0] ?? "configuration folder"}.`,
  };
}

/** The instances a task running on `currentId` may be switched to, in catalog order. */
export function compatibleSwitchTargets<T extends SwitchEntry>(
  entries: readonly T[],
  currentId: string | null,
  home?: string,
): T[] {
  const current = currentId === null ? undefined : entries.find((entry) => entry.id === currentId);
  if (!current) return [...entries];
  return entries.filter((entry) => canSwitchAgent(current, entry, home).ok);
}

/** One sentence per pair of instances of an integration that show the same login. */
export function accountConflicts(
  identities: ReadonlyArray<{ id: string; integration: string; identity?: string }>,
): Map<string, string> {
  const conflicts = new Map<string, string>();
  const seen = new Map<string, string>();
  for (const item of identities) {
    if (!item.identity) continue;
    const key = `${item.integration}\u0000${item.identity}`;
    const first = seen.get(key);
    if (first === undefined) {
      seen.set(key, item.id);
      continue;
    }
    conflicts.set(item.id, `${item.id} is signed in to the same account as ${first}. Sign one of them in to a different account.`);
    if (!conflicts.has(first)) {
      conflicts.set(first, `${first} is signed in to the same account as ${item.id}. Sign one of them in to a different account.`);
    }
  }
  return conflicts;
}
