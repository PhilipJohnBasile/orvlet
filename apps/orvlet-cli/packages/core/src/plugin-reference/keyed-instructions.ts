// Plugin keyed session instructions (row 2694, specs/plugin-keyed-instructions.md). Pure: the runtime owns
// one store per session and injects `formatKeyedInstructionUpdate` output as an appended reminder at the step boundary.

export const MAX_KEYED_INSTRUCTION_KEY_LENGTH = 64;
export const MAX_KEYED_INSTRUCTION_BYTES = 4 * 1024;
export const MAX_KEYED_INSTRUCTIONS_PER_PLUGIN = 16;
export const MAX_KEYED_INSTRUCTIONS_PER_SESSION = 64;

const KEY_PATTERN = /^[A-Za-z0-9._-]+$/;

export interface KeyedInstructionUpdate {
  added: Array<{ pluginId: string; key: string; text: string }>;
  updated: Array<{ pluginId: string; key: string; text: string }>;
  removed: Array<{ pluginId: string; key: string }>;
}

export interface KeyedInstructionStore {
  /** Adds or replaces an entry. Returns an error sentence, or undefined when stored. */
  set(pluginId: string, key: string, text: string): string | undefined;
  remove(pluginId: string, key: string): boolean;
  removePlugin(pluginId: string): void;
  /** What changed since the last call; empty lists when nothing did. Marks the current set as sent. */
  takeUpdate(): KeyedInstructionUpdate;
  /** After compaction: the next update re-sends the full current set as `added`. */
  resetSent(): void;
  size(): number;
}

const id = (pluginId: string, key: string) => `${pluginId}\u0000${key}`;

export function createKeyedInstructionStore(): KeyedInstructionStore {
  const current = new Map<string, { pluginId: string; key: string; text: string }>();
  let sent = new Map<string, string>();

  return {
    set(pluginId, key, text) {
      if (!pluginId) return "A plugin id is required.";
      if (key.length === 0 || key.length > MAX_KEYED_INSTRUCTION_KEY_LENGTH || !KEY_PATTERN.test(key)) {
        return `An instruction key is 1 to ${MAX_KEYED_INSTRUCTION_KEY_LENGTH} characters of letters, digits, dot, dash or underscore.`;
      }
      if (Buffer.byteLength(text, "utf8") > MAX_KEYED_INSTRUCTION_BYTES) return `An instruction is at most ${MAX_KEYED_INSTRUCTION_BYTES} bytes.`;
      const slot = id(pluginId, key);
      if (!current.has(slot)) {
        const mine = [...current.values()].filter((entry) => entry.pluginId === pluginId).length;
        if (mine >= MAX_KEYED_INSTRUCTIONS_PER_PLUGIN) return `A plugin may keep at most ${MAX_KEYED_INSTRUCTIONS_PER_PLUGIN} instructions.`;
        if (current.size >= MAX_KEYED_INSTRUCTIONS_PER_SESSION) return `A session holds at most ${MAX_KEYED_INSTRUCTIONS_PER_SESSION} plugin instructions.`;
      }
      current.set(slot, { pluginId, key, text });
      return undefined;
    },
    remove: (pluginId, key) => current.delete(id(pluginId, key)),
    removePlugin(pluginId) {
      for (const [slot, entry] of current) if (entry.pluginId === pluginId) current.delete(slot);
    },
    takeUpdate() {
      const update: KeyedInstructionUpdate = { added: [], updated: [], removed: [] };
      for (const [slot, entry] of current) {
        const before = sent.get(slot);
        if (before === undefined) update.added.push({ ...entry });
        else if (before !== entry.text) update.updated.push({ ...entry });
      }
      for (const slot of sent.keys()) {
        if (current.has(slot)) continue;
        const [pluginId = "", key = ""] = slot.split("\u0000");
        update.removed.push({ pluginId, key });
      }
      sent = new Map([...current].map(([slot, entry]) => [slot, entry.text]));
      return update;
    },
    resetSent() {
      sent = new Map();
    },
    size: () => current.size,
  };
}

/** The appended reminder body for one step, or undefined when nothing changed. */
export function formatKeyedInstructionUpdate(update: KeyedInstructionUpdate): string | undefined {
  if (update.added.length + update.updated.length + update.removed.length === 0) return undefined;
  const lines = ["Plugin instruction changes since the last step:"];
  for (const entry of update.added) lines.push(`+ [${entry.pluginId}/${entry.key}] ${entry.text}`);
  for (const entry of update.updated) lines.push(`~ [${entry.pluginId}/${entry.key}] ${entry.text}`);
  for (const entry of update.removed) lines.push(`- [${entry.pluginId}/${entry.key}] removed`);
  return lines.join("\n");
}
