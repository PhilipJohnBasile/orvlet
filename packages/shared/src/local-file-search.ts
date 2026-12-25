// Local file search (specs/local-file-search.md): settings, status and results shared by the Local
// Host and the dialog. Pure.
import { z } from "zod";

export const LOCAL_SEARCH_MAX_FOLDERS = 20;
export const LOCAL_SEARCH_MAX_FILES = 20_000;
export const LOCAL_SEARCH_MAX_RESULTS = 50;
export const LOCAL_SEARCH_TEXT_CHARS = 64 * 1024;
export const LOCAL_SEARCH_VIDEO_FRAMES = 12;
export const LOCAL_SEARCH_MEANING_THRESHOLD = 0.2;
/** Text-to-text cosine in the shared space runs higher than image-to-text, so transcript segments use a higher floor. */
export const LOCAL_SEARCH_SEGMENT_THRESHOLD = 0.6;
/** Segment text is cut here before embedding: CLIP reads about 77 tokens. */
export const LOCAL_SEARCH_SEGMENT_TEXT_CHARS = 300;
export const LOCAL_SEARCH_MAX_SEGMENTS = 2_000;
export const LOCAL_SEARCH_MAX_TRANSCRIBE_SECONDS = 2 * 60 * 60;
export const LOCAL_SEARCH_MAX_MOMENTS = 5;

const absolutePath = z
  .string()
  .min(2)
  .max(4096)
  .refine((value) => value.startsWith("/") && !value.includes("\0"), "must be an absolute path");

export const localSearchSettingsSchema = z
  .object({
    enabled: z.boolean(),
    folders: z.array(absolutePath).max(LOCAL_SEARCH_MAX_FOLDERS),
  })
  .strict();
export type LocalSearchSettings = z.infer<typeof localSearchSettingsSchema>;

export type LocalSearchKind = "document" | "image" | "video" | "audio";

const DOCUMENT_TEXT = new Set(["txt", "md", "markdown", "csv", "json", "yaml", "yml", "html", "htm", "log", "rtf"]);
const DOCUMENT_OTHER = new Set(["pdf", "docx", "pptx", "xlsx"]);
const IMAGE = new Set(["jpg", "jpeg", "png", "gif", "webp", "heic", "tiff", "bmp"]);
const VIDEO = new Set(["mp4", "mov", "m4v"]);
const AUDIO = new Set(["mp3", "m4a", "wav", "aac", "flac", "ogg", "opus"]);

export function localSearchExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** The kind of a file by its extension, or undefined when it is not indexed. Pure. */
export function localSearchKind(name: string): LocalSearchKind | undefined {
  const extension = localSearchExtension(name);
  if (DOCUMENT_TEXT.has(extension) || DOCUMENT_OTHER.has(extension)) return "document";
  if (IMAGE.has(extension)) return "image";
  if (VIDEO.has(extension)) return "video";
  if (AUDIO.has(extension)) return "audio";
  return undefined;
}

export function isPlainTextDocument(name: string): boolean {
  return DOCUMENT_TEXT.has(localSearchExtension(name));
}

export type LocalSearchMatch = "name" | "text" | "meaning";

/** A place in a video or podcast that matched: a spoken segment or a frame. */
export interface LocalSearchMoment {
  timeSeconds: number;
  endSeconds?: number;
  source: "transcript" | "frame";
  matchedBy: Array<"text" | "meaning">;
  /** The spoken words, for a transcript moment. */
  text?: string;
  score?: number;
}

export interface LocalSearchResult {
  path: string;
  name: string;
  kind: LocalSearchKind;
  matchedBy: LocalSearchMatch[];
  /** Meaning similarity (cosine), when it matched by meaning. */
  score?: number;
  /** For a video matched by meaning: the time of the best frame. */
  frameTimeSeconds?: number;
  /** For a text match: the line around the first occurrence. */
  snippet?: string;
  /** For a video or podcast: the best matching moments, exact transcript hits first. */
  moments?: LocalSearchMoment[];
}

export interface LocalSearchStatus {
  settings: LocalSearchSettings;
  indexing: boolean;
  files: { document: number; image: number; video: number; audio: number };
  /** Entries with meaning vectors for the current model. */
  withMeaning: number;
  meaning: { available: boolean; model?: string; reason?: string };
  lastPass?: { finishedAt: number; stopped: boolean; errors: number };
}

export interface LocalSearchResponse {
  results: LocalSearchResult[];
  meaningUsed: boolean;
  meaningReason?: string;
}

export const localSearchQuerySchema = z
  .object({ query: z.string().trim().min(1).max(500), limit: z.number().int().min(1).max(LOCAL_SEARCH_MAX_RESULTS).optional() })
  .strict();

/** Cosine similarity of two vectors of the same length. Pure. */
export function cosineSimilarity(left: ArrayLike<number>, right: ArrayLike<number>): number {
  if (left.length !== right.length || left.length === 0) return 0;
  let dot = 0;
  let a = 0;
  let b = 0;
  for (let index = 0; index < left.length; index += 1) {
    const x = left[index]!;
    const y = right[index]!;
    dot += x * y;
    a += x * x;
    b += y * y;
  }
  return a > 0 && b > 0 ? dot / Math.sqrt(a * b) : 0;
}

/** Every query word appears in the name. Pure. */
export function nameMatches(name: string, query: string): boolean {
  const lower = name.toLowerCase();
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  return words.length > 0 && words.every((word) => lower.includes(word));
}

/** The line around the first case-insensitive occurrence, or undefined. Pure. */
export function textSnippet(text: string, query: string): string | undefined {
  const index = text.toLowerCase().indexOf(query.trim().toLowerCase());
  if (index < 0) return undefined;
  const start = Math.max(0, text.lastIndexOf("\n", index) + 1, index - 80);
  const lineEnd = text.indexOf("\n", index);
  const end = Math.min(lineEnd < 0 ? text.length : lineEnd, index + query.length + 120);
  return text.slice(start, end).replace(/\s+/gu, " ").trim();
}
