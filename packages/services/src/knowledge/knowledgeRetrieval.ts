// Per-project knowledge search settings (specs/knowledge-collections.md, "Per-project search
// settings"): top N, minimum similarity and mode, stored apart from the collections file.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS,
  knowledgeRetrievalSettingsSchema,
  type KnowledgeRetrievalSettings,
} from "@orvlet/shared";
import { z } from "zod";
import type { KnowledgeWorkspaceRef } from "@orvlet/shared";
import { KnowledgeRequestError, resolveKnowledgeWorkspace } from "./knowledgeModel.js";

/** The key of a local project's settings; null without a project or for a remote one. */
export function localRetrievalKey(ref: KnowledgeWorkspaceRef | null | undefined): string | null {
  const workspace = resolveKnowledgeWorkspace(ref ?? null);
  return workspace && !workspace.remote ? workspace.key : null;
}

const fileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  workspaces: z.record(z.string().min(1).max(8_192), knowledgeRetrievalSettingsSchema),
});

type RetrievalFile = z.infer<typeof fileSchema>;

export interface KnowledgeRetrievalStore {
  /** The project's settings, or the defaults (also when the file cannot be read). */
  get(workspaceKey: string | null): Promise<KnowledgeRetrievalSettings>;
  /** Saves the project's settings; refuses when the file exists but cannot be used. */
  set(workspaceKey: string, settings: unknown): Promise<KnowledgeRetrievalSettings>;
}

export function createKnowledgeRetrievalStore(directory: string): KnowledgeRetrievalStore {
  const path = join(directory, "retrieval-v1.json");
  async function read(): Promise<{ file: RetrievalFile } | { error: string }> {
    let content: string;
    try {
      content = await readFile(path, "utf8");
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return { file: { schemaVersion: 1, workspaces: {} } };
      return { error: error instanceof Error ? error.message : String(error) };
    }
    try {
      return { file: fileSchema.parse(JSON.parse(content)) };
    } catch {
      return { error: `The knowledge search settings file ${path} is not valid.` };
    }
  }
  return {
    async get(workspaceKey) {
      if (!workspaceKey) return { ...DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS };
      const result = await read();
      return "file" in result ? { ...DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS, ...result.file.workspaces[workspaceKey] } : { ...DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS };
    },
    async set(workspaceKey, settings) {
      const parsed = knowledgeRetrievalSettingsSchema.safeParse(settings);
      if (!parsed.success) throw new KnowledgeRequestError("Search settings: results 1–20, minimum similarity 0–1, mode hybrid, keyword or vector.");
      return withFileLock(path, async () => {
        const result = await read();
        // An unreadable file is never overwritten (the same rule as the collections file).
        if ("error" in result) throw new KnowledgeRequestError(result.error);
        result.file.workspaces[workspaceKey] = parsed.data;
        await atomicWritePrivateTextFile(path, JSON.stringify(result.file));
        return parsed.data;
      });
    },
  };
}

/**
 * The embeddings setting for one project: its own model of the same OpenAI-compatible endpoint when
 * it names one; otherwise (no override, the Orvlet Engine, no provider) the app's setting.
 */
export async function projectEmbeddingSetting<T extends object | undefined>(
  setting: T,
  workspaceKey: string | null | undefined,
  store: KnowledgeRetrievalStore,
): Promise<T> {
  if (!setting || !workspaceKey || "provider" in setting) return setting;
  const embeddingModel = (await store.get(workspaceKey)).embeddingModel;
  return embeddingModel ? { ...setting, model: embeddingModel } : setting;
}
