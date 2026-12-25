// Voice input in the terminal CLI (specs/cli-voice.md): the helper process, the on/off setting and
// the one dictation in flight. The TUI owns the draft; this module never sends anything anywhere.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  voiceHelperPermissionResultSchema,
  voiceHelperStatusResultSchema,
  type VoiceHelperEvent,
  type VoicePermissionKind,
} from "@orvlet/shared";
import {
  createVoiceHelperClient,
  VoiceHelperError,
  type VoiceHelperClient,
} from "@orvlet/shared/node/voice-helper-client";
import { connectEngineRealtimeTranscription } from "@orvlet/shared/node/engine-realtime-transcription";
import { orvletCliDir } from "../serve/config-files.js";
import { writeJsonFileAtomic } from "../serve/file-io.js";
import {
  createPrivateVoiceEngine,
  LOCAL_WHISPER_MODELS_MISSING,
  resolveCliVoiceEngine,
  type PrivateVoiceEngine,
} from "./cli-voice-engine.js";
import { runLocalWhisperDictation, VOICE_CANCELLED } from "./cli-voice-whisper.js";
import { dictateThroughRemoteMic, readRemoteMicConnection, REMOTE_MIC_PERMISSION_NOTE } from "./cli-voice-remote-client.js";

export const VOICE_PAUSE_MS = 2_500;
export const VOICE_MAX_MS = 60_000;
export const VOICE_OFF_MESSAGE = "Voice input is off. Turn it on with /voice on.";
export const VOICE_NO_HELPER_MESSAGE =
  "Voice input needs the Orvlet app's voice helper (install Orvlet, or set ORVLET_VOICE_HELPER).";
const TERMINAL_APPS: Readonly<Record<string, string>> = {
  Apple_Terminal: "Terminal",
  "iTerm.app": "iTerm",
  vscode: "Visual Studio Code",
  WezTerm: "WezTerm",
  ghostty: "Ghostty",
  WarpTerminal: "Warp",
  kitty: "kitty",
  alacritty: "Alacritty",
  Hyper: "Hyper",
  Tabby: "Tabby",
};

/**
 * Apps by the bundle identifier macOS records for the processes they start (`__CFBundleIdentifier`).
 * Cursor and Windsurf are Visual Studio Code forks that also set TERM_PROGRAM=vscode, so they are
 * told apart here first.
 */
const TERMINAL_BUNDLES: Readonly<Record<string, string>> = {
  "com.todesktop.230313mzl4w4u92": "Cursor",
  "com.exafunction.windsurf": "Windsurf",
  "com.vscodium": "VSCodium",
  "com.microsoft.VSCode": "Visual Studio Code",
  "com.microsoft.VSCodeInsiders": "Visual Studio Code - Insiders",
};

/** The app macOS asks about: the terminal that runs the CLI (specs/cli-voice.md). */
export function terminalAppName(env: NodeJS.ProcessEnv): string {
  const bundle = TERMINAL_BUNDLES[env.__CFBundleIdentifier?.trim() ?? ""];
  if (bundle) return bundle;
  const program = env.TERM_PROGRAM?.trim() ?? "";
  if (program === "vscode" && env.CURSOR_TRACE_ID) return "Cursor";
  return TERMINAL_APPS[program] ?? (env.KITTY_WINDOW_ID ? "kitty" : "your terminal app");
}

export function voicePermissionMessage(
  env: NodeJS.ProcessEnv,
  permission: VoicePermissionKind = "microphone",
): string {
  const isSpeechRecognition = permission === "speechRecognition";
  const resource = isSpeechRecognition ? "Speech Recognition" : "Microphone";
  const access = isSpeechRecognition ? "Speech recognition access" : "Microphone access";
  return `${access} is needed. Run /voice allow, or allow ${terminalAppName(env)} in System Settings → Privacy & Security → ${resource}.`;
}
export const VOICE_CANCELLED_MESSAGE = VOICE_CANCELLED;

export type VoiceDictationResult = { text: string } | { message: string };
type VoicePermissionSetupResult =
  | { kind: "ready" }
  | { kind: "permission"; permission: VoicePermissionKind }
  | { kind: "invalid" };

export interface CliVoice {
  command(action: "on" | "off" | "allow"): Promise<string>;
  dictate(options: {
    signal: AbortSignal;
    onPartial(text: string): void;
  }): Promise<VoiceDictationResult>;
  /** Cancels a dictation and ends the private Orvlet Engine (CLI exit). */
  dispose(): Promise<void>;
}

export interface CliVoiceOptions {
  env: NodeJS.ProcessEnv;
  pauseMs?: number;
  maxMs?: number;
  logger?: { info(message: string): void; warn(message: string): void };
  /** The private Orvlet Engine for local Whisper (specs/cli-voice.md); created on demand by default. */
  voiceEngine?: PrivateVoiceEngine;
}

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** The helper to run, or null (specs/cli-voice.md, "Helper"). */
export async function resolveCliVoiceHelper(env: NodeJS.ProcessEnv): Promise<string | null> {
  const configured = env.ORVLET_VOICE_HELPER?.trim();
  if (configured)
    return isAbsolute(configured) && (await executable(configured)) ? configured : null;
  const home = env.HOME?.trim() || homedir();
  for (const app of ["/Applications/Orvlet.app", join(home, "Applications", "Orvlet.app")]) {
    const candidate = join(app, "Contents", "Resources", "voice", "orvlet-voice");
    if (await executable(candidate)) return candidate;
  }
  return null;
}

function settingsPath(env: NodeJS.ProcessEnv): string {
  return join(orvletCliDir(env), "voice.json");
}

export async function readCliVoiceEnabled(env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(settingsPath(env), "utf8")) as { enabled?: unknown };
    return parsed.enabled === true;
  } catch {
    return false;
  }
}

const SILENT_LOGGER = { info: () => {}, warn: () => {} };

/** Waits for the end of an utterance: a pause after the first words, the time limit or a cancel. */
function waitForUtterance(input: {
  signal: AbortSignal;
  lastChange: () => number;
  ended: Promise<void>;
  pauseMs: number;
  maxMs: number;
}): Promise<"done" | "cancel"> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const finish = (outcome: "done" | "cancel") => {
      clearInterval(timer);
      input.signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = () => finish("cancel");
    const timer = setInterval(() => {
      const now = Date.now();
      const last = input.lastChange();
      if ((last > 0 && now - last >= input.pauseMs) || now - startedAt >= input.maxMs)
        finish("done");
    }, 100);
    input.signal.addEventListener("abort", onAbort, { once: true });
    void input.ended.then(() => finish("done"));
    if (input.signal.aborted) finish("cancel");
  });
}

export function createCliVoice(options: CliVoiceOptions): CliVoice {
  const pauseMs = options.pauseMs ?? VOICE_PAUSE_MS;
  const maxMs = options.maxMs ?? VOICE_MAX_MS;
  const logger = options.logger ?? SILENT_LOGGER;
  let inFlight: AbortController | null = null;
  let voiceEngine = options.voiceEngine ?? null;
  const engine = (): PrivateVoiceEngine =>
    (voiceEngine ??= createPrivateVoiceEngine({ env: options.env, logger }));

  async function withHelper<T>(
    onEvent: (event: VoiceHelperEvent) => void,
    body: (client: VoiceHelperClient) => Promise<T>,
  ): Promise<T | { message: string }> {
    const path = await resolveCliVoiceHelper(options.env);
    if (!path) return { message: VOICE_NO_HELPER_MESSAGE };
    const client = createVoiceHelperClient({ executablePath: path, logger, onEvent });
    try {
      return await body(client);
    } finally {
      // Stop the helper at once so the microphone is released (specs/cli-voice.md).
      await client.terminate("cancelled", "Voice input ended.");
    }
  }

  return {
    async command(action) {
      if (action === "on" || action === "off") {
        await writeJsonFileAtomic(settingsPath(options.env), {
          version: 1,
          enabled: action === "on",
        });
        return action === "on"
          ? "Voice input is on. Use /voice to dictate into the draft or /voice send to send it; run /voice allow if voice permissions are not allowed yet."
          : "Voice input is off.";
      }
      if (!(await readCliVoiceEnabled(options.env))) return VOICE_OFF_MESSAGE;
      // Remote dictation: permissions belong to the Mac (specs/cli-voice.md, row 1685).
      if (await readRemoteMicConnection(options.env)) return REMOTE_MIC_PERMISSION_NOTE;
      const result = await withHelper<VoicePermissionSetupResult>(
        () => {},
        async (client) => {
          const status = voiceHelperStatusResultSchema.safeParse(
            await client.request("status", { language: "system" }),
          );
          if (!status.success) return { kind: "invalid" };

          let microphone = status.data.microphone;
          if (microphone !== "granted" && microphone !== "notRequired") {
            const requested = voiceHelperPermissionResultSchema.safeParse(
              await client.request(
                "requestPermission",
                { kind: "microphone" },
                { timeoutMs: 120_000 },
              ),
            );
            if (!requested.success) return { kind: "invalid" };
            microphone = requested.data.status;
          }
          if (microphone !== "granted" && microphone !== "notRequired") {
            return { kind: "permission", permission: "microphone" };
          }

          // SFSpeechRecognizer on macOS 14–25 needs separate consent. SpeechAnalyzer on macOS 26+
          // reports notRequired, so do not issue an unnecessary permission request there.
          let speechRecognition = status.data.speechRecognition;
          if (speechRecognition === "notDetermined") {
            const requested = voiceHelperPermissionResultSchema.safeParse(
              await client.request(
                "requestPermission",
                { kind: "speechRecognition" },
                { timeoutMs: 120_000 },
              ),
            );
            if (!requested.success) return { kind: "invalid" };
            speechRecognition = requested.data.status;
          }
          if (speechRecognition !== "granted" && speechRecognition !== "notRequired") {
            return { kind: "permission", permission: "speechRecognition" };
          }
          return { kind: "ready" };
        },
      );
      if (!("kind" in result)) return result.message;
      if (result.kind === "invalid") return "The voice helper answered in an unexpected way.";
      if (result.kind === "permission")
        return voicePermissionMessage(options.env, result.permission);
      return "Voice permissions are ready.";
    },

    async dictate({ signal, onPartial }) {
      if (!(await readCliVoiceEnabled(options.env))) return { message: VOICE_OFF_MESSAGE };
      // A second dictation cancels the first (one microphone).
      inFlight?.abort();
      const own = new AbortController();
      inFlight = own;
      const stop = AbortSignal.any([signal, own.signal]);
      // A saved remote-mic connection dictates with the Mac's microphone over the user's tunnel.
      const remote = await readRemoteMicConnection(options.env);
      if (remote) {
        try {
          return await dictateThroughRemoteMic(remote, { signal: stop, onPartial });
        } finally {
          if (inFlight === own) inFlight = null;
        }
      }
      const session = randomUUID();
      let text = "";
      let lastChange = 0;
      let terminal: Extract<VoiceHelperEvent, { event: "ended" }> | undefined;
      const terminalFailure = (): VoiceDictationResult | undefined => {
        if (stop.aborted || terminal?.reason === "cancelled" || terminal?.reason === "superseded")
          return { message: VOICE_CANCELLED_MESSAGE };
        if (terminal?.reason === "error")
          return { message: terminal.error?.message || "Voice recognition failed." };
        return undefined;
      };
      let markEnded: () => void = () => {};
      const ended = new Promise<void>((resolve) => {
        markEnded = resolve;
      });
      // Orvlet's Settings → Voice decides the recognizer (specs/cli-voice.md, "Transcription engine").
      const choice = resolveCliVoiceEngine(options.env);
      if (choice.kind === "localWhisperMissingModels") {
        if (inFlight === own) inFlight = null;
        return { message: LOCAL_WHISPER_MODELS_MISSING };
      }
      if (choice.kind === "localWhisper") {
        let route: (event: VoiceHelperEvent) => void = () => {};
        try {
          return await withHelper<VoiceDictationResult>(
            (event) => route(event),
            (client) =>
              runLocalWhisperDictation({
                client,
                session,
                signal: stop,
                engine: engine(),
                whisperModelPath: choice.whisperModelPath,
                vadModelPath: choice.vadModelPath,
                pauseMs,
                maxMs,
                onPartial,
                permissionMessage: () => voicePermissionMessage(options.env),
                setHelperEventHandler: (handler) => {
                  route = handler;
                },
                connect: connectEngineRealtimeTranscription,
              }),
          );
        } catch (error) {
          return { message: error instanceof Error ? error.message : String(error) };
        } finally {
          if (inFlight === own) inFlight = null;
        }
      }
      try {
        const result = await withHelper(
          (event) => {
            if (event.session !== session || terminal || stop.aborted) return;
            if (event.event === "transcript") {
              text = event.text;
              lastChange = Date.now();
              onPartial(text);
            } else if (event.event === "ended") {
              terminal = event;
              text = event.text;
              markEnded();
            }
          },
          async (client): Promise<VoiceDictationResult> => {
            const status = voiceHelperStatusResultSchema.safeParse(
              await client.request("status", { language: "system" }),
            );
            if (!status.success)
              return { message: "The voice helper answered in an unexpected way." };
            if (status.data.microphone !== "granted" && status.data.microphone !== "notRequired") {
              return { message: voicePermissionMessage(options.env) };
            }
            if (
              status.data.speechRecognition !== "granted" &&
              status.data.speechRecognition !== "notRequired"
            ) {
              return { message: voicePermissionMessage(options.env, "speechRecognition") };
            }
            if (stop.aborted) return { message: VOICE_CANCELLED_MESSAGE };
            await client.request("start", {
              session,
              language: "system",
              punctuation: true,
              mode: "recognize",
            });
            const outcome = await waitForUtterance({
              signal: stop,
              lastChange: () => lastChange,
              ended,
              pauseMs,
              maxMs,
            });
            if (outcome === "cancel") {
              await client.request("cancel", { session }).catch(() => undefined);
              return { message: VOICE_CANCELLED_MESSAGE };
            }
            const failure = terminalFailure();
            if (failure) return failure;
            const stopped = (await client.request("stop", { session }).catch((error: unknown) => {
              // An absent session is successful only when its terminal event proved success.
              if (
                error instanceof VoiceHelperError &&
                error.code === "no_session" &&
                (terminal?.reason === "stopped" ||
                  terminal?.reason === "timeLimit" ||
                  terminal?.reason === "endOfAudio")
              )
                return { text: terminal.text };
              throw error;
            })) as { text?: string };
            const finalFailure = terminalFailure();
            if (finalFailure) return finalFailure;
            const final = (stopped.text || text).trim();
            return final ? { text: final } : { message: "Nothing was heard." };
          },
        );
        return result;
      } catch (error) {
        return { message: error instanceof Error ? error.message : String(error) };
      } finally {
        if (inFlight === own) inFlight = null;
      }
    },

    async dispose() {
      inFlight?.abort();
      await voiceEngine?.dispose();
    },
  };
}
