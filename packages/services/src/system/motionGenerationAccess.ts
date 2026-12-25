// Text-to-motion surface (specs/motion-generation-row1454.md): the Host reads the user-placed
// manifest from ~/.orvlet/motion/motion-model.json. Orvlet downloads nothing; with no model
// placed there is no generation at all, and a placed-but-invalid manifest reports its defect.
// A runtime-format model runs through its own placed program (spec "Placed model runtimes").
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  MOTION_MODEL_MANIFEST_NAME,
  MOTION_RUNTIME_FORMAT,
  admitMotionModel,
  admitRuntimeFrames,
  checkMotionRequest,
  exportBvh,
  generateMotion,
  motionFrameCount,
  motionGenerationAvailability,
  type GeneratedMotion,
  type MotionGenerationAvailability,
  type MotionModelManifest,
  type MotionRuntimeManifest,
} from "@orvlet/shared/motion-generation";
import { exportGltf } from "@orvlet/shared/motion-generation-gltf";

/** The runtime is killed after this long (spec). */
export const MOTION_RUNTIME_TIMEOUT_MS = 300_000;
const MOTION_RUNTIME_MAX_STDOUT = 64 * 1024 * 1024;

export interface GeneratedMotionBvh {
  generatedBy: "fixture" | "runtime";
  /** glTF 2.0 JSON of the same motion (embedded buffer). */
  gltf: string;
  modelName: string;
  license: string;
  prompt: string;
  fps: number;
  frameCount: number;
  jointCount: number;
  bvh: string;
}

export type MotionSurfaceAvailability =
  | MotionGenerationAvailability
  | { state: "invalid-model"; canGenerate: false; missingManifest: string; message: string };

export function motionManifestPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || homedir();
  return join(home, ".orvlet", "motion", MOTION_MODEL_MANIFEST_NAME);
}

/** The runtime command as an absolute path inside the manifest's folder, or the named problem. */
async function resolveRuntimeCommand(manifestPath: string, model: MotionRuntimeManifest): Promise<{ ok: true; command: string } | { ok: false; problem: string }> {
  const folder = await realpath(dirname(manifestPath));
  const candidate = isAbsolute(model.runtime.command) ? model.runtime.command : resolve(folder, model.runtime.command);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    return { ok: false, problem: `the runtime command ${model.runtime.command} does not exist` };
  }
  const inside = relative(folder, real);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
    return { ok: false, problem: `the runtime command must be inside the model folder ${folder}` };
  }
  const info = await stat(real);
  if (!info.isFile()) return { ok: false, problem: `the runtime command ${model.runtime.command} is not a file` };
  try {
    await access(real, constants.X_OK);
  } catch {
    return { ok: false, problem: `the runtime command ${model.runtime.command} is not executable` };
  }
  return { ok: true, command: real };
}

function runRuntime(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, request: unknown, timeoutMs: number): Promise<unknown> {
  return new Promise((resolveRun, rejectRun) => {
    const keep: NodeJS.ProcessEnv = {};
    for (const key of ["PATH", "HOME", "LANG", "TMPDIR"]) if (env[key] !== undefined) keep[key] = env[key];
    const child = spawn(command, [...args], { cwd, env: keep, stdio: ["pipe", "pipe", "pipe"], shell: false });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let failure: string | null = null;
    const stop = (reason: string) => {
      failure ??= reason;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop(`the runtime did not answer within ${Math.round(timeoutMs / 1000)} s`), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MOTION_RUNTIME_MAX_STDOUT) stop("the runtime answer is larger than 64 MiB");
      else chunks.push(chunk);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectRun(new Error(`The motion runtime could not start: ${error.message}`));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const lastLine = stderr.trim().split("\n").pop()?.slice(0, 500) ?? "";
      if (failure) return rejectRun(new Error(`The motion runtime was stopped: ${failure}.`));
      if (code !== 0) return rejectRun(new Error(`The motion runtime exited with status ${code}${lastLine ? `: ${lastLine}` : ""}.`));
      try {
        resolveRun(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        rejectRun(new Error(`The motion runtime did not answer with JSON${lastLine ? `: ${lastLine}` : ""}.`));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

export function createMotionGenerationAccess(options: { env?: NodeJS.ProcessEnv; manifestPath?: string; runtimeTimeoutMs?: number } = {}) {
  const env = options.env ?? process.env;
  const path = options.manifestPath ?? motionManifestPath(env);
  const timeoutMs = options.runtimeTimeoutMs ?? MOTION_RUNTIME_TIMEOUT_MS;
  let running = false;

  async function generateWithRuntime(model: MotionRuntimeManifest, prompt: string, durationSeconds: number): Promise<GeneratedMotion> {
    const cleanPrompt = checkMotionRequest(prompt, durationSeconds);
    const resolved = await resolveRuntimeCommand(path, model);
    if (!resolved.ok) throw new Error(`The placed ${MOTION_MODEL_MANIFEST_NAME} manifest was refused: ${resolved.problem}.`);
    const frameCount = motionFrameCount(model, durationSeconds);
    const answer = await runRuntime(resolved.command, model.runtime.args, await realpath(dirname(path)), env, {
      protocol: MOTION_RUNTIME_FORMAT,
      prompt: cleanPrompt,
      durationSeconds,
      fps: model.fps,
      frameCount,
      joints: model.joints.map((joint) => joint.name),
    }, timeoutMs);
    const frames = admitRuntimeFrames(answer, model, frameCount);
    if (!frames.ok) throw new Error(`The motion runtime's answer was refused: ${frames.problem}.`);
    return { generatedBy: "runtime", modelName: model.name, license: model.license, prompt: cleanPrompt, fps: model.fps, joints: model.joints, frames: frames.frames };
  }

  async function loadModel(): Promise<
    | { kind: "ready"; model: MotionModelManifest }
    | { kind: "missing" }
    | { kind: "invalid"; problem: string }
  > {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { kind: "invalid", problem: "the manifest is not valid JSON" };
    }
    const admission = admitMotionModel(raw);
    return admission.ok ? { kind: "ready", model: admission.model } : { kind: "invalid", problem: admission.problem };
  }

  return {
    async availability(): Promise<MotionSurfaceAvailability> {
      const loaded = await loadModel();
      if (loaded.kind === "invalid") {
        return {
          state: "invalid-model",
          canGenerate: false,
          missingManifest: MOTION_MODEL_MANIFEST_NAME,
          message: `The placed ${MOTION_MODEL_MANIFEST_NAME} manifest was refused: ${loaded.problem}.`,
        };
      }
      return motionGenerationAvailability(loaded.kind === "ready" ? loaded.model : null);
    },
    async generate(prompt: string, durationSeconds: number): Promise<GeneratedMotionBvh> {
      // Admission is claimed synchronously, before any await: checking after the manifest
      // read and command resolution would let a later call win admission over an earlier
      // one whenever its filesystem work happened to finish first.
      if (running) throw new Error("A motion generation is already running. Wait for it to finish.");
      running = true;
      try {
        const loaded = await loadModel();
        if (loaded.kind !== "ready") {
          throw new Error(
            loaded.kind === "invalid"
              ? `The placed ${MOTION_MODEL_MANIFEST_NAME} manifest was refused: ${loaded.problem}.`
              : `No text-to-motion model is placed on this Mac (${MOTION_MODEL_MANIFEST_NAME} is missing). Orvlet downloads nothing.`,
          );
        }
        const motion =
          loaded.model.format === MOTION_RUNTIME_FORMAT
            ? await generateWithRuntime(loaded.model, prompt, durationSeconds)
            : generateMotion(loaded.model, prompt, durationSeconds);
        return {
          generatedBy: motion.generatedBy,
          gltf: exportGltf(motion),
          modelName: motion.modelName,
          license: motion.license,
          prompt: motion.prompt,
          fps: motion.fps,
          frameCount: motion.frames.length,
          jointCount: motion.joints.length,
          bvh: exportBvh(motion),
        };
      } finally {
        running = false;
      }
    },
  };
}
