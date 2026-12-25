// Hermetic, bounded runs of the built voice helper for root tests (specs/voice-input.md,
// "Verification"). Every run:
// - starts the helper with `--allow-test-audio` (it then refuses the microphone, device listing,
//   permission prompts and model downloads) and `--exit-after`, so it dies on its own;
// - checks the `ready` line first and fails at once when the binary speaks another protocol version
//   (a stale build), instead of failing later on a request the old binary does not understand;
// - kills the helper in `finally`, whatever the test did, so a failed assertion never leaves a live
//   child that keeps the test process (and the integration gate) waiting forever.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VOICE_HELPER_PROTOCOL_VERSION } from "../../packages/shared/src/index.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const voiceHelperPath = join(repoRoot, "packages/desktop/resources/voice/orvlet-voice");
/** The helper's own lifetime cap in tests (seconds); the test's timeout is shorter. */
export const VOICE_HELPER_TEST_LIFETIME_SECONDS = 90;
/** Arguments of every test run of the built helper. */
export const VOICE_HELPER_TEST_ARGS = ["--allow-test-audio", "--exit-after", String(VOICE_HELPER_TEST_LIFETIME_SECONDS)];
/** Per-test timeout for tests that run the built helper. */
export const VOICE_HELPER_TEST_TIMEOUT_MS = 60_000;

export const voiceHelperBuilt = process.platform === "darwin" && existsSync(voiceHelperPath);

/**
 * The recognizer switch: tests that run Apple's real on-device recognizer on a test file run only
 * when `ORVLET_VOICE_RECOGNITION_TESTS=1` (specs/voice-conversation.md, "Verification").
 */
export const voiceRecognitionTestsRequested = process.env.ORVLET_VOICE_RECOGNITION_TESTS === "1";

/** The part of the helper's `status` answer that says whether on-device recognition can run. */
export interface OnDeviceRecognitionStatus {
  speechRecognition?: string | null;
  language?: { availability?: string | null } | null;
}

/**
 * Why a real on-device recognizer test must be skipped, or null when it can run. Speech recognition
 * must already be authorized (`granted`) or not needed (`notRequired`: SpeechAnalyzer, macOS 26 and
 * later), and the language's speech model must be installed. The helper's `status` only reads these
 * states; a test never asks for a permission and never downloads a model, so it skips instead.
 */
export function onDeviceRecognitionSkipReason(status: OnDeviceRecognitionStatus, language: string): string | null {
  const speech = status.speechRecognition ?? "unknown";
  if (speech !== "granted" && speech !== "notRequired") {
    return `speech recognition is ${speech}, not already authorized (the test never asks for it)`;
  }
  const availability = status.language?.availability ?? "unknown";
  if (availability !== "installed") {
    return `the ${language} on-device speech model is ${availability}, not installed (the test never downloads it; Settings → Voice installs it)`;
  }
  return null;
}

/** Children started by this harness in this process; `killVoiceHelpers` ends them all. */
const children = new Set<ChildProcessWithoutNullStreams>();

/**
 * Spawns the built helper in hermetic test mode and tracks it for `killVoiceHelpers`. Pass `args`
 * only to test the flags themselves; they must still include `--allow-test-audio`.
 */
export function spawnTestVoiceHelper(args: string[] = VOICE_HELPER_TEST_ARGS): ChildProcessWithoutNullStreams {
  if (!args.includes("--allow-test-audio")) throw new Error("test runs of the voice helper must use --allow-test-audio");
  const child = spawn(voiceHelperPath, args, { stdio: ["pipe", "pipe", "pipe"] });
  children.add(child);
  child.once("exit", () => children.delete(child));
  child.once("error", () => children.delete(child));
  return child;
}

function kill(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode === null && child.signalCode === null) {
    child.stdin.destroy();
    child.kill("SIGKILL");
  }
  children.delete(child);
}

/** Resolves with `promise`, or rejects after `ms` so the caller's `finally` always runs. */
export function withinMs<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Kills every helper this harness started that is still running (SIGKILL; idempotent). */
export function killVoiceHelpers(): void {
  for (const child of children) kill(child);
}

/**
 * Reads the built helper's `ready` line (bounded) and returns why it cannot be used, or null. A
 * protocol mismatch means the binary is stale: rebuild it with `pnpm --dir packages/desktop prepare:voice`.
 */
export async function voiceHelperProblem(timeoutMs = 10_000): Promise<string | null> {
  const child = spawnTestVoiceHelper();
  try {
    const line = await new Promise<string>((resolve, reject) => {
      let buffered = "";
      const timer = setTimeout(() => reject(new Error(`no ready line within ${timeoutMs} ms`)), timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffered += chunk;
        const index = buffered.indexOf("\n");
        if (index !== -1) {
          clearTimeout(timer);
          resolve(buffered.slice(0, index));
        }
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`exited before ready (code ${String(code)}, signal ${String(signal)})`));
      });
    });
    const ready = JSON.parse(line) as { type?: unknown; protocolVersion?: unknown; testAudio?: unknown };
    if (ready.type !== "ready") return `the first line is not ready: ${line.slice(0, 200)}`;
    if (ready.protocolVersion !== VOICE_HELPER_PROTOCOL_VERSION) {
      return (
        `the built helper speaks protocol ${String(ready.protocolVersion)}, expected ${VOICE_HELPER_PROTOCOL_VERSION}; ` +
        "it is stale: rebuild it with pnpm --dir packages/desktop prepare:voice"
      );
    }
    if (ready.testAudio !== true) return "the helper did not start in test-audio mode";
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    kill(child);
  }
}
