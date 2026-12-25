// Local file search on the Local Host (specs/local-file-search.md): opt-in folders, one indexing pass
// at a time, name / text / meaning search. Meaning uses the local CLIP model on the Orvlet Engine
// through an injected port; without it, name and text still work. Nothing leaves this Mac.
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, isAbsolute } from "node:path";
import {
  LOCAL_SEARCH_MAX_FILES,
  LOCAL_SEARCH_MAX_MOMENTS,
  LOCAL_SEARCH_MAX_RESULTS,
  LOCAL_SEARCH_MEANING_THRESHOLD,
  LOCAL_SEARCH_VIDEO_FRAMES,
  localSearchKind,
  localSearchQuerySchema,
  localSearchSettingsSchema,
  nameMatches,
  textSnippet,
  type LocalSearchResponse,
  type LocalSearchResult,
  type LocalSearchSettings,
  type LocalSearchStatus,
} from "@orvlet/shared/local-file-search";
import { findMediaMoments } from "@orvlet/shared/local-media-moments";
import { boundSegments, embedSegments, LocalSearchTranscribeUnavailableError, type LocalSearchTranscribePort } from "./localMediaTranscripts.js";
import { nativeCosine } from "../knowledge/nativeCosine.js";
import { indexEntryWithTextFallback, searchEntriesWithTextFallback } from "../search/localSearchTextFallback.js";
import { documentText, engineImage, run, walk } from "./localFileIndexing.js";
import {
  writePrivate,
  type FrameEntry,
  type IndexEntry,
  type IndexFile,
  type LocalSearchTextMeaningPort,
} from "./localSearchIndexTypes.js";

export type { LocalSearchTextMeaningPort } from "./localSearchIndexTypes.js";

const MAX_FILE_BYTES = 200 * 1024 * 1024;

export interface LocalSearchMeaningPort {
  /** The selected CLIP model, or why meaning search is unavailable. Never starts the engine. */
  model(): Promise<{ model: string } | { unavailable: string }>;
  /** Embeds texts and images (JPEG/PNG/GIF/WebP bytes) with that model, in order. */
  embed(
    model: string,
    inputs: ReadonlyArray<{ type: "text"; text: string } | { type: "image"; mimeType: string; bytes: Uint8Array }>,
    signal?: AbortSignal,
  ): Promise<{ vectors: number[][]; identity: string }>;
}

export interface LocalFileSearchDependencies {
  /** `<data root>/local-search`. */
  directory: string;
  meaning?: LocalSearchMeaningPort;
  /** Offline NaturalLanguage text/segment fallback when no CLIP/MLX/GGUF meaning model is selected. */
  textMeaning?: LocalSearchTextMeaningPort;
  pdfText?: (path: string, signal?: AbortSignal) => Promise<{ pages: Array<{ text: string }> }>;
  officeText?: (bytes: Uint8Array, kind: "docx" | "pptx" | "xlsx", signal?: AbortSignal) => Promise<string>;
  /** The PDF text helper, whose `--video-frames` mode samples video frames. */
  frameHelperPath?: () => Promise<string | undefined>;
  /** Timed speech of a video or podcast; without it media are indexed by name and frames only. */
  transcribe?: LocalSearchTranscribePort;
  now?: () => number;
  log?: (message: string, details?: Record<string, unknown>) => void;
}

export interface LocalFileSearchService {
  getLocalSearchStatus(): Promise<LocalSearchStatus>;
  setLocalSearchSettings(settings: LocalSearchSettings): Promise<LocalSearchStatus>;
  /** Starts a pass when indexing is on; returns at once. */
  reindexLocalSearch(): Promise<LocalSearchStatus>;
  deleteLocalSearchIndex(): Promise<LocalSearchStatus>;
  searchLocalFiles(request: { query: string; limit?: number }): Promise<LocalSearchResponse>;
  /** Whether a path was returned by a search (Main acts only on those). */
  isSearchResult(path: string): boolean;
  /** Resolves when the running pass ends (tests and acceptance). */
  idle(): Promise<void>;
  dispose(): void;
}

export function createLocalFileSearchService(deps: LocalFileSearchDependencies): LocalFileSearchService {
  const settingsPath = join(deps.directory, "settings.json");
  const indexPath = join(deps.directory, "index.json");
  const now = deps.now ?? Date.now;
  let settings: LocalSearchSettings | null = null;
  let index: Map<string, IndexEntry> | null = null;
  let pass: { controller: AbortController; done: Promise<void> } | null = null;
  let lastPass: LocalSearchStatus["lastPass"];
  let lastResults = new Set<string>();

  async function loadSettings(): Promise<LocalSearchSettings> {
    if (settings) return settings;
    try {
      settings = localSearchSettingsSchema.parse(JSON.parse(await readFile(settingsPath, "utf8")));
    } catch {
      settings = { enabled: false, folders: [] };
    }
    return settings;
  }

  let indexLoading: Promise<Map<string, IndexEntry>> | null = null;
  /** One in-memory index per service: concurrent first reads share the same load. */
  async function loadIndex(): Promise<Map<string, IndexEntry>> {
    if (index) return index;
    indexLoading ??= (async () => {
      let loaded: Map<string, IndexEntry>;
      try {
        const file = JSON.parse(await readFile(indexPath, "utf8")) as IndexFile;
        loaded = new Map((file.version === 1 ? file.entries : []).map((entry) => [entry.path, entry]));
      } catch {
        loaded = new Map();
      }
      index ??= loaded;
      return index;
    })();
    return await indexLoading;
  }

  const saveIndex = async () => writePrivate(indexPath, { version: 1, entries: [...(await loadIndex()).values()] } satisfies IndexFile);

  async function meaningModel(): Promise<{ model: string } | { unavailable: string }> {
    if (!deps.meaning) return { unavailable: "The Orvlet Engine is not available on this host." };
    try {
      return await deps.meaning.model();
    } catch (error) {
      return { unavailable: error instanceof Error ? error.message : String(error) };
    }
  }

  async function indexPass(signal: AbortSignal): Promise<void> {
    const current = await loadSettings();
    const entries = await loadIndex();
    const model = await meaningModel();
    const work = await mkdtemp(join(tmpdir(), "orvlet-local-search-"));
    let errors = 0;
    const seen = new Set<string>();
    try {
      for (const folder of current.folders) {
        for await (const path of walk(folder, signal)) {
          if (signal.aborted || seen.size >= LOCAL_SEARCH_MAX_FILES) break;
          seen.add(path);
          const info = await lstat(path).catch(() => undefined);
          if (!info) continue;
          const kind = localSearchKind(path)!;
          const previous = entries.get(path);
          const unchanged = previous && previous.size === info.size && previous.mtimeMs === info.mtimeMs;
          const needsMeaning = "model" in model && kind !== "document" && info.size <= MAX_FILE_BYTES;
          let entry: IndexEntry = unchanged ? previous : { path, kind, size: info.size, mtimeMs: info.mtimeMs };
          try {
            if (!unchanged && kind === "document" && info.size <= MAX_FILE_BYTES) {
              const text = await documentText(path, { ...(deps.pdfText ? { pdfText: deps.pdfText } : {}), ...(deps.officeText ? { officeText: deps.officeText } : {}) }, signal);
              entry = { ...entry, ...(text !== undefined ? { text } : {}) };
            }
            if (needsMeaning && "model" in model) {
              const stale = !unchanged || entry.identity === undefined || (entry.vector === undefined && entry.frames === undefined);
              if (stale || entry.identity !== `${model.model}`) {
                if (kind === "image") {
                  const image = await engineImage(path, work, signal);
                  const embedded = await deps.meaning!.embed(model.model, [{ type: "image", ...image }], signal);
                  entry = { ...entry, vector: embedded.vectors[0]!, identity: model.model };
                  delete entry.error;
                } else if (kind === "video") {
                  const helper = await deps.frameHelperPath?.();
                  if (!helper) throw new Error("Video frames cannot be sampled on this host (the frame helper is missing).");
                  const frameDir = await mkdtemp(join(work, "frames-"));
                  const output = JSON.parse(await run(helper, ["--video-frames", path, "--output-dir", frameDir, "--max-frames", String(LOCAL_SEARCH_VIDEO_FRAMES)], signal)) as {
                    ok: boolean;
                    frames?: Array<{ timeSeconds: number; path: string }>;
                    message?: string;
                  };
                  if (!output.ok || !output.frames?.length) throw new Error(output.message ?? "No frame could be read.");
                  const frames: FrameEntry[] = [];
                  for (const frame of output.frames) {
                    if (signal.aborted) break;
                    const embedded = await deps.meaning!.embed(model.model, [{ type: "image", mimeType: "image/jpeg", bytes: new Uint8Array(await readFile(frame.path)) }], signal);
                    frames.push({ t: frame.timeSeconds, v: embedded.vectors[0]! });
                  }
                  if (signal.aborted) break;
                  entry = { ...entry, frames, identity: model.model };
                  delete entry.error;
                }
              }
            }
            if ((kind === "video" || kind === "audio") && deps.transcribe && info.size <= MAX_FILE_BYTES) {
              if (entry.segments === undefined) {
                try {
                  const spoken = await deps.transcribe(path, signal);
                  entry = { ...entry, segments: boundSegments(spoken.segments) };
                  delete entry.segmentIdentity;
                  delete entry.error;
                } catch (error) {
                  // No speech route right now: not this file's failure; it stays name and frames only.
                  if (!(error instanceof LocalSearchTranscribeUnavailableError)) throw error;
                  deps.log?.("speech search unavailable", { reason: error.message });
                }
              }
              const segments = entry.segments ?? [];
              if ("model" in model && segments.length > 0 && entry.segmentIdentity !== model.model) {
                const embedded = await embedSegments(segments, async (texts) => (await deps.meaning!.embed(model.model, texts.map((text) => ({ type: "text" as const, text })), signal)).vectors, signal);
                if (!embedded) break;
                entry = { ...entry, segments: embedded, segmentIdentity: model.model };
              }
            }
            if (!("model" in model) && deps.textMeaning) {
              await indexEntryWithTextFallback(entry, deps.textMeaning, signal);
            }
          } catch (error) {
            if (signal.aborted) break;
            errors += 1;
            entry = { ...entry, error: error instanceof Error ? error.message.slice(0, 300) : String(error) };
          }
          entries.set(path, entry);
        }
      }
      if (!signal.aborted) {
        // Files that are gone, or no longer in a chosen folder, leave the index.
        for (const path of entries.keys()) if (!seen.has(path)) entries.delete(path);
      }
      await saveIndex();
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
      lastPass = { finishedAt: now(), stopped: signal.aborted, errors };
      deps.log?.("[local-search] pass ended", { files: seen.size, errors, stopped: signal.aborted });
    }
  }

  function startPass(): void {
    if (pass) return;
    const controller = new AbortController();
    const done = indexPass(controller.signal)
      .catch((error: unknown) => deps.log?.("[local-search] pass failed", { message: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        if (pass?.controller === controller) pass = null;
      });
    pass = { controller, done };
  }

  async function status(): Promise<LocalSearchStatus> {
    const entries = [...(await loadIndex()).values()];
    const model = await meaningModel();
    const files = { document: 0, image: 0, video: 0, audio: 0 };
    for (const entry of entries) files[entry.kind] += 1;
    return {
      settings: await loadSettings(),
      indexing: pass !== null,
      files,
      withMeaning: "model" in model ? entries.filter((entry) => (entry.identity === model.model && (entry.vector || entry.frames?.length)) || entry.segmentIdentity === model.model).length : 0,
      meaning: "model" in model ? { available: true, model: model.model } : { available: false, reason: model.unavailable },
      ...(lastPass ? { lastPass } : {}),
    };
  }

  return {
    getLocalSearchStatus: status,

    async setLocalSearchSettings(input) {
      const next = localSearchSettingsSchema.parse(input);
      const folders: string[] = [];
      for (const folder of next.folders) {
        const info = await lstat(folder).catch(() => undefined);
        if (!info?.isDirectory()) throw new Error(`${folder} is not a folder on this Mac.`);
        const canonical = await realpath(folder);
        if (!folders.includes(canonical)) folders.push(canonical);
      }
      settings = { enabled: next.enabled, folders };
      await writePrivate(settingsPath, settings);
      if (!settings.enabled && pass) {
        // Stops at the next file; the index stays.
        pass.controller.abort();
        await pass.done;
      }
      if (settings.enabled && settings.folders.length > 0) startPass();
      return await status();
    },

    async reindexLocalSearch() {
      const current = await loadSettings();
      if (current.enabled && current.folders.length > 0) startPass();
      return await status();
    },

    async deleteLocalSearchIndex() {
      if (pass) {
        pass.controller.abort();
        await pass.done;
      }
      index = new Map();
      indexLoading = null;
      await rm(indexPath, { force: true });
      lastResults = new Set();
      return await status();
    },

    async searchLocalFiles(input) {
      const request = localSearchQuerySchema.parse(input);
      const limit = request.limit ?? LOCAL_SEARCH_MAX_RESULTS;
      const loadedIndex = await loadIndex();
      const entries = [...loadedIndex.values()];
      const folders = (await loadSettings()).folders;
      const inside = (path: string) => folders.some((folder) => {
        const rel = relative(folder, path);
        return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
      });
      const byPath = new Map<string, LocalSearchResult>();
      const add = (entry: Pick<IndexEntry, "path" | "kind">, patch: Partial<LocalSearchResult> & { matchedBy: LocalSearchResult["matchedBy"] }) => {
        const existing = byPath.get(entry.path);
        if (existing) {
          existing.matchedBy = [...new Set([...existing.matchedBy, ...patch.matchedBy])];
          Object.assign(existing, { ...patch, matchedBy: existing.matchedBy });
        } else {
          byPath.set(entry.path, { path: entry.path, name: basename(entry.path), kind: entry.kind, ...patch });
        }
      };
      for (const entry of entries) {
        if (!inside(entry.path)) continue;
        if (nameMatches(basename(entry.path), request.query)) add(entry, { matchedBy: ["name"] });
        const snippet = entry.text ? textSnippet(entry.text, request.query) : undefined;
        if (snippet) add(entry, { matchedBy: ["text"], snippet });
        if (entry.segments?.length) {
          const spoken = findMediaMoments({ query: request.query, segments: entry.segments }).filter((moment) => moment.matchedBy.includes("text"));
          if (spoken.length > 0) add(entry, { matchedBy: ["text"], snippet: spoken[0]!.text!, moments: spoken, frameTimeSeconds: spoken[0]!.timeSeconds });
        }
      }
      const model = await meaningModel();
      let meaningUsed = false;
      let meaningReason: string | undefined = "unavailable" in model ? model.unavailable : undefined;
      if ("model" in model && entries.some((entry) => entry.identity === model.model || entry.segmentIdentity === model.model)) {
        const [query] = (await deps.meaning!.embed(model.model, [{ type: "text", text: request.query }])).vectors;
        meaningUsed = Boolean(query);
        // One scoring call for every file vector of the current model (native when the helper is loaded, else the JS loop).
        const meaningScores = query
          ? await nativeCosine().scores({
              owner: loadedIndex,
              refs: entries.map((entry) => (entry.vector && entry.identity === model.model && inside(entry.path) ? entry.vector : undefined)),
              resolve: (ref) => ref as number[] | undefined,
              query,
            })
          : [];
        for (const [position, entry] of entries.entries()) {
          if (!query || !inside(entry.path)) continue;
          if (entry.vector && entry.identity === model.model) {
            const score = meaningScores[position]!;
            if (score >= LOCAL_SEARCH_MEANING_THRESHOLD) add(entry, { matchedBy: ["meaning"], score });
          } else if (entry.frames?.length || entry.segments?.length) {
            const moments = findMediaMoments({
              query: request.query,
              queryVector: query,
              frames: entry.identity === model.model ? entry.frames : undefined,
              segments: entry.segmentIdentity === model.model ? entry.segments : undefined,
            }).filter((moment) => moment.matchedBy.includes("meaning"));
            const existing = byPath.get(entry.path)?.moments ?? [];
            if (moments.length > 0) {
              const merged = [...existing];
              for (const moment of moments) {
                // One span that matched its words and its meaning is one moment, labelled both ways.
                const seen = merged.find((other) => other.source === moment.source && other.timeSeconds === moment.timeSeconds);
                if (seen) seen.matchedBy = [...new Set([...seen.matchedBy, ...moment.matchedBy])];
                else merged.push(moment);
              }
              merged.sort((left, right) => {
                const literal = (moment: typeof left) => (moment.matchedBy.includes("text") ? 1 : 0);
                return literal(right) - literal(left) || left.timeSeconds - right.timeSeconds;
              });
              add(entry, { matchedBy: ["meaning"], score: moments[0]!.score ?? 0, moments: merged.slice(0, LOCAL_SEARCH_MAX_MOMENTS), ...(existing.length === 0 ? { frameTimeSeconds: moments[0]!.timeSeconds } : {}) });
            }
          }
        }
      } else if ("model" in model) {
        meaningReason = "No file has been indexed with the meaning model yet.";
      } else if (deps.textMeaning) {
        const nlResult = await searchEntriesWithTextFallback({
          entries,
          inside,
          query: request.query,
          owner: loadedIndex,
          port: deps.textMeaning,
          add,
          existingMoments: (path) => byPath.get(path)?.moments ?? [],
        });
        if (nlResult.meaningUsed) {
          meaningUsed = true;
          meaningReason = nlResult.meaningReason;
        }
      }
      const results = [...byPath.values()]
        .sort((left, right) => {
          const literal = (result: LocalSearchResult) => (result.matchedBy.includes("name") || result.matchedBy.includes("text") ? 1 : 0);
          return literal(right) - literal(left) || (right.score ?? 0) - (left.score ?? 0) || left.path.localeCompare(right.path);
        })
        .slice(0, limit);
      lastResults = new Set(results.map((result) => result.path));
      return { results, meaningUsed, ...(meaningReason ? { meaningReason } : {}) };
    },

    isSearchResult(path) {
      return lastResults.has(path);
    },

    async idle() {
      await pass?.done;
    },

    dispose() {
      pass?.controller.abort();
    },
  };
}
