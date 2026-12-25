/**
 * The editor add-on store on the Local Host (specs/cross-editor-compatibility.md, "Editor add-on
 * owner"). Single owner of installed syntax grammars and file icon themes and of the active file
 * icon theme choice. Records are data only and are validated with `@orvlet/shared/editor-addons`
 * on every install and every read; a record that no longer validates is skipped, never repaired.
 * Layout under the root: `state.json` (index + active icon theme) and `addons/<sha256(id)>.json`.
 * Installing writes only these files; nothing is executed, fetched or extracted here.
 */
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  EDITOR_ADDON_MAX_GRAMMARS,
  EDITOR_ADDON_MAX_ICON_THEMES,
  summarizeEditorAddon,
  validateEditorAddon,
  type EditorAddon,
  type EditorAddonList,
  type EditorAddonSummary,
} from "@orvlet/shared/editor-addons";
import { atomicWriteJson, atomicWriteText } from "../fs/atomicFileUtils.js";
import { createServiceLogger } from "../logger/serviceLogger.js";

const logger = createServiceLogger("editorAddons");

const stateSchema = z.object({
  version: z.literal(1),
  ids: z.array(z.string().min(1).max(200)).max(EDITOR_ADDON_MAX_GRAMMARS + EDITOR_ADDON_MAX_ICON_THEMES),
  activeIconThemeId: z.string().min(1).max(200).optional(),
});
type StoreState = z.infer<typeof stateSchema>;

export interface EditorAddonStore {
  list(): Promise<EditorAddonList>;
  read(id: string): Promise<EditorAddon>;
  install(value: unknown): Promise<EditorAddonSummary>;
  remove(id: string): Promise<EditorAddonList>;
  setActiveIconTheme(id: string | null): Promise<EditorAddonList>;
}

function fileNameFor(id: string): string {
  return `${createHash("sha256").update(id).digest("hex")}.json`;
}

export function createEditorAddonStore(rootDir: () => string): EditorAddonStore {
  // One write chain: installs, removals and activation never interleave within this Host.
  let chain: Promise<unknown> = Promise.resolve();
  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task, task);
    chain = next.catch(() => undefined);
    return next;
  };
  const addonPath = (id: string) => join(rootDir(), "addons", fileNameFor(id));
  const statePath = () => join(rootDir(), "state.json");

  const readState = async (): Promise<StoreState> => {
    let text: string;
    try {
      text = await readFile(statePath(), "utf8");
    } catch {
      return { version: 1, ids: [] };
    }
    try {
      const parsed = stateSchema.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through
    }
    logger.warn("editor add-on index is not valid; treating it as empty");
    return { version: 1, ids: [] };
  };
  const writeState = (state: StoreState) => atomicWriteJson(statePath(), state as unknown as Record<string, unknown>);

  const readAddon = async (id: string): Promise<EditorAddon | null> => {
    let text: string;
    try {
      text = await readFile(addonPath(id), "utf8");
    } catch {
      return null;
    }
    try {
      const validated = validateEditorAddon(JSON.parse(text));
      if (validated.ok && validated.addon.id === id) return validated.addon;
    } catch {
      // fall through
    }
    logger.warn("an installed editor add-on no longer validates and is skipped");
    return null;
  };

  // Summaries of records this Host already validated; install and remove keep it current.
  const summaries = new Map<string, EditorAddonSummary>();
  const list = async (): Promise<EditorAddonList> => {
    const state = await readState();
    const addons: EditorAddonSummary[] = [];
    for (const id of state.ids) {
      let summary = summaries.get(id);
      if (!summary) {
        const addon = await readAddon(id);
        if (addon) {
          summary = summarizeEditorAddon(addon);
          summaries.set(id, summary);
        }
      }
      if (summary) addons.push(summary);
    }
    const active = addons.find((addon) => addon.id === state.activeIconThemeId && addon.kind === "icon-theme");
    return { addons, ...(active ? { activeIconThemeId: active.id } : {}) };
  };

  return {
    list,
    read: async (id) => {
      const state = await readState();
      if (!state.ids.includes(id)) throw new Error("This editor add-on is not installed.");
      const addon = await readAddon(id);
      if (!addon) throw new Error("This editor add-on could not be read.");
      return addon;
    },
    install: (value) =>
      serialize(async () => {
        const validated = validateEditorAddon(value);
        if (!validated.ok) throw new Error(validated.error);
        const addon = validated.addon;
        const state = await readState();
        if (!state.ids.includes(addon.id)) {
          const existing = await list();
          const sameKind = existing.addons.filter((entry) => entry.kind === addon.kind).length;
          const limit = addon.kind === "grammar" ? EDITOR_ADDON_MAX_GRAMMARS : EDITOR_ADDON_MAX_ICON_THEMES;
          if (sameKind >= limit)
            throw new Error(
              addon.kind === "grammar"
                ? `At most ${limit} grammars can be installed; remove one first.`
                : `At most ${limit} icon themes can be installed; remove one first.`,
            );
        }
        await atomicWriteText(addonPath(addon.id), JSON.stringify(addon));
        summaries.set(addon.id, summarizeEditorAddon(addon));
        if (!state.ids.includes(addon.id)) await writeState({ ...state, ids: [...state.ids, addon.id] });
        logger.info("installed an editor add-on", { kind: addon.kind });
        return summarizeEditorAddon(addon);
      }),
    remove: (id) =>
      serialize(async () => {
        const state = await readState();
        if (!state.ids.includes(id)) throw new Error("This editor add-on is not installed.");
        const next: StoreState = { version: 1, ids: state.ids.filter((candidate) => candidate !== id) };
        if (state.activeIconThemeId && state.activeIconThemeId !== id) next.activeIconThemeId = state.activeIconThemeId;
        await writeState(next);
        await rm(addonPath(id), { force: true });
        summaries.delete(id);
        return list();
      }),
    setActiveIconTheme: (id) =>
      serialize(async () => {
        const state = await readState();
        if (id === null) {
          const { activeIconThemeId: _previous, ...rest } = state;
          await writeState(rest);
          return list();
        }
        const addon = state.ids.includes(id) ? await readAddon(id) : null;
        if (!addon || addon.kind !== "icon-theme") throw new Error("This file icon theme is not installed.");
        await writeState({ ...state, activeIconThemeId: id });
        return list();
      }),
  };
}
