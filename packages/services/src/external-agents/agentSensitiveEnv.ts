// Sensitive environment values of a custom coding agent (row 3104, specs/external-agents.md "Per-agent environment values"). A value marked
// Sensitive is kept in the Host's OS-backed credential store, never in external-agents.json (which lists only the NAMES), is never logged and
// is shown masked. Plain values stay in the file as before.
import { agentSecretEnvKey } from "@orvlet/shared/runtime-env";
import { CURSOR_AGENT_ID, CURSOR_API_KEY_CREDENTIAL_KEY } from "@orvlet/shared/cursor-local";
import { loadExternalAgentCatalog, type ExternalAgentLookupEnv } from "@orvlet/shared/external-agents-node";
import type { ICredentialService } from "../credential/credential.js";

type Store = Pick<ICredentialService, "load" | "save" | "delete">;

export const sensitiveEnvKey = (agentId: string, name: string): string => `external-agent-env:${agentId}:${name}`;

/**
 * Saves the new values, drops names that are no longer sensitive, and moves everything when the agent is renamed. A name kept without a
 * new value keeps its stored value. Returns the names that now have a stored value.
 */
export async function applySensitiveEnv(
  store: Store | undefined,
  input: { previousId: string; id: string; names: readonly string[]; values: Readonly<Record<string, string>>; previousNames: readonly string[] },
): Promise<string[]> {
  if (input.names.length === 0 && input.previousNames.length === 0) return [];
  if (!store) throw new Error("This Host has no credential store, so a sensitive value cannot be kept. Turn Sensitive off or use a plain value.");
  const wanted = new Set(input.names);
  for (const name of input.previousNames) {
    if (wanted.has(name)) continue;
    await store.delete(sensitiveEnvKey(input.previousId, name));
  }
  const stored: string[] = [];
  for (const name of input.names) {
    const next = input.values[name];
    if (next !== undefined && next !== "") {
      await store.save(sensitiveEnvKey(input.id, name), next);
      if (input.previousId !== input.id) await store.delete(sensitiveEnvKey(input.previousId, name));
      stored.push(name);
      continue;
    }
    const old = await store.load(sensitiveEnvKey(input.previousId, name));
    if (old === null) continue;
    if (input.previousId !== input.id) {
      await store.save(sensitiveEnvKey(input.id, name), old);
      await store.delete(sensitiveEnvKey(input.previousId, name));
    }
    stored.push(name);
  }
  return stored;
}

export async function deleteSensitiveEnv(store: Store | undefined, agentId: string, names: readonly string[]): Promise<void> {
  if (!store) return;
  for (const name of names) await store.delete(sensitiveEnvKey(agentId, name));
}

/** The names that have a stored value (never the values), for the Settings list. */
export async function storedSensitiveNames(store: Store | undefined, agentId: string, names: readonly string[]): Promise<string[]> {
  if (!store) return [];
  const present: string[] = [];
  for (const name of names) if ((await store.load(sensitiveEnvKey(agentId, name))) !== null) present.push(name);
  return present;
}

/**
 * The variables the Host adds to the agent runtime's environment at spawn: one per stored sensitive value of a custom agent. The runtime
 * captures them and removes them from its environment, so only that agent's process receives its value (row 3104).
 */
export async function agentSecretSpawnEnv(store: Store | undefined, env: ExternalAgentLookupEnv): Promise<Record<string, string>> {
  if (!store) return {};
  const result: Record<string, string> = {};
  try {
    for (const entry of (await loadExternalAgentCatalog(env)).catalog) {
      for (const name of entry.sensitiveEnv ?? []) {
        const value = await store.load(sensitiveEnvKey(entry.id, name));
        if (value !== null && value !== "") result[agentSecretEnvKey(entry.id, name)] = value;
      }
    }
  } catch {
    // An unreadable file starts the runtime without these values; the agent then runs without them.
  }
  try {
    const cursorApiKey = await store.load(CURSOR_API_KEY_CREDENTIAL_KEY);
    if (cursorApiKey !== null && cursorApiKey !== "") {
      result[agentSecretEnvKey(CURSOR_AGENT_ID, "CURSOR_API_KEY")] = cursorApiKey;
    }
  } catch {
    // Credential read failure leaves Cursor running without an injected API key.
  }
  return result;
}
