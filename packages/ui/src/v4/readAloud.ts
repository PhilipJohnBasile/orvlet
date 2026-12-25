// Read aloud for assistant turns (specs/task-quick-actions.md §7). Uses the Web Speech API with
// local system voices only (`localService`), or an Orvlet Engine voice rendered on this Mac, so the
// text never leaves the computer. One turn speaks at a time; this module is the single owner of
// that state.
import { tapAudioElement, type SpectrumTap } from "@/lib/audioSpectrum.js";
import { useSyncExternalStore } from "react";
import { markdownToPlainText, stripInlineMarkdown } from "./assistantCopyFormats.js";

/** Chromium stops an utterance after about 15 seconds, so text is spoken in sentence-sized chunks. */
export const READ_ALOUD_CHUNK_CHARS = 220;
/** Orvlet Engine chunks: short enough that the first one plays quickly, at most the engine's limit. */
export const ENGINE_READ_ALOUD_CHUNK_CHARS = 600;

export type ExpressiveSpeechKind = "body" | "heading" | "warning" | "list" | "code-summary";

export interface ExpressiveSpeechChunk {
  kind: ExpressiveSpeechKind;
  text: string;
  rate: number;
  pitch: number;
}

const SPEECH_PRESETS: Record<ExpressiveSpeechKind, Pick<ExpressiveSpeechChunk, "rate" | "pitch">> = {
  body: { rate: 1, pitch: 1 },
  heading: { rate: 0.88, pitch: 0.94 },
  warning: { rate: 0.82, pitch: 0.9 },
  list: { rate: 1.12, pitch: 1.04 },
  "code-summary": { rate: 1, pitch: 1 },
};

function hasExplicitWarningLabel(text: string): boolean {
  const plain = stripInlineMarkdown(text).trim();
  return /^(?:⚠(?:️)?\s*)?(?:warning|error)(?:\s*[:!—-]\s*|\s|$)/iu.test(plain);
}

function removeWarningSymbol(text: string): string {
  return text.replace(/^\s*⚠(?:️)?\s*/u, "");
}

/**
 * Keeps explicit Markdown structure long enough to choose deterministic local speech parameters.
 * It does not infer emotion or urgency from ordinary prose. Fenced code is summarized, never read.
 */
export function prepareExpressiveReadAloud(
  markdown: string,
  maxChars: number = READ_ALOUD_CHUNK_CHARS,
): ExpressiveSpeechChunk[] {
  const output: ExpressiveSpeechChunk[] = [];
  let currentKind: ExpressiveSpeechKind | null = null;
  let currentLines: string[] = [];
  let fenceMarker: string | null = null;
  let inIndentedCode = false;

  const push = (kind: ExpressiveSpeechKind, text: string) => {
    const plain = markdownToPlainText(text);
    for (const chunk of splitSpeechChunks(plain, maxChars)) {
      output.push({ kind, text: chunk, ...SPEECH_PRESETS[kind] });
    }
  };
  const flush = () => {
    if (currentKind && currentLines.length > 0) push(currentKind, currentLines.join("\n"));
    currentKind = null;
    currentLines = [];
  };
  const addLine = (kind: ExpressiveSpeechKind, text: string) => {
    if (kind !== currentKind) flush();
    currentKind = kind;
    currentLines.push(text);
  };
  const addCodeSummary = () => {
    flush();
    output.push({ kind: "code-summary", text: "Code block omitted.", ...SPEECH_PRESETS["code-summary"] });
  };

  for (const line of markdown.replace(/\r\n?/gu, "\n").split("\n")) {
    const unquoted = line.replace(/^\s{0,3}>\s?/u, "");
    const fence = unquoted.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/u);
    if (fenceMarker) {
      const close = unquoted.match(/^\s{0,3}(`{3,}|~{3,})\s*$/u);
      if (close && close[1]![0] === fenceMarker[0] && close[1]!.length >= fenceMarker.length) {
        fenceMarker = null;
        addCodeSummary();
      }
      continue;
    }
    if (inIndentedCode) {
      if (!unquoted.trim() || /^(?: {4}|\t)/u.test(unquoted)) continue;
      inIndentedCode = false;
      addCodeSummary();
    }
    if (fence) {
      flush();
      fenceMarker = fence[1]!;
      continue;
    }
    if (/^(?: {4}|\t)\S/u.test(unquoted)) {
      flush();
      inIndentedCode = true;
      continue;
    }
    if (!unquoted.trim()) {
      flush();
      continue;
    }

    // Strip a blockquote marker before classifying explicit labels or Markdown structure.
    const heading = unquoted.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u);
    const list = unquoted.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+)$/u);
    if (heading) {
      const content = removeWarningSymbol(heading[1]!);
      addLine(hasExplicitWarningLabel(content) ? "warning" : "heading", content);
    } else if (list) {
      const content = removeWarningSymbol(list[1]!.replace(/^\[[ xX]\]\s+/u, ""));
      addLine(hasExplicitWarningLabel(content) ? "warning" : "list", content);
    } else {
      const content = removeWarningSymbol(unquoted);
      addLine(hasExplicitWarningLabel(content) ? "warning" : "body", content);
    }
  }
  flush();
  if (fenceMarker) addCodeSummary();
  if (inIndentedCode) addCodeSummary();
  return output;
}

export interface VoiceLike {
  name: string;
  lang: string;
  localService: boolean;
  default: boolean;
}

/** Splits text at sentence ends and line breaks, merging short pieces and splitting long ones at words. */
export function splitSpeechChunks(text: string, maxChars: number = READ_ALOUD_CHUNK_CHARS): string[] {
  const sentences = text
    .replace(/\s*\n+\s*/gu, "\n")
    .split(/(?<=[.!?…:;])\s+|\n/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  const push = () => {
    if (current) chunks.push(current);
    current = "";
  };
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      push();
      let piece = "";
      for (const word of sentence.split(/\s+/u)) {
        if (piece && piece.length + 1 + word.length > maxChars) {
          chunks.push(piece);
          piece = "";
        }
        piece = piece ? `${piece} ${word}` : word.slice(0, maxChars);
      }
      if (piece) chunks.push(piece);
      continue;
    }
    if (current && current.length + 1 + sentence.length > maxChars) push();
    current = current ? `${current} ${sentence}` : sentence;
  }
  push();
  return chunks;
}

/**
 * A local voice for `language` (for example "en-US"): the system default local voice when it speaks
 * the language, else the first local voice of the language, else the first local English voice,
 * else any local voice. Network voices are never chosen.
 */
export function pickLocalVoice<T extends VoiceLike>(voices: readonly T[], language: string): T | null {
  const local = voices.filter((voice) => voice.localService);
  const base = language.toLowerCase().split(/[-_]/u)[0] ?? "en";
  const speaks = (voice: VoiceLike, prefix: string) => voice.lang.toLowerCase().replace("_", "-").startsWith(prefix);
  return (
    local.find((voice) => voice.default && speaks(voice, base)) ??
    local.find((voice) => speaks(voice, base)) ??
    local.find((voice) => speaks(voice, "en")) ??
    local[0] ??
    null
  );
}

export type ReadAloudStatus = "speaking" | "paused";

interface ReadAloudState {
  key: string | null;
  status: ReadAloudStatus | null;
}

let state: ReadAloudState = { key: null, status: null };
let generation = 0;
const listeners = new Set<() => void>();

function setState(next: ReadAloudState): void {
  state = next;
  for (const listener of listeners) listener();
}

function speechSynthesisOrNull(): SpeechSynthesis | null {
  return typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis : null;
}

export function hasLocalSpeechVoice(): boolean {
  const synthesis = speechSynthesisOrNull();
  return Boolean(synthesis?.getVoices().some((voice) => voice.localService));
}

/** Whether `key` is reading or paused right now. */
export function isReadingAloud(key: string): boolean {
  return state.key === key;
}

/** Plays one rendered chunk; `play` settles when it ended (or failed). */
export interface ReadAloudPlayer {
  play(): Promise<void>;
  pause(): void;
  resume(): void;
  stop(): void;
}

export type EngineSpeechRender = (
  text: string,
  speed: number,
  signal?: AbortSignal,
) => Promise<{ ok: true; audio: Uint8Array } | { ok: false; message: string }>;

/** The default player: an `<audio>` element on a `blob:` URL that is revoked after use. */
export function createAudioElementPlayer(
  audio: Uint8Array,
  /** `onPlay` receives the element as playback starts (the voice avatar reads its clock). */
  hooks?: { onPlay?(element: HTMLAudioElement): void },
): ReadAloudPlayer {
  const url = URL.createObjectURL(new Blob([new Uint8Array(audio)], { type: "audio/wav" }));
  const element = new Audio(url);
  if (hooks?.onPlay) element.addEventListener("playing", () => hooks.onPlay?.(element), { once: true });
  let settled = false;
  let spectrum: SpectrumTap | null = null;
  const release = () => {
    if (settled) return;
    settled = true;
    spectrum?.stop();
    element.pause();
    element.removeAttribute("src");
    URL.revokeObjectURL(url);
  };
  return {
    play: () =>
      new Promise<void>((resolve, reject) => {
        element.onended = () => {
          release();
          resolve();
        };
        element.onerror = () => {
          release();
          reject(new Error("The audio could not be played."));
        };
        // The live spectrum (row 2680) taps the element before it starts.
        spectrum = tapAudioElement(element);
        element.play().catch((error: unknown) => {
          // A pause right after play() interrupts the start; that is not a failure.
          if (error instanceof Error && error.name === "AbortError") return;
          release();
          reject(error instanceof Error ? error : new Error(String(error)));
        });
      }),
    pause: () => element.pause(),
    resume: () => void element.play().catch(() => undefined),
    stop: () => {
      release();
      // Settle a pending play() so its loop ends.
      element.onended?.(new Event("ended"));
    },
  };
}

let enginePlayer: ReadAloudPlayer | null = null;
let engineRenderController: AbortController | null = null;

function untilNotPaused(run: number): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (generation === run && state.status === "paused") return;
      listeners.delete(check);
      resolve();
    };
    listeners.add(check);
    check();
  });
}

export function stopReadAloud(): void {
  generation += 1;
  const renderController = engineRenderController;
  engineRenderController = null;
  renderController?.abort();
  speechSynthesisOrNull()?.cancel();
  const player = enginePlayer;
  enginePlayer = null;
  player?.stop();
  if (state.key !== null) setState({ key: null, status: null });
}

/**
 * Reads `text` for `key` with an Orvlet Engine voice: renders chunk by chunk (the next one while the
 * current one plays) and plays them in order. A failed render stops reading and reports the
 * engine's message; it never falls back to another voice.
 */
export function startEngineReadAloud(
  key: string,
  text: string,
  options: {
    render: EngineSpeechRender;
    onError(message: string): void;
    createPlayer?: (audio: Uint8Array) => ReadAloudPlayer;
  },
): boolean {
  const chunks = prepareExpressiveReadAloud(text, ENGINE_READ_ALOUD_CHUNK_CHARS);
  if (chunks.length === 0) return false;
  stopReadAloud();
  const run = generation;
  const createPlayer = options.createPlayer ?? createAudioElementPlayer;
  const render = (chunk: ExpressiveSpeechChunk) => {
    const controller = new AbortController();
    engineRenderController = controller;
    return options.render(chunk.text, chunk.rate, controller.signal)
      .catch((error: unknown) => ({
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      }))
      .finally(() => {
        if (engineRenderController === controller) engineRenderController = null;
      });
  };
  setState({ key, status: "speaking" });
  const finish = () => {
    if (generation !== run) return;
    enginePlayer = null;
    setState({ key: null, status: null });
  };
  void (async () => {
    let next: ReturnType<typeof render> | null = render(chunks[0]!);
    for (let index = 0; next; index += 1) {
      const result = await next;
      if (generation !== run) return;
      if (!result.ok) {
        finish();
        options.onError(result.message);
        return;
      }
      next = index + 1 < chunks.length ? render(chunks[index + 1]!) : null;
      // Paused while this chunk rendered: wait for Resume (or Stop) before playing it.
      await untilNotPaused(run);
      if (generation !== run) return;
      const player = createPlayer(result.audio);
      enginePlayer = player;
      try {
        await player.play();
      } catch (error) {
        if (generation !== run) return;
        finish();
        options.onError(error instanceof Error ? error.message : String(error));
        return;
      }
      if (generation !== run) return;
    }
    finish();
  })();
  return true;
}

/** Starts reading `text` for `key` (a turn); stops whatever was reading. False without a local voice. */
export function startReadAloud(key: string, text: string, language: string): boolean {
  const synthesis = speechSynthesisOrNull();
  const voice = synthesis ? pickLocalVoice(synthesis.getVoices(), language) : null;
  if (!synthesis || !voice) return false;
  const chunks = prepareExpressiveReadAloud(text);
  if (chunks.length === 0) return false;
  stopReadAloud();
  const run = generation;
  chunks.forEach((chunk, index) => {
    const utterance = new SpeechSynthesisUtterance(chunk.text);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    utterance.rate = chunk.rate;
    utterance.pitch = chunk.pitch;
    if (index === chunks.length - 1) {
      const finish = () => {
        if (generation === run) setState({ key: null, status: null });
      };
      utterance.onend = finish;
      utterance.onerror = finish;
    }
    synthesis.speak(utterance);
  });
  setState({ key, status: "speaking" });
  return true;
}

export function pauseReadAloud(): void {
  if (state.status !== "speaking") return;
  if (enginePlayer) enginePlayer.pause();
  else speechSynthesisOrNull()?.pause();
  setState({ ...state, status: "paused" });
}

export function resumeReadAloud(): void {
  if (state.status !== "paused") return;
  if (enginePlayer) enginePlayer.resume();
  else speechSynthesisOrNull()?.resume();
  setState({ ...state, status: "speaking" });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The read-aloud status of `key`, or null when another turn (or nothing) is reading. */
export function useReadAloudStatus(key: string): ReadAloudStatus | null {
  return useSyncExternalStore(
    subscribe,
    () => (state.key === key ? state.status : null),
    () => null,
  );
}

// Speech never outlives the page.
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", stopReadAloud);
}
