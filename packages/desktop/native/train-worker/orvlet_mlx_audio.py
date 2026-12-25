#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Local MLX speech tool (specs/mlx-audio-tools-row2991.md): text to speech and speech to text offline through mlx-audio (MIT).
Prints one JSON object.

  orvlet_mlx_audio.py tts --model DIR --text TEXT --out FILE.wav [--instruct TEXT]
      Reports sample rate, audio seconds, real-time factor (seconds of compute per second of audio), peak memory.
  orvlet_mlx_audio.py stt --model DIR --audio FILE [--language en]
  orvlet_mlx_audio.py listen --model LFM3_AUDIO_DIR --audio CLIP16K.wav
  orvlet_mlx_audio.py roundtrip --tts DIR --stt DIR --text TEXT --out FILE.wav
      TTS, then a different local STT model reads it back; reports the word error rate against the text.
"""
import argparse
import contextlib
import ipaddress
import json
import os
import re
import socket
import struct
import sys
import time
import wave

for _proxy_key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_OPTIONS"):
    os.environ.pop(_proxy_key, None)
os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
CONTRACT = "orvlet.media-tool/1"


def _is_loopback_host(host):
    if not isinstance(host, str) or not host:
        return False
    cleaned = host.strip().lower().split("%", 1)[0]
    if cleaned in ("localhost", "localhost.localdomain"):
        return True
    try:
        addr = ipaddress.ip_address(cleaned)
        if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
            return addr.ipv4_mapped.is_loopback
        return addr.is_loopback
    except ValueError:
        return False


def _is_local_socket_address(address, family=socket.AF_UNSPEC):
    if family == getattr(socket, "AF_UNIX", -1) or isinstance(address, (str, bytes)):
        return True
    if not isinstance(address, tuple) or not address:
        return False
    return _is_loopback_host(address[0])


def _install_offline_guard():
    def _audit(event, args):
        if event == "socket.connect":
            sock = args[0] if len(args) > 0 else None
            addr = args[1] if len(args) > 1 else None
            if sock is not None and getattr(sock, "family", None) == getattr(socket, "AF_UNIX", -1):
                return
            if not _is_local_socket_address(addr):
                raise PermissionError("network-refused: local speech tools cannot open network connections.")
        elif event == "socket.getaddrinfo":
            host = args[0] if len(args) > 0 else None
            if host is not None and not _is_loopback_host(str(host)):
                raise PermissionError("network-refused: local speech tools cannot resolve non-loopback hosts.")

    sys.addaudithook(_audit)
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex

    def _guarded_connect(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError("network-refused: local speech tools cannot open network connections.")
        return orig_connect(self, address)

    def _guarded_connect_ex(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError("network-refused: local speech tools cannot open network connections.")
        return orig_connect_ex(self, address)

    socket.socket.connect = _guarded_connect
    socket.socket.connect_ex = _guarded_connect_ex


def peak_bytes():
    import mlx.core as mx

    return int(mx.get_peak_memory())


def write_wav(path, samples, rate):
    import numpy as np

    data = np.clip(np.asarray(samples, dtype=np.float32).reshape(-1), -1.0, 1.0)
    with wave.open(path, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes((data * 32767).astype("<i2").tobytes())
    return len(data) / rate


def tts(model_dir, text, out, instruct=None):
    import numpy as np
    from mlx_audio.tts.utils import load

    started = time.time()
    model = load(model_dir)
    load_seconds = time.time() - started
    kwargs = {"instruct": instruct} if instruct else {}
    started = time.time()
    chunks, rate = [], None
    for result in model.generate(text=text, **kwargs):
        chunks.append(np.array(result.audio).reshape(-1))
        rate = getattr(result, "sample_rate", None) or getattr(model, "sample_rate", 24000)
    compute = time.time() - started
    seconds = write_wav(out, np.concatenate(chunks), rate)
    return {"model": os.path.basename(os.path.normpath(model_dir)), "out": os.path.basename(out), "sampleRate": rate, "audioSeconds": round(seconds, 3),
            "computeSeconds": round(compute, 3), "realTimeFactor": round(compute / max(seconds, 1e-6), 3), "loadSeconds": round(load_seconds, 2), "peakBytes": peak_bytes()}


def stt(model_dir, audio, language="en"):
    from mlx_audio.stt.utils import load

    started = time.time()
    model = load(model_dir)
    load_seconds = time.time() - started
    started = time.time()
    result = model.generate(audio, language=language) if language else model.generate(audio)
    text = getattr(result, "text", result)
    return {"model": os.path.basename(os.path.normpath(model_dir)), "text": str(text).strip(), "loadSeconds": round(load_seconds, 2), "inferSeconds": round(time.time() - started, 3), "peakBytes": peak_bytes()}


def listen(model_dir, audio, lead="The speaker said: \""):
    """LFM3-Audio / LFM3-Omni: the clip (16 kHz mono) is encoded by the model's audio tower and the model continues the answer."""
    import numpy as np
    import soundfile
    from mlx_vlm import generate, load

    started = time.time()
    model, processor = load(model_dir)
    load_seconds = time.time() - started
    samples, rate = soundfile.read(audio, dtype="float32")
    if rate != 16000:
        raise SystemExit("listen needs a 16 kHz mono clip (ffmpeg -ar 16000 -ac 1)")
    prompt = "<|startoftext|><|im_start|>user\n<|audio|><|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n" + lead
    result = generate(model, processor, prompt, audio=[np.asarray(samples).reshape(-1)], max_tokens=40, temperature=0.0, verbose=False)
    return {"model": os.path.basename(os.path.normpath(model_dir)), "clipSeconds": round(len(samples) / rate, 3), "text": getattr(result, "text", str(result)), "prefillTokensPerSecond": round(getattr(result, "prompt_tps", 0.0), 1),
            "decodeTokensPerSecond": round(getattr(result, "generation_tps", 0.0), 1), "loadSeconds": round(load_seconds, 2), "peakBytes": peak_bytes()}


def listen_stream(model_dir, audio, chunk_seconds=0.5, lead="The speaker said: \""):
    """Streaming audio input for LFM3-Audio / LFM3-Omni (row 2546, specs/mlx-audio-tools-row2991.md "Streaming input").

    The clip (16 kHz mono) arrives in chunk_seconds slices. After each slice the audio tower re-encodes the prefix (its trunk is
    causal with a 32-token window, and the log-mel features have no clip-level normalisation), the tokens whose receptive field is
    complete (a lag of 24 feature frames) are projected and prefilled into the language model's cache at once, and the remaining
    tail is flushed when the stream ends. Decoding then starts. The answer is compared with the whole-clip path.
    """
    import numpy as np
    import soundfile
    import mlx.core as mx
    from mlx_vlm import generate, load
    from mlx_vlm.models.lfm3_audio.audio import log_mel, num_encoder_tokens

    model, processor = load(model_dir)
    tokenizer = getattr(processor, "tokenizer", processor)
    samples, rate = soundfile.read(audio, dtype="float32")
    if rate != 16000:
        raise SystemExit("listen-stream needs a 16 kHz mono clip")
    samples = np.asarray(samples).reshape(-1)
    lm = model.language_model
    embed = lm.model.embed_tokens
    cache = model.make_cache()
    prefix_ids = tokenizer.encode("<|startoftext|><|im_start|>user\n", add_special_tokens=False)
    suffix_ids = tokenizer.encode("<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n" + lead, add_special_tokens=False)

    def run(ids=None, embeds=None):
        if embeds is None:
            embeds = embed(mx.array([ids]))
        out = lm(mx.zeros((1, embeds.shape[1]), mx.int32), inputs_embeds=embeds, cache=cache)
        mx.eval(out.logits)
        return out.logits

    def encode(buffer, final):
        feats = log_mel(buffer)  # (128, T)
        frames = feats.shape[-1]
        x = mx.array(feats[None])
        tokens = model.audio_projector(model.audio_tower(x, mx.array([frames])))
        mx.eval(tokens)
        total = num_encoder_tokens(frames)
        stable = total if final else max(0, (frames - 24) // 8)
        return tokens, stable

    started = time.time()
    run(prefix_ids)
    prefilled, events, pieces = 0, [], []
    step = int(chunk_seconds * 16000)
    for end in range(step, len(samples) + step, step):
        end = min(end, len(samples))
        final = end >= len(samples)
        tokens, stable = encode(samples[:end], final)
        if stable > prefilled:
            piece = tokens[prefilled:stable][None]
            logits = run(embeds=piece)
            pieces.append(piece[0])
            events.append({"audioSeconds": round(end / 16000, 2), "prefilledTokens": stable - prefilled, "elapsed": round(time.time() - started, 3)})
            prefilled = stable
        if final:
            break
    logits = run(suffix_ids)
    out = []
    for _ in range(40):
        token = int(mx.argmax(logits[0, -1]).item())
        out.append(token)
        logits = run([token])
    streamed = tokenizer.decode(out, skip_special_tokens=True)
    streaming_seconds = time.time() - started
    streamed_embeddings = mx.concatenate(pieces)
    offline_features = log_mel(samples)
    offline = model.audio_projector(model.audio_tower(mx.array(offline_features[None]), mx.array([offline_features.shape[-1]])))
    mx.eval(offline)
    max_diff = float(mx.max(mx.abs(streamed_embeddings - offline)).item()) if streamed_embeddings.shape == offline.shape else None
    whole = listen(model_dir, audio, lead)
    return {"model": os.path.basename(os.path.normpath(model_dir)), "clipSeconds": round(len(samples) / 16000, 3), "chunkSeconds": chunk_seconds, "chunks": events, "streamedText": streamed,
            "wholeClipText": whole["text"], "sameText": streamed.strip()[:40] == whole["text"].strip()[:40], "embeddingMaxAbsDiffVsWholeClip": max_diff, "streamingSeconds": round(streaming_seconds, 2), "peakBytes": peak_bytes()}


def words(text):
    return re.findall(r"[a-z0-9']+", text.lower())


def wer(reference, hypothesis):
    r, h = words(reference), words(hypothesis)
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            cur = d[j]
            d[j] = min(d[j] + 1, d[j - 1] + 1, prev + (r[i - 1] != h[j - 1]))
            prev = cur
    return d[len(h)] / max(1, len(r))


def _seconds(value):
    try:
        return round(float(value), 3)
    except (TypeError, ValueError):
        return None


def transcribe(model_dir, audio):
    """Speech recognition with segment and word timestamps where the model gives them (row 2923). Returns plain data."""
    import mlx.core as mx
    from mlx_audio.stt.utils import load

    started = time.time()
    model = load(model_dir)
    load_seconds = time.time() - started
    mx.reset_peak_memory()
    result = None
    for kwargs in ({"word_timestamps": True}, {}):
        try:
            started = time.time()
            result = model.generate(audio, verbose=False, **kwargs)
            break
        except TypeError:
            continue
    infer_seconds = time.time() - started
    segments, words = [], []
    for seg in (getattr(result, "segments", None) or getattr(result, "sentences", None) or []):
        get = (lambda key, default=None: seg.get(key, default)) if isinstance(seg, dict) else (lambda key, default=None: getattr(seg, key, default))
        text = str(get("text", "")).strip()
        segments.append({"start": _seconds(get("start")), "end": _seconds(get("end")), "text": text})
        for word in (get("words") or get("tokens") or []):
            wget = (lambda key, default=None: word.get(key, default)) if isinstance(word, dict) else (lambda key, default=None: getattr(word, key, default))
            label = str(wget("word", wget("text", ""))).strip()
            if label and wget("start") is not None:
                words.append({"word": label, "start": _seconds(wget("start")), "end": _seconds(wget("end"))})
    text = str(getattr(result, "text", result)).strip()
    return {"model": os.path.basename(os.path.normpath(model_dir)), "text": text, "segments": segments[:500], "words": words[:3000], "wordTimestamps": bool(words),
            "loadSeconds": round(load_seconds, 2), "inferSeconds": round(infer_seconds, 3), "peakBytes": peak_bytes()}


def run_transcribe_job(args):
    """Media tool contract (orvlet.media-tool/1), document modality: one audio clip in, out/transcript.md out (row 2923)."""
    job = os.path.realpath(args.job_dir)
    out_dir = os.path.join(job, "out")
    os.makedirs(out_dir, exist_ok=True)
    report = {"contract": CONTRACT, "kind": "document", "engine": "mlx-audio (speech recognition)", "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    try:
        request = json.load(open(os.path.join(job, "request.json"), encoding="utf-8"))
        if request.get("contract") != CONTRACT or not request.get("inputs"):
            raise ValueError("The request needs an audio clip.")
        clip = os.path.realpath(os.path.join(job, request["inputs"][0]))
        if not clip.startswith(job + os.sep) or not os.path.isfile(clip):
            raise ValueError("The audio clip is not in the job folder.")
        result = transcribe(args.model, clip)
        if not result["text"]:
            raise ValueError("The model heard nothing.")
        lines = [result["text"], ""]
        if result["segments"]:
            lines += ["## Segments", ""] + [f"- [{seg['start']} - {seg['end']}] {seg['text']}" for seg in result["segments"]]
        if result["words"]:
            lines += ["", "## Words", "", "| Word | Start | End |", "| --- | --- | --- |"] + [f"| {w['word']} | {w['start']} | {w['end']} |" for w in result["words"][:400]]
        open(os.path.join(out_dir, "transcript.md"), "w", encoding="utf-8").write("\n".join(lines) + "\n")
        report.update({k: result[k] for k in ("model", "text", "wordTimestamps", "loadSeconds", "inferSeconds", "peakBytes")})
        report["segmentCount"], report["wordCount"] = len(result["segments"]), len(result["words"])
        report["ok"] = True
        return 0
    except Exception as error:
        for name in os.listdir(out_dir):
            os.remove(os.path.join(out_dir, name))
        report.update({"ok": False, "error": f"{type(error).__name__}: {error}"[:1500]})
        print(report["error"], file=sys.stderr)
        return 1
    finally:
        report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        json.dump(report, open(os.path.join(job, "report.json"), "w", encoding="utf-8"), indent=2)


def run_job(args):
    """Media tool contract (orvlet.media-tool/1): request.json prompt is the text; writes out/speech.wav and report.json."""
    job = os.path.realpath(args.job_dir)
    out_dir = os.path.join(job, "out")
    os.makedirs(out_dir, exist_ok=True)
    report = {"contract": "orvlet.media-tool/1", "kind": "audio", "engine": "mlx-audio", "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    try:
        request = json.load(open(os.path.join(job, "request.json"), encoding="utf-8"))
        text = request.get("prompt")
        if request.get("contract") != "orvlet.media-tool/1" or not isinstance(text, str) or not text.strip():
            raise ValueError("The request needs text to speak.")
        report.update(tts(args.model, text, os.path.join(out_dir, "speech.wav"), (request.get("settings") or {}).get("instruct")))
        report["ok"] = True
        return 0
    except Exception as error:
        report.update({"ok": False, "error": f"{type(error).__name__}: {error}"[:1500]})
        print(report["error"], file=sys.stderr)
        return 1
    finally:
        report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        json.dump(report, open(os.path.join(job, "report.json"), "w", encoding="utf-8"), indent=2)


def run_listen_job(args):
    """Media tool contract (orvlet.media-tool/1), document modality: one 16 kHz mono WAV in, out/transcript.md out, via streamed input."""
    job = os.path.realpath(args.job_dir)
    out_dir = os.path.join(job, "out")
    os.makedirs(out_dir, exist_ok=True)
    report = {"contract": CONTRACT, "kind": "document", "engine": "mlx-vlm (streaming audio input)", "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    try:
        request = json.load(open(os.path.join(job, "request.json"), encoding="utf-8"))
        if request.get("contract") != CONTRACT or not request.get("inputs"):
            raise ValueError("The request needs an audio clip.")
        clip = os.path.realpath(os.path.join(job, request["inputs"][0]))
        if not clip.startswith(job + os.sep) or not os.path.isfile(clip):
            raise ValueError("The audio clip is not in the job folder.")
        result = listen_stream(args.model, clip, float((request.get("settings") or {}).get("chunkSeconds", 0.5)))
        text = result["streamedText"].split('"')[0].strip()
        if not text:
            raise ValueError("The model heard nothing.")
        open(os.path.join(out_dir, "transcript.md"), "w", encoding="utf-8").write(text + "\n")
        report.update({k: result[k] for k in ("model", "clipSeconds", "chunkSeconds", "chunks", "sameText", "embeddingMaxAbsDiffVsWholeClip", "streamingSeconds", "peakBytes")})
        report["ok"] = True
        return 0
    except Exception as error:
        for name in os.listdir(out_dir):
            os.remove(os.path.join(out_dir, name))
        report.update({"ok": False, "error": f"{type(error).__name__}: {error}"[:1500]})
        print(report["error"], file=sys.stderr)
        return 1
    finally:
        report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        json.dump(report, open(os.path.join(job, "report.json"), "w", encoding="utf-8"), indent=2)


def main():
    _install_offline_guard()
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    t = sub.add_parser("tts")
    t.add_argument("--model", required=True)
    t.add_argument("--text", required=True)
    t.add_argument("--out", required=True)
    t.add_argument("--instruct")
    s = sub.add_parser("stt")
    s.add_argument("--model", required=True)
    s.add_argument("--audio", required=True)
    s.add_argument("--language", default="en")
    li = sub.add_parser("listen")
    li.add_argument("--model", required=True)
    li.add_argument("--audio", required=True)
    ls = sub.add_parser("listen-stream")
    ls.add_argument("--model", required=True)
    ls.add_argument("--audio", required=True)
    ls.add_argument("--chunk-seconds", type=float, default=0.5)
    r = sub.add_parser("roundtrip")
    r.add_argument("--tts", required=True)
    r.add_argument("--stt", required=True)
    r.add_argument("--text", required=True)
    r.add_argument("--out", required=True)
    r.add_argument("--instruct")
    j = sub.add_parser("job", help="media tool contract: JOB_DIR holds request.json")
    j.add_argument("--model", required=True)
    j.add_argument("job_dir")
    tj = sub.add_parser("job-transcribe", help="media tool contract, document modality: JOB_DIR holds request.json and an audio clip")
    tj.add_argument("--model", required=True)
    tj.add_argument("job_dir")
    tr = sub.add_parser("transcribe")
    tr.add_argument("--model", required=True)
    tr.add_argument("--audio", required=True)
    lj = sub.add_parser("job-listen", help="media tool contract, document modality: JOB_DIR holds request.json and a 16 kHz WAV")
    lj.add_argument("--model", required=True)
    lj.add_argument("job_dir")
    args = parser.parse_args()
    proto_out = sys.stdout
    with contextlib.redirect_stdout(sys.stderr):
        if args.command == "job-transcribe":
            sys.exit(run_transcribe_job(args))
        if args.command == "transcribe":
            out = transcribe(args.model, args.audio)
            print(json.dumps(out), file=proto_out)
            return 0
        if args.command == "job-listen":
            sys.exit(run_listen_job(args))
        if args.command == "job":
            sys.exit(run_job(args))
        if args.command == "tts":
            out = tts(args.model, args.text, args.out, args.instruct)
        elif args.command == "listen-stream":
            out = listen_stream(args.model, args.audio, args.chunk_seconds)
        elif args.command == "listen":
            out = listen(args.model, args.audio)
        elif args.command == "stt":
            out = stt(args.model, args.audio, args.language)
        else:
            spoken = tts(args.tts, args.text, args.out, args.instruct)
            heard = stt(args.stt, args.out)
            out = {"tts": spoken, "stt": heard, "text": args.text, "heard": heard["text"], "wordErrorRate": round(wer(args.text, heard["text"]), 4)}
    print(json.dumps(out), file=proto_out)


if __name__ == "__main__":
    main()
