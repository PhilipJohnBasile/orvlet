// Forced alignment of untimed lyrics through a selected alignment route
// (specs/music-video-assembly.md "Lyric alignment"). The route is the Orvlet Engine's
// `POST /v1/audio/alignments` (Whisper forced alignment over a supplied transcript, at most 30 s of
// audio per request). The track is aligned window by window: each window sends the next lines and
// accepts only lines whose every word was heard inside the window, so a line is never stretched over
// audio that does not contain it. Lines that are never heard keep estimated timing and are reported.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTool } from "./ffmpeg.js";
import type { LyricLine } from "./lyrics.js";
import { type Route, RouteError, authHeaders, describeFailure } from "./routes.js";

export interface AlignedWord {
  readonly text: string;
  readonly start: number | null;
  readonly end: number | null;
}

export type WindowAligner = (windowStartSec: number, windowLengthSec: number, transcript: string) => Promise<readonly AlignedWord[]>;

export interface LyricAlignmentReport {
  readonly route: "local" | "external";
  readonly model: string;
  readonly windowSec: number;
  readonly windows: number;
  readonly linesAligned: number;
  readonly linesTotal: number;
  readonly wordsMatched: number;
  readonly wordsTotal: number;
  readonly unalignedLineIds: string[];
  readonly vocalStem?: {
    readonly route: "mlx-mel-roformer";
    readonly model: string;
    readonly weightsSha256: string;
    readonly helperSha256: string;
    /** Relative to the project file. */
    readonly path: string;
    readonly sha256: string;
    readonly chunks: number;
    readonly seconds: number;
    readonly limits: string;
  };
}

export const ALIGN_WINDOW_SEC = 28;
const MAX_LINES_PER_WINDOW = 12;
const END_MARGIN_SEC = 0.35;

/** Matches the engine: a token without a letter or digit attaches to the previous word. */
export function suppliedWords(text: string): string[] {
  const words: string[] = [];
  let prefix = "";
  for (const part of text.split(/\p{White_Space}+/u).filter(Boolean)) {
    if (!/[\p{L}\p{N}]/u.test(part.normalize("NFD"))) {
      if (words.length > 0) words[words.length - 1] += part;
      else prefix += part;
    } else {
      words.push(prefix + part);
      prefix = "";
    }
  }
  return words;
}

const round = (value: number): number => Number(value.toFixed(3));

export async function alignLyricLines(input: {
  readonly lines: readonly LyricLine[];
  readonly durationSec: number;
  readonly align: WindowAligner;
  readonly windowSec?: number;
}): Promise<{ lines: LyricLine[]; aligned: Set<string>; windows: number; wordsMatched: number; wordsTotal: number; routeRefusals: string[] }> {
  const windowSec = input.windowSec ?? ALIGN_WINDOW_SEC;
  const lines = input.lines;
  const result = new Map<string, { startSec: number; endSec: number }>();
  const wordCounts = lines.map((line) => suppliedWords(line.text).length);
  let next = 0;
  let cursor = 0;
  let windows = 0;
  let wordsMatched = 0;
  let guard = 0;
  const routeRefusals: string[] = [];
  while (next < lines.length && cursor < input.durationSec - 0.5 && guard < 400) {
    guard += 1;
    const length = Math.min(windowSec, input.durationSec - cursor);
    const reachesEnd = cursor + length >= input.durationSec - 0.01;
    // Candidate lines: those whose even-spread estimate starts inside the window (the estimate only sizes the batch).
    let count = 0;
    while (next + count < lines.length && count < MAX_LINES_PER_WINDOW && ((lines[next + count] as LyricLine).startSec < cursor + length || count === 0)) count += 1;
    let accepted = 0;
    for (let attempt = count; attempt >= 1 && accepted === 0; attempt = attempt > 1 ? Math.max(1, Math.floor(attempt / 2)) : 0) {
      const batch = lines.slice(next, next + attempt);
      const transcript = batch.map((line) => line.text).join("\n");
      windows += 1;
      let words: readonly AlignedWord[];
      try {
        words = await input.align(cursor, length, transcript);
      } catch (error) {
        if (error instanceof RouteError && /unreachable|could not be reached/u.test(error.message)) throw error;
        if (error instanceof RouteError && !routeRefusals.includes(error.message)) routeRefusals.push(error.message);
        words = [];
      }
      let offset = 0;
      for (const [index, line] of batch.entries()) {
        const count2 = wordCounts[next + index] as number;
        const mine = words.slice(offset, offset + count2);
        offset += count2;
        const timed = mine.filter((word) => word.start !== null && word.end !== null);
        const complete = mine.length === count2 && timed.length === count2;
        if (!complete) break; // lines are sequential: stop at the first line not fully heard
        const start = Math.min(...timed.map((w) => w.start as number));
        const end = Math.max(...timed.map((w) => w.end as number));
        if (!reachesEnd && end > length - END_MARGIN_SEC) break; // may be cut by the window edge: retry in the next window
        result.set(line.id, { startSec: round(cursor + start), endSec: round(cursor + end) });
        wordsMatched += count2;
        accepted += 1;
      }
    }
    if (accepted > 0) {
      next += accepted;
      const last = result.get((lines[next - 1] as LyricLine).id) as { endSec: number };
      cursor = Math.max(cursor + 1, last.endSec - 0.2);
    } else if (reachesEnd) {
      // Nothing heard in the final window: the remaining lines stay estimated.
      break;
    } else {
      // Instrumental or unmatched stretch: move on by half a window, keeping the lines for later.
      cursor += windowSec / 2;
    }
  }
  const aligned = new Set(result.keys());
  const out: LyricLine[] = lines.map((line) => {
    const timing = result.get(line.id);
    return timing === undefined ? line : { ...line, startSec: timing.startSec, endSec: timing.endSec };
  });
  const wordsTotal = wordCounts.reduce((sum, value) => sum + value, 0);
  return { lines: out, aligned, windows, wordsMatched, wordsTotal, routeRefusals };
}

/** Turns the aligned lines into a monotonic, non-overlapping timeline; unaligned lines keep estimates only where they fit. */
export function settleTimeline(lines: readonly LyricLine[], aligned: ReadonlySet<string>, durationSec: number): LyricLine[] {
  const out: LyricLine[] = [];
  let previousEnd = 0;
  for (const [index, line] of lines.entries()) {
    if (aligned.has(line.id)) {
      const start = Math.max(line.startSec, previousEnd);
      const end = Math.min(durationSec, Math.max(line.endSec, start + 0.05));
      out.push({ ...line, startSec: round(start), endSec: round(end) });
      previousEnd = end;
      continue;
    }
    // Unaligned: sit between the neighbours' real times.
    const nextAligned = lines.slice(index + 1).find((candidate) => aligned.has(candidate.id));
    const start = Math.max(previousEnd, line.startSec);
    const limit = nextAligned === undefined ? durationSec : nextAligned.startSec;
    const end = Math.min(limit, Math.max(start + 0.05, line.endSec));
    if (end - start < 0.05) continue; // no room: dropped from the timeline, reported as unaligned
    out.push({ ...line, startSec: round(start), endSec: round(end) });
    previousEnd = end;
  }
  return out;
}

/** The engine's alignment route for one window of the track. */
export function engineWindowAligner(options: {
  readonly route: Route;
  readonly audioFile: string;
  readonly modelPath: string;
  readonly fetchImpl?: typeof fetch;
  readonly onRequest?: () => void;
}): WindowAligner {
  const fetchImpl = options.fetchImpl ?? fetch;
  return async (windowStartSec, windowLengthSec, transcript) => {
    const work = await mkdtemp(join(tmpdir(), "orvlet-mv-align-"));
    try {
      const wav = join(work, "window.wav");
      await runTool("ffmpeg", [
        "-v", "error", "-y", "-ss", String(windowStartSec), "-t", String(windowLengthSec), "-i", options.audioFile,
        "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav,
      ]);
      const form = new FormData();
      form.append("model", options.modelPath);
      form.append("transcript", transcript);
      form.append("response_format", "json");
      form.append("file", new Blob([new Uint8Array(await readFile(wav))]), "window.wav");
      options.onRequest?.();
      let response: Response;
      try {
        response = await fetchImpl(`${options.route.baseUrl}/v1/audio/alignments`, {
          method: "POST",
          headers: authHeaders(options.route),
          body: form,
          redirect: "error",
          signal: AbortSignal.timeout(15 * 60_000),
        });
      } catch (error) {
        throw new RouteError(`The alignment route ${options.route.host} could not be reached: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!response.ok) throw new RouteError(`The alignment route refused the window (${await describeFailure(response)}).`);
      const json = (await response.json().catch(() => undefined)) as { words?: { text?: unknown; start?: unknown; end?: unknown }[] } | undefined;
      if (!Array.isArray(json?.words)) throw new RouteError("The alignment route answered without word timings.");
      if (json.words.length !== suppliedWords(transcript).length) throw new RouteError("The alignment route returned a different number of words than were supplied.");
      return json.words.map((word) => ({
        text: String(word.text ?? ""),
        start: typeof word.start === "number" ? word.start : null,
        end: typeof word.end === "number" ? word.end : null,
      }));
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  };
}
