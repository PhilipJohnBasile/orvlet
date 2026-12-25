// Route registry and helper process runner (specs/audio-editing-and-separation.md,
// "Separation and restoration routes").
import { spawn } from "node:child_process";
import { AudioCommandError } from "./store.js";

export interface AudioRoute {
  id: string;
  task: "separate" | "denoise";
  /** Rate and channel count the model consumes. */
  modelRate: number;
  modelChannels: number;
  /** Stems this route can target; the residual is always derived. */
  stems: readonly string[];
  modelLabel: string;
  /** The route takes a text description of the target (`--query`) instead of a stem name. */
  textGuided: boolean;
  limits: string;
  synthetic: boolean;
  /** Helper task the route runs. */
  helperTask: "separate" | "denoise" | "separate-text" | "separate-stems";
  /** Files the local model directory must hold; the first is hashed as the weights. */
  modelFiles: readonly string[];
  /** Python packages the helper imports for this route. */
  needs: string;
}

export const AUDIO_ROUTES: readonly AudioRoute[] = [
  {
    id: "mlx-mel-roformer",
    task: "separate",
    modelRate: 44_100,
    modelChannels: 2,
    stems: ["vocals"],
    modelLabel: "mlx-community/mel-roformer-kim-vocal-2-mlx (Mel-Band RoFormer, Kim Vocal 2, MIT)",
    textGuided: false,
    limits:
      "Model estimate of the vocal stem; the residual holds everything the model left out, including vocal remnants and artifacts. Not the original recording of either part.",
    synthetic: false,
    helperTask: "separate",
    modelFiles: ["model.safetensors", "config.json"],
    needs: "mlx-audio",
  },
  {
    id: "torch-htdemucs",
    task: "separate",
    modelRate: 44_100,
    modelChannels: 2,
    stems: ["drums", "bass", "other", "vocals"],
    modelLabel: "Meta HTDemucs v4 checkpoint 955717e8 (htdemucs, MIT), run with the demucs package on PyTorch (CPU)",
    textGuided: false,
    limits:
      "Model estimate of one musical stem (drums, bass, other or vocals); the residual holds the other stems plus whatever the model misplaced. Stems bleed into each other on dense mixes.",
    synthetic: false,
    helperTask: "separate-stems",
    modelFiles: ["955717e8-8726e21a.th", "htdemucs.yaml"],
    needs: "torch and demucs",
  },
  {
    id: "mlx-sam-audio",
    task: "separate",
    modelRate: 48_000,
    modelChannels: 1,
    stems: [],
    modelLabel: "mlx-community/sam-audio-base (Meta SAM-Audio base, SAM License; T5-base text encoder, Apache-2.0)",
    textGuided: true,
    limits:
      "Generative estimate of the sound the text describes, decoded from a neural codec: it is resynthesized, mono, 48 kHz, and can add or drop sound. The residual is the exact remainder of the source, not the model's own residual.",
    synthetic: true,
    helperTask: "separate-text",
    modelFiles: ["model-00001-of-00001.safetensors", "config.json"],
    needs: "mlx-audio (and the t5-base text encoder in the Hugging Face cache)",
  },
  {
    id: "mlx-deepfilternet",
    task: "denoise",
    modelRate: 48_000,
    modelChannels: 1,
    stems: ["speech"],
    modelLabel: "mlx-community/DeepFilterNet-mlx v3 (DeepFilterNet, MIT)",
    textGuided: false,
    limits:
      "Synthetic speech enhancement: it can change timbre, remove wanted sound and cannot restore content that was masked or lost. Speech-focused; music is not a supported input.",
    synthetic: true,
    helperTask: "denoise",
    modelFiles: ["model.safetensors", "config.json"],
    needs: "mlx-audio",
  },
];

export function routeFor(id: string, task: AudioRoute["task"]): AudioRoute {
  const route = AUDIO_ROUTES.find((candidate) => candidate.id === id);
  if (!route) throw new AudioCommandError(`Unknown route "${id}". Routes: ${AUDIO_ROUTES.map((r) => r.id).join(", ")}.`, 2);
  if (route.task !== task) throw new AudioCommandError(`Route ${id} does ${route.task === "separate" ? "separation" : "restoration"}, not ${task === "separate" ? "separation" : "restoration"}.`, 2);
  return route;
}

export interface HelperEvent {
  event: string;
  [key: string]: unknown;
}

export interface HelperRun {
  events: HelperEvent[];
  cancelled: boolean;
}

/** Runs the helper in its own process group; `signal` aborts it (SIGTERM, then SIGKILL after 3 s). */
export async function runHelper(input: {
  python: string;
  args: string[];
  signal: AbortSignal;
  onEvent: (event: HelperEvent) => void;
}): Promise<HelperRun> {
  const child = spawn(input.python, input.args, {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1" },
  });
  const events: HelperEvent[] = [];
  let buffer = "";
  let stderr = "";
  let cancelled = false;
  const killGroup = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      /* already gone */
    }
  };
  const onAbort = (): void => {
    cancelled = true;
    killGroup("SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), 3000).unref();
  };
  if (input.signal.aborted) onAbort();
  else input.signal.addEventListener("abort", onAbort, { once: true });
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (!line.startsWith("{")) continue;
      try {
        const event = JSON.parse(line) as HelperEvent;
        events.push(event);
        input.onEvent(event);
      } catch {
        /* not an event line */
      }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-4000);
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", (error) => reject(new AudioCommandError(`Could not start the helper (${input.python}): ${error.message}`)));
    child.once("close", (exit) => resolve(exit));
  });
  input.signal.removeEventListener("abort", onAbort);
  killGroup("SIGKILL");
  if (cancelled) return { events, cancelled: true };
  if (code !== 0) {
    throw new AudioCommandError(`The helper exited with code ${String(code)}.${stderr.trim() ? `\n${stderr.trim().split("\n").slice(-6).join("\n")}` : ""}`);
  }
  return { events, cancelled: false };
}
