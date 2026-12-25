// Zero-VRAM offline NaturalLanguage helper client (specs/natural-language-fallback.md):
// wraps macOS NLEmbedding.sentenceEmbedding(for:) and NLLanguageRecognizer over piped stdio JSON.
// Never logs document or query text and degrades cleanly to unavailable when absent or non-macOS.
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { z } from "zod";
import { NATURAL_LANGUAGE_HELPER_PATH_ENV } from "@orvlet/shared";
import { createServiceLogger } from "../logger/serviceLogger.js";
import type { LocalSearchTextMeaningPort } from "../local-search/localFileSearchService.js";
import { NATURAL_LANGUAGE_PROTOCOL_VERSION, NaturalLanguageConnection } from "./naturalLanguageConnection.js";

export { NATURAL_LANGUAGE_PROTOCOL_VERSION };

const log = createServiceLogger("natural-language");
const IDLE_TIMEOUT_MS = 5 * 60_000;
const DOCUMENT_EMBED_SLICE_CHARS = 2_000;

export interface NaturalLanguageDetectionResult {
  language: string | null;
  confidence: number;
  hypotheses: Record<string, number>;
}

export interface NaturalLanguageEmbeddingResult {
  model: string;
  language: string;
  dimensions: number;
  vectors: (number[] | null)[];
}

export interface NaturalLanguageSimilarityResult {
  model: string;
  language: string;
  dimensions: number;
  scores: number[];
}

export interface NaturalLanguageHelperClient {
  isAvailable(): Promise<boolean>;
  detectLanguage(
    text: string,
    options?: { maxHypotheses?: number; signal?: AbortSignal },
  ): Promise<NaturalLanguageDetectionResult | null>;
  embed(
    texts: readonly string[],
    options?: { language?: string; signal?: AbortSignal },
  ): Promise<NaturalLanguageEmbeddingResult | null>;
  similarity(
    query: string,
    candidates: readonly string[],
    options?: { language?: string; signal?: AbortSignal },
  ): Promise<NaturalLanguageSimilarityResult | null>;
  dispose(): Promise<void>;
}

const detectResultSchema = z.object({
  language: z.string().min(1).max(35).nullable(),
  confidence: z.number().finite().min(0).max(1),
  hypotheses: z.record(z.string(), z.number().finite()),
});

const embedResultSchema = z.object({
  model: z.string().min(1).max(128),
  language: z.string().min(1).max(35),
  dimensions: z.number().int().positive().max(8192),
  vectors: z.array(z.array(z.number().finite()).nullable()),
});

const similarityResultSchema = z.object({
  model: z.string().min(1).max(128),
  language: z.string().min(1).max(35),
  dimensions: z.number().int().positive().max(8192),
  scores: z.array(z.number().finite()),
});

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function createNaturalLanguageHelperClient(options?: {
  helperPath?: string | null;
  idleTimeoutMs?: number;
}): NaturalLanguageHelperClient {
  let connection: NaturalLanguageConnection | null = null;
  let starting: Promise<NaturalLanguageConnection | null> | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  const idleMs = options?.idleTimeoutMs ?? IDLE_TIMEOUT_MS;

  const resolvePath = async (): Promise<string | null> => {
    if (options?.helperPath === null) return null;
    const configured = options?.helperPath?.trim() || process.env[NATURAL_LANGUAGE_HELPER_PATH_ENV]?.trim();
    if (!configured || process.platform !== "darwin") return null;
    return (await isExecutableFile(configured)) ? configured : null;
  };

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (!connection?.alive) return;
    idleTimer = setTimeout(() => {
      const active = connection;
      connection = null;
      void active?.close();
    }, idleMs);
    idleTimer.unref();
  };

  const ensureConnection = async (): Promise<NaturalLanguageConnection | null> => {
    if (connection?.alive) return connection;
    if (starting) return starting;
    starting = (async () => {
      const binary = await resolvePath();
      if (!binary) return null;
      const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
      const created = new NaturalLanguageConnection(child, () => {
        if (connection === created) connection = null;
      });
      connection = created;
      resetIdleTimer();
      return created;
    })().finally(() => {
      starting = null;
    });
    return starting;
  };

  return {
    async isAvailable() {
      return (await resolvePath()) !== null;
    },
    async detectLanguage(text, reqOptions) {
      try {
        const conn = await ensureConnection();
        if (!conn) return null;
        resetIdleTimer();
        const raw = await conn.request(
          "detectLanguage",
          { text, ...(reqOptions?.maxHypotheses !== undefined ? { maxHypotheses: reqOptions.maxHypotheses } : {}) },
          reqOptions?.signal,
        );
        resetIdleTimer();
        return detectResultSchema.parse(raw);
      } catch (error) {
        log.warn("detectLanguage failed", { reason: error instanceof Error ? error.message : String(error) });
        return null;
      }
    },
    async embed(texts, reqOptions) {
      if (texts.length === 0) return { model: "apple-nlembedding-en-v1", language: "en", dimensions: 0, vectors: [] };
      try {
        const conn = await ensureConnection();
        if (!conn) return null;
        resetIdleTimer();
        const raw = await conn.request(
          "embed",
          { texts: [...texts], ...(reqOptions?.language ? { language: reqOptions.language } : {}) },
          reqOptions?.signal,
        );
        resetIdleTimer();
        return embedResultSchema.parse(raw);
      } catch (error) {
        log.warn("embed failed", { reason: error instanceof Error ? error.message : String(error) });
        return null;
      }
    },
    async similarity(query, candidates, reqOptions) {
      if (candidates.length === 0) return { model: "apple-nlembedding-en-v1", language: "en", dimensions: 0, scores: [] };
      try {
        const conn = await ensureConnection();
        if (!conn) return null;
        resetIdleTimer();
        const raw = await conn.request(
          "similarity",
          { query, candidates: [...candidates], ...(reqOptions?.language ? { language: reqOptions.language } : {}) },
          reqOptions?.signal,
        );
        resetIdleTimer();
        return similarityResultSchema.parse(raw);
      } catch (error) {
        log.warn("similarity failed", { reason: error instanceof Error ? error.message : String(error) });
        return null;
      }
    },
    async dispose() {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = null;
      const active = connection;
      connection = null;
      await active?.close();
    },
  };
}

/** Local file search text fallback port backed by Apple NLEmbedding (zero VRAM, zero downloads). */
export function createNaturalLanguageTextMeaningPort(
  client: NaturalLanguageHelperClient,
): LocalSearchTextMeaningPort {
  return {
    available: () => client.isAvailable(),
    prepareDocumentText: (text: string) => text.slice(0, DOCUMENT_EMBED_SLICE_CHARS),
    async embed(texts: readonly string[], signal?: AbortSignal) {
      const response = await client.embed(texts, signal ? { signal } : undefined);
      if (!response) return null;
      return {
        model: response.model,
        vectors: response.vectors,
      };
    },
  };
}
