// One foreground model instance; protocol stdout is separate from library diagnostics.
export const SOUND_SESSION_HELPER_SOURCE = String.raw`import argparse, json, os, signal, sys, threading, time
wire = sys.stdout
sys.stdout = sys.stderr

def emit(**fields):
    wire.write(json.dumps(fields) + "\n")
    wire.flush()

parent = os.getppid()
def watch_parent():
    while True:
        time.sleep(1)
        if os.getppid() != parent:
            os.killpg(os.getpgrp(), signal.SIGKILL)
threading.Thread(target=watch_parent, daemon=True).start()
parser = argparse.ArgumentParser()
parser.add_argument("--model-dir", required=True)
parser.add_argument("--codec-dir", required=True)
args = parser.parse_args()
import numpy as np
import mlx.core as mx
from mlx_audio.tts import load
from importlib.metadata import version
model = load(args.model_dir, lazy=True)
emit(event="ready", python=sys.version.split()[0], mlx=version("mlx"), mlx_audio=version("mlx-audio"))
for line in sys.stdin:
    if len(line.encode("utf-8")) > 8192:
        raise ValueError("Oversized sound request")
    request = json.loads(line)
    if set(request) != {"prompt", "tokens", "max_tokens", "seed", "out"}:
        raise ValueError("Invalid sound request fields")
    if not isinstance(request["prompt"], str) or not 1 <= len(request["prompt"]) <= 2000:
        raise ValueError("Invalid prompt")
    if type(request["seed"]) is not int or not 0 <= request["seed"] <= 9007199254740991:
        raise ValueError("Invalid seed")
    if type(request["tokens"]) is not int or not 13 <= request["tokens"] <= 250 or type(request["max_tokens"]) is not int or not request["tokens"] < request["max_tokens"] <= 375:
        raise ValueError("Invalid token bounds")
    if not isinstance(request["out"], str) or not os.path.isabs(request["out"]):
        raise ValueError("Invalid output path")
    mx.random.seed(request["seed"])
    started = time.monotonic()
    result = next(model.generate(text="", ambient_sound=request["prompt"], tokens=request["tokens"], max_tokens=request["max_tokens"], audio_temperature=1.5, audio_top_p=0.6, audio_top_k=50, audio_repetition_penalty=1.2, audio_tokenizer_source=args.codec_dir))
    audio = np.array(result.audio, dtype=np.float32)
    if audio.ndim > 1:
        audio = audio.mean(axis=0) if audio.shape[0] <= 2 else audio.reshape(-1)
    audio = audio.reshape(-1)
    audio.tofile(request["out"])
    emit(event="done", sample_rate=int(result.sample_rate), samples=int(audio.shape[0]), seconds=time.monotonic()-started)
`;
