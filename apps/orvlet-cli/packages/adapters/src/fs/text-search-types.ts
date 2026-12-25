import { Worker } from "node:worker_threads";
import { type FileSystemSearchTextEntry, type FileSystemTextSearchOutputMode, type FileSystemSearchTextRequest } from "@orvlet/contracts";

export type RgArg = string;

export interface RipgrepBufferedResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RipgrepWorker = Pick<Worker, "once" | "terminate">;

export interface RipgrepWorkerData {
  args: string[];
  preopens: Record<string, string>;
  /** The resolved `ripgrep` module (a file URL), or the bare name when it could not be resolved. */
  ripgrepModule: string;
}

export interface SerializedWorkerError {
  code?: unknown;
  message?: string;
  name?: string;
  stack?: string;
}

export type RipgrepWorkerMessage =
  | { type: "result"; result: RipgrepBufferedResult }
  | { type: "error"; error: SerializedWorkerError };

export type RipgrepWorkerFactory = (workerData: RipgrepWorkerData) => RipgrepWorker;

export interface FileSearchCandidate {
  path: string;
  mtimeMs: number;
}

export interface TextSearchResult {
  matchCount: number;
  entries: FileSystemSearchTextEntry[];
}

export interface LineRange {
  start: number;
  end: number;
}

export interface OnlyMatchingMatches {
  matchCount: number;
  ranges: LineRange[];
  entriesByLine: Map<number, FileSystemSearchTextEntry[]>;
}

export interface RipgrepSearchPlan {
  args: RgArg[];
  outputRoot: string;
  preopens: Record<string, string>;
}

export interface ParsedTextSearch {
  entries: FileSystemSearchTextEntry[];
  files: string[];
  numMatches: number;
}

export interface FinishTextSearchParams {
  path: string;
  pattern: string;
  mode: FileSystemTextSearchOutputMode;
  startedAt: number;
  request: FileSystemSearchTextRequest;
  files: string[];
  entries: FileSystemSearchTextEntry[];
  numMatches: number;
}

export interface RipgrepJsonEvent {
  type?: string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    submatches?: Array<{ match?: { text?: string } }>;
    line_number?: number;
  };
}
