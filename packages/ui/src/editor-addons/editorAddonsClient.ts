// The renderer's view of the Local Host editor add-on store (specs/cross-editor-compatibility.md,
// "Editor add-on owner"). Not a second owner: it caches what the Host returned — the list, the
// active file icon theme and grammars already read — and refreshes after this window installs,
// removes or activates an add-on. Other windows pick changes up the next time they load the list.
import { useEffect, useSyncExternalStore } from "react";
import {
  findGrammarForFileName,
  type EditorAddon,
  type EditorAddonList,
  type EditorAddonSummary,
  type EditorFileIconThemeAddon,
  type EditorGrammarAddon,
} from "@orvlet/shared/editor-addons";
import { logger } from "@/logger.js";

/** The add-on operations of the plugin management service (optional on Hosts without the store). */
export interface EditorAddonsService {
  listEditorAddons?(): Promise<EditorAddonList>;
  readEditorAddon?(request: { id: string }): Promise<EditorAddon>;
  installEditorAddon?(request: { addon: unknown }): Promise<EditorAddonSummary>;
  removeEditorAddon?(request: { id: string }): Promise<EditorAddonList>;
  setActiveFileIconTheme?(request: { id: string | null }): Promise<EditorAddonList>;
}

interface Snapshot {
  list: EditorAddonList | null;
  iconTheme: EditorFileIconThemeAddon | null;
}

const EMPTY: Snapshot = { list: null, iconTheme: null };
let snapshot: Snapshot = EMPTY;
let loadedFor: EditorAddonsService | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();
const grammars = new Map<string, Promise<EditorGrammarAddon | null>>();

function publish(next: Snapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

async function applyList(service: EditorAddonsService, list: EditorAddonList): Promise<void> {
  let iconTheme: EditorFileIconThemeAddon | null = null;
  if (list.activeIconThemeId && service.readEditorAddon) {
    if (snapshot.iconTheme?.id === list.activeIconThemeId) iconTheme = snapshot.iconTheme;
    else {
      try {
        const addon = await service.readEditorAddon({ id: list.activeIconThemeId });
        iconTheme = addon.kind === "icon-theme" ? addon : null;
      } catch (error) {
        logger.warn("[editor-addons] the active file icon theme could not be read", { error: String(error) });
      }
    }
  }
  publish({ list, iconTheme });
}

/** Loads (or reloads) the list from the Host. */
export async function refreshEditorAddons(service: EditorAddonsService | null): Promise<void> {
  if (!service?.listEditorAddons) {
    loadedFor = service;
    publish(EMPTY);
    return;
  }
  loadedFor = service;
  grammars.clear();
  try {
    await applyList(service, await service.listEditorAddons());
  } catch (error) {
    logger.warn("[editor-addons] listing installed editor add-ons failed", { error: String(error) });
  }
}

function ensureLoaded(service: EditorAddonsService | null): void {
  if (loadedFor === service && (snapshot !== EMPTY || loading)) return;
  loading = refreshEditorAddons(service).finally(() => {
    loading = null;
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The installed add-ons and active icon theme; loads them once per service. */
export function useEditorAddons(service: EditorAddonsService | null): Snapshot {
  useEffect(() => ensureLoaded(service), [service]);
  return useSyncExternalStore(subscribe, () => snapshot, () => EMPTY);
}

/** Applies a list the Host returned after a change made in this window. */
export async function applyEditorAddonList(service: EditorAddonsService, list: EditorAddonList): Promise<void> {
  loadedFor = service;
  grammars.clear();
  await applyList(service, list);
}

/** The installed grammar for a file, read once per id; null when none matches or it cannot be read. */
export function loadInstalledGrammarForFile(
  service: EditorAddonsService | null,
  fileName: string,
): Promise<EditorGrammarAddon | null> {
  const read = service?.readEditorAddon;
  if (!read || !service.listEditorAddons) return Promise.resolve(null);
  const listPromise =
    loadedFor === service && snapshot.list ? Promise.resolve(snapshot.list) : refreshEditorAddons(service).then(() => snapshot.list);
  return listPromise.then((list) => {
    const match = list ? findGrammarForFileName(list.addons, fileName) : undefined;
    if (!match) return null;
    let pending = grammars.get(match.id);
    if (!pending) {
      pending = read
        .call(service, { id: match.id })
        .then((addon) => (addon.kind === "grammar" ? addon : null))
        .catch((error: unknown) => {
          logger.warn("[editor-addons] an installed grammar could not be read", { error: String(error) });
          return null;
        });
      grammars.set(match.id, pending);
    }
    return pending;
  });
}
