// Local Qwen3-ForcedAligner-0.6B lyric alignment (specs/music-video-assembly.md "Lyric alignment",
// row 2529). The same window-by-window contract as the engine route, run by a local Python with
// mlx-audio: each window is cut to 16 kHz mono and the helper returns one start/end per supplied
// word. The aligner always places every word somewhere, so a word with no duration is reported as
// not heard (null), which keeps a line that was not sung on its estimated timing.
import { createHash } from "node:crypto";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHelper } from "../audio/routes.js";
import { runTool } from "./ffmpeg.js";
import { type AlignedWord, type WindowAligner, suppliedWords } from "./lyric-align.js";
import { RouteError } from "./routes.js";

export const QWEN3_ALIGNER_MODEL = "Qwen/Qwen3-ForcedAligner-0.6B";

export const QWEN3_ALIGNER_HELPER = String.raw`# Orvlet Qwen3-ForcedAligner window helper. One JSON object per stdout line.
import argparse, json, os, socket, sys, time
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
_connect = socket.socket.connect
def _guard(self, address):
    host = address[0] if isinstance(address, tuple) else address
    if isinstance(host, str) and host not in ("127.0.0.1", "::1", "localhost") and not host.startswith("/"):
        raise OSError("network refused: the aligner runs offline")
    return _connect(self, address)
socket.socket.connect = _guard
def emit(**kw):
    sys.stdout.write(json.dumps(kw) + "\n"); sys.stdout.flush()
p = argparse.ArgumentParser()
p.add_argument("--model-dir", required=True)
p.add_argument("--audio", required=True)
p.add_argument("--text-file", required=True)
p.add_argument("--language", default="English")
a = p.parse_args()
try:
    from mlx_audio.stt import load
except Exception as error:
    emit(event="error", code="missing-package", message="mlx-audio is not installed in this Python (%s)." % type(error).__name__); sys.exit(3)
t = time.time()
model = load(a.model_dir)
emit(event="start", loadSeconds=time.time() - t)
with open(a.text_file, "r", encoding="utf-8") as f:
    text = f.read()
result = model.generate(a.audio, text=text, language=a.language)
emit(event="words", words=[{"text": it.text, "start": it.start_time, "end": it.end_time} for it in result], elapsed=time.time() - t)
`;

export const QWEN3_ALIGNER_HELPER_SHA256 = createHash("sha256").update(QWEN3_ALIGNER_HELPER).digest("hex");

export async function checkQwen3AlignerFolder(modelDir: string): Promise<void> {
  for (const name of ["config.json", "model.safetensors"]) {
    try {
      await access(join(modelDir, name));
    } catch {
      throw new RouteError(`The Qwen3-ForcedAligner folder needs config.json and model.safetensors: ${modelDir}`);
    }
  }
}

export function qwen3WindowAligner(options: { readonly python: string; readonly modelDir: string; readonly audioFile: string; readonly onRequest?: () => void }): WindowAligner {
  return async (windowStartSec, windowLengthSec, transcript) => {
    const work = await mkdtemp(join(tmpdir(), "orvlet-mv-qwen3-align-"));
    try {
      const wav = join(work, "window.wav");
      await runTool("ffmpeg", [
        "-v", "error", "-y", "-ss", String(windowStartSec), "-t", String(windowLengthSec), "-i", options.audioFile,
        "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav,
      ]);
      const helper = join(work, "qwen3_align.py");
      const textFile = join(work, "transcript.txt");
      await writeFile(helper, QWEN3_ALIGNER_HELPER);
      await writeFile(textFile, transcript);
      options.onRequest?.();
      let words: { text?: unknown; start?: unknown; end?: unknown }[] | undefined;
      let failure = "";
      const run = await runHelper({
        python: options.python,
        args: ["-I", helper, "--model-dir", options.modelDir, "--audio", wav, "--text-file", textFile],
        signal: new AbortController().signal,
        onEvent: (event) => {
          if (event.event === "words" && Array.isArray(event.words)) words = event.words as typeof words;
          if (event.event === "error") failure = String(event.message ?? "");
        },
      });
      if (run.cancelled) throw new RouteError("Qwen3-ForcedAligner was cancelled.");
      if (words === undefined) throw new RouteError(`Qwen3-ForcedAligner answered without word timings${failure ? `: ${failure}` : "."}`);
      if (words.length !== suppliedWords(transcript).length) throw new RouteError("Qwen3-ForcedAligner returned a different number of words than were supplied.");
      return words.map((word): AlignedWord => {
        const start = typeof word.start === "number" ? word.start : null;
        const end = typeof word.end === "number" ? word.end : null;
        const heard = start !== null && end !== null && end > start;
        return { text: String(word.text ?? ""), start: heard ? start : null, end: heard ? end : null };
      });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  };
}
