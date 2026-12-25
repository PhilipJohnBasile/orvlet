/**
 * Clips (specs/terminal-workbench.md, "Clips"): the user's snippets in `<data folder>/clips.json`,
 * with the defaults shown until the user saves a clip. Asynchronous file access only.
 */
import { randomUUID } from "node:crypto";
import type { ContextualClip, ContextualClipInput, ClipScope } from "@orvlet/shared";
import { DEFAULT_CONTEXTUAL_CLIPS, renderClipWithValues, filterContextualClips } from "@orvlet/shared";
import { contextualClipSchema } from "@orvlet/shared/terminal-workbench-protocol";
import { createJsonFileStore, type JsonFileStore } from "../terminal/workbench/jsonFileStore.js";

const MAX_CLIPS = 500;

interface ClipsFile {
  version: 1;
  clips: ContextualClip[];
}

function parseClipsFile(value: unknown): ClipsFile | null {
  // Files written before the version field held a bare array.
  const list = Array.isArray(value)
    ? value
    : typeof value === "object" && value !== null && (value as { version?: unknown }).version === 1
      ? (value as { clips?: unknown }).clips
      : null;
  if (!Array.isArray(list)) return null;
  const clips: ContextualClip[] = [];
  for (const entry of list) {
    const parsed = contextualClipSchema.safeParse(entry);
    if (parsed.success) clips.push(parsed.data);
  }
  return { version: 1, clips };
}

export class ContextualClipsService {
  private readonly store: JsonFileStore<ClipsFile | null>;

  constructor(storagePath: string, onWarning?: (message: string, details?: Record<string, unknown>) => void) {
    this.store = createJsonFileStore<ClipsFile | null>({
      path: storagePath,
      // No file yet: the defaults are shown and nothing is written.
      empty: () => null,
      parse: parseClipsFile,
      ...(onWarning ? { onWarning } : {}),
    });
  }

  /** The user's clips, or the defaults while the user has none saved. */
  async getClips(): Promise<ContextualClip[]> {
    const file = await this.store.read();
    return file ? [...file.clips] : [...DEFAULT_CONTEXTUAL_CLIPS];
  }

  async getClip(id: string): Promise<ContextualClip | undefined> {
    return (await this.getClips()).find((clip) => clip.id === id);
  }

  async createClip(input: ContextualClipInput): Promise<ContextualClip> {
    return await this.saveClip(input);
  }

  /** Creates a clip, or replaces the clip with `input.id`. */
  async saveClip(input: ContextualClipInput & { id?: string }): Promise<ContextualClip> {
    const title = input.title.trim();
    if (!title) throw new Error("Clip title cannot be empty");
    const content = input.content.replace(/\s+$/, "");
    if (!content.trim()) throw new Error("Clip content cannot be empty");
    return await this.store.update((current) => {
      const clips = current ? [...current.clips] : [...DEFAULT_CONTEXTUAL_CLIPS];
      const now = new Date().toISOString();
      const index = input.id ? clips.findIndex((clip) => clip.id === input.id) : -1;
      if (input.id && index < 0) throw new Error(`Clip with id "${input.id}" not found`);
      const previous = index >= 0 ? clips[index] : undefined;
      const clip: ContextualClip = {
        id: previous?.id ?? `clip-${randomUUID()}`,
        title,
        content,
        scope: input.scope ?? previous?.scope ?? "global",
        language: input.language?.trim() || undefined,
        trigger: input.trigger?.trim() || undefined,
        executeOnTerminalInsert: input.executeOnTerminalInsert ?? previous?.executeOnTerminalInsert ?? false,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      };
      if (index >= 0) clips[index] = clip;
      else clips.unshift(clip);
      if (clips.length > MAX_CLIPS) throw new Error(`At most ${MAX_CLIPS} clips can be saved.`);
      return { next: { version: 1, clips }, result: clip };
    });
  }

  async updateClip(id: string, updates: Partial<ContextualClipInput>): Promise<ContextualClip> {
    const current = await this.getClip(id);
    if (!current) throw new Error(`Clip with id "${id}" not found`);
    return await this.saveClip({ ...current, ...updates, id });
  }

  async removeClip(id: string): Promise<boolean> {
    return await this.store.update((current) => {
      const clips = current ? current.clips : [...DEFAULT_CONTEXTUAL_CLIPS];
      const next = clips.filter((clip) => clip.id !== id);
      return { next: { version: 1, clips: next }, result: next.length !== clips.length };
    });
  }

  async findClips(query?: string, scope?: ClipScope, language?: string): Promise<ContextualClip[]> {
    return filterContextualClips(await this.getClips(), query, scope, language);
  }

  /**
   * The text of a clip with its placeholders filled. Inserting never runs it: `shouldExecute` is
   * always false (the stored `executeOnTerminalInsert` of older data is ignored).
   */
  async resolveClipInsertion(id: string, values?: Record<string, string>): Promise<{ text: string; shouldExecute: false }> {
    const clip = await this.getClip(id);
    if (!clip) throw new Error(`Clip with id "${id}" not found`);
    return { text: renderClipWithValues(clip.content, values), shouldExecute: false };
  }
}
