// Foreground orchestration only: sound-model.ts remains the single generation/persistence path.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { SOUND_ID_PATTERN } from "@orvlet/shared/sound-project";
import { SOUND_MODEL_ROUTE } from "@orvlet/shared/sound-routes";
import {
  type SoundCommandContext,
  type SoundOptions,
  SoundUsageError,
  numberOption,
} from "./sound-context.js";
import {
  runModelGenerate,
  verifyCodecIdentity,
  verifyModelIdentity,
  verifyPythonStartable,
  type SoundModelSession,
} from "./sound-model.js";
import { SoundRefusal } from "./sound-refusal.js";
import { loadProject } from "./sound-store.js";
import { SOUND_SESSION_HELPER_SOURCE } from "./sound-session-helper.js";
import { prepareSoundIdentity } from "./sound-session-identity.js";
import { startSoundSessionProcess } from "./sound-session-process.js";

const requestSchema = z
  .object({
    id: z.string().regex(SOUND_ID_PATTERN),
    prompt: z.string().trim().min(1).max(2000),
    duration: z.number().min(1).max(20),
    seed: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    kind: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

/** Bounded admission at the stdin boundary, including requests received during inference. */
function inputQueue(
  input: NodeJS.ReadableStream,
  signal: AbortSignal,
  onFailure: (error: Error) => void,
) {
  const queue: Array<{ line: string; received: number }> = [];
  let buffer = "",
    ended = false,
    failure: Error | undefined;
  let wake: (() => void) | undefined;
  const fail = (error: Error, notify = true) => {
    if (failure) return;
    failure = error;
    wake?.();
    if (notify) onFailure(error);
  };
  const data = (chunk: string) => {
    if (failure) return;
    // Bound allocation even for a single huge stream chunk before concatenating it.
    if (Buffer.byteLength(chunk) > 8192 * 33) {
      fail(new SoundUsageError("Sound input buffer exceeded its limit."));
      return;
    }
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (Buffer.byteLength(line) > 8192 || queue.length >= 32) {
        fail(new SoundUsageError("Sound JSONL line or queue limit exceeded."));
        return;
      }
      queue.push({ line, received: performance.now() });
    }
    if (Buffer.byteLength(buffer) > 8192)
      fail(new SoundUsageError("Sound JSONL line exceeded 8192 bytes."));
    wake?.();
  };
  const end = () => {
    ended = true;
    if (buffer) fail(new SoundUsageError("Sound JSONL input ended with a truncated line."));
    wake?.();
  };
  const error = () => fail(new SoundRefusal("Sound session input failed."));
  const abort = () => fail(new SoundRefusal("Sound session aborted."), false);
  input.setEncoding("utf8");
  input.on("data", data);
  input.once("end", end);
  input.once("error", error);
  signal.addEventListener("abort", abort, { once: true });
  return {
    async next() {
      while (!failure && !ended && !queue.length)
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      wake = undefined;
      if (failure) throw failure;
      return queue.shift();
    },
    check() {
      if (failure) throw failure;
    },
    close() {
      input.removeListener("data", data);
      input.removeListener("end", end);
      input.removeListener("error", error);
      input.pause();
      signal.removeEventListener("abort", abort);
    },
  };
}

export async function runSoundSession(
  context: SoundCommandContext,
  dir: string,
  values: SoundOptions,
): Promise<number> {
  const allowed = new Set([
    "cwd",
    "python",
    "model-dir",
    "codec-dir",
    "accept-immutable-models",
    "idle-s",
  ]);
  if (Object.keys(values).some((key) => !allowed.has(key)))
    throw new SoundUsageError("Unsupported sound session option.");
  if (!values["accept-immutable-models"])
    throw new SoundRefusal(
      "Sound session requires --accept-immutable-models: stop all external writers to model and codec directories until session exit. Metadata checks cannot guarantee safety against concurrent writes.",
    );
  const idle = numberOption(values["idle-s"], "--idle-s", 60);
  if (!Number.isInteger(idle) || idle < 1 || idle > 3600)
    throw new SoundUsageError("--idle-s must be an integer from 1 to 3600.");
  const python = values.python ?? context.env?.ORVLET_SOUND_PYTHON;
  const model = values["model-dir"] ?? context.env?.ORVLET_SOUND_MODEL_DIR;
  const codec = values["codec-dir"] ?? context.env?.ORVLET_SOUND_CODEC_DIR;
  if (!python || !model || !codec || !isAbsolute(model) || !isAbsolute(codec))
    throw new SoundRefusal(
      "Sound session needs --python and absolute --model-dir and --codec-dir paths.",
    );
  await loadProject(dir);
  await verifyModelIdentity(model);
  await verifyCodecIdentity(codec);
  await verifyPythonStartable(python, context.env);
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (context.signal?.aborted) abort();
  else context.signal?.addEventListener("abort", abort, { once: true });
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number) => {
    clearTimeout(deadline);
    deadline = setTimeout(abort, ms);
  };
  let transport: ReturnType<typeof startSoundSessionProcess> | undefined;
  let queue: ReturnType<typeof inputQueue> | undefined;
  let temporary: string | undefined;
  let timedOut = false;
  let admissionFailure: Error | undefined;
  const started = performance.now(),
    sessionId = randomUUID();
  const emit = (fields: object) => context.stdout.write(`${JSON.stringify(fields)}\n`);
  try {
    arm(300000);
    const identity = await prepareSoundIdentity(model, codec, controller.signal);
    temporary = await mkdtemp(join(tmpdir(), "orvlet-sound-session-"));
    const helper = join(temporary, "helper.py");
    await writeFile(helper, SOUND_SESSION_HELPER_SOURCE);
    transport = startSoundSessionProcess(
      python,
      [helper, "--model-dir", model, "--codec-dir", codec],
      controller.signal,
    );
    const ready = await transport.ready;
    if (
      ready.event !== "ready" ||
      ![ready.python, ready.mlx, ready.mlx_audio].every(
        (v) => typeof v === "string" && v.length > 0 && v.length < 100,
      )
    )
      throw new SoundRefusal("Invalid sound session readiness.");
    await identity.check();
    const session: SoundModelSession = {
      helperSource: SOUND_SESSION_HELPER_SOURCE,
      manifest: JSON.stringify(identity.manifest, null, 2),
      settings: {
        ...identity.settings,
        sessionId,
        sessionPython: String(ready.python),
        sessionMlx: String(ready.mlx),
        sessionMlxAudio: String(ready.mlx_audio),
        sessionIdentityContract: "cooperative-immutable-inputs/1",
      },
      check: async () => {
        queue?.check();
        transport!.check();
        await identity.check();
      },
      generate: async (request) => {
        const event = await transport!.generate(request);
        session.settings.sessionGenerationSeconds = Number(event.seconds);
        return event;
      },
    };
    emit({
      event: "ready",
      preparationSeconds: (performance.now() - started) / 1000,
      firstRequestCold: true,
      ...session.settings,
    });
    queue = inputQueue(context.stdin ?? process.stdin, controller.signal, (error) => {
      admissionFailure = error;
      controller.abort();
    });
    let count = 0;
    while (true) {
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        timedOut = true;
        abort();
      }, idle * 1000);
      const item = await queue.next();
      if (!item) return 0;
      arm(300000);
      let raw: unknown;
      try {
        raw = JSON.parse(item.line);
      } catch {
        throw new SoundUsageError("Sound session request must be valid JSON.");
      }
      const parsed = requestSchema.safeParse(raw);
      if (!parsed.success)
        throw new SoundUsageError(
          "Invalid sound session request: expected exactly id, prompt, duration, seed and optional kind.",
        );
      const r = parsed.data;
      await session.check();
      delete session.settings.sessionGenerationSeconds;
      session.settings.sessionRequestScope = count === 0 ? "cold-first-use" : "reused";
      const code = await runModelGenerate(
        { ...context, signal: controller.signal, stdout: context.stderr },
        dir,
        {
          ...values,
          route: SOUND_MODEL_ROUTE,
          id: r.id,
          prompt: r.prompt,
          duration: String(r.duration),
          seed: String(r.seed),
          kind: r.kind,
        },
        session,
      );
      if (admissionFailure) throw admissionFailure;
      if (code) return code;
      emit({
        event: "saved",
        id: r.id,
        sessionId,
        scope: count++ === 0 ? "cold-first-use" : "reused",
        helperGenerationSeconds: session.settings.sessionGenerationSeconds,
        requestToSaveSeconds: (performance.now() - item.received) / 1000,
      });
    }
  } catch (error) {
    if (admissionFailure) throw admissionFailure;
    if (timedOut) throw new SoundRefusal("Sound session idle timeout; helper closed.");
    if (controller.signal.aborted) return 130;
    throw error;
  } finally {
    clearTimeout(deadline);
    queue?.close();
    await transport?.close();
    if (temporary) await rm(temporary, { recursive: true, force: true });
    context.signal?.removeEventListener("abort", abort);
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}
