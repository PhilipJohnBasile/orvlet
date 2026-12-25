#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Reference greedy decodes for scripts/verify-meta-open-models-acceptance.py (specs/meta-open-models.md).

Decodes the qualification's parity prompt for each named checkpoint with an independent runtime on
the same weights and writes one JSON file the qualification reads with --reference:
  - MLX checkpoints: mlx-lm (text) or mlx-vlm (Muse Glimmer's language model), a plain greedy loop
    that records each step's token text, its logit and the runner-up's logit;
  - GGUF checkpoints: a llama.cpp `llama-server` (pass --llama-server; started on 127.0.0.1 and
    stopped afterwards), `/completion` at temperature 0 with the top-2 probabilities.

Unlike the qualification itself this needs mlx-lm/mlx-vlm or llama.cpp installed. It downloads
nothing and only reads the model folders it is given.

  python3 scripts/meta-open-models-reference.py --output ref.json \\
    --model glimmer-mlx=/path/to/folder [--model scout-gguf=/path/to/first.gguf --llama-server llama-server]
"""

import argparse
import http.client
import importlib.util
import json
from pathlib import Path
import socket
import subprocess
import time

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("meta_acceptance", HERE / "verify-meta-open-models-acceptance.py")
acceptance = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(acceptance)


def eos_ids(tokenizer):
    value = getattr(tokenizer, "eos_token_ids", None)
    if value is None:
        value = tokenizer.eos_token_id
    return set(value) if isinstance(value, (list, tuple, set)) else {value}


def mlx_followup(folder, vision, steps=80):
    """The greedy answer to the qualification's tool turn on the checkpoint's own (Transformers) template."""
    import mlx.core as mx
    from mlx_lm.models.cache import make_prompt_cache
    if vision:
        from mlx_vlm import load
        model, processor = load(folder)
        tokenizer = getattr(processor, "tokenizer", processor)
        language = model.language_model
    else:
        from mlx_lm import load
        language, tokenizer = load(folder)
    messages = json.loads(json.dumps(acceptance.FOLLOWUP_MESSAGES))
    for message in messages:
        for call in message.get("tool_calls", []):
            call["function"]["arguments"] = json.loads(call["function"]["arguments"])
    text = tokenizer.apply_chat_template(messages, tools=[acceptance.WEATHER_TOOL], add_generation_prompt=True, tokenize=False)
    ids = tokenizer.encode(text, add_special_tokens=False)
    cache = make_prompt_cache(language)
    x, out = mx.array([ids]), []
    eos = eos_ids(tokenizer)
    for _ in range(steps):
        result = language(x, cache=cache)
        token = int(mx.argmax((result.logits if hasattr(result, "logits") else result)[0, -1]).item())
        if token in eos:
            break
        out.append(token)
        x = mx.array([[token]])
    return tokenizer.decode(out)


def mlx_decode(folder, prompt, steps, vision):
    import mlx.core as mx
    from mlx_lm.models.cache import make_prompt_cache
    if vision:
        from mlx_vlm import load
        import mlx_vlm
        model, processor = load(folder)
        tokenizer = getattr(processor, "tokenizer", processor)
        language = model.language_model
        runtime = f"mlx-vlm {mlx_vlm.__version__}, mlx {mx.__version__}"
    else:
        from mlx_lm import load
        import mlx_lm
        language, tokenizer = load(folder)
        runtime = f"mlx-lm {mlx_lm.__version__}, mlx {mx.__version__}"
    ids = tokenizer.encode(prompt, add_special_tokens=True)
    cache = make_prompt_cache(language)
    x = mx.array([ids])
    out = []
    for _ in range(steps):
        result = language(x, cache=cache)
        logits = (result.logits if hasattr(result, "logits") else result)[0, -1].astype(mx.float32)
        order = mx.argsort(-logits)[:2].tolist()
        out.append({"token": order[0], "text": tokenizer.decode([order[0]]), "logit": float(logits[order[0]].item()),
                    "second": order[1], "secondText": tokenizer.decode([order[1]]), "secondLogit": float(logits[order[1]].item())})
        if order[0] in eos_ids(tokenizer):
            break
        x = mx.array([[order[0]]])
    return {"runtime": runtime, "promptTokens": len(ids), "steps": out}


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def llama_decode(server, model, prompt, steps):
    port = free_port()
    version = subprocess.run([server, "--version"], capture_output=True, text=True)
    child = subprocess.Popen([server, "-m", model, "--host", "127.0.0.1", "--port", str(port), "-c", "8192", "-ngl", "99",
                              "--no-webui", "--jinja"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        deadline = time.monotonic() + 600
        while True:
            try:
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                connection.request("GET", "/health")
                if connection.getresponse().status == 200:
                    break
            except OSError:
                pass
            if child.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError("llama-server did not become ready")
            time.sleep(1)
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=900)
        connection.request("POST", "/completion", body=json.dumps({"prompt": prompt, "n_predict": steps, "temperature": 0,
            "top_k": 1, "n_probs": 2, "cache_prompt": False, "return_tokens": True, "post_sampling_probs": False}),
            headers={"Content-Type": "application/json"})
        value = json.loads(connection.getresponse().read())
        tokenized = http.client.HTTPConnection("127.0.0.1", port, timeout=60)
        tokenized.request("POST", "/tokenize", body=json.dumps({"content": prompt, "add_special": True, "parse_special": True}),
                          headers={"Content-Type": "application/json"})
        prompt_tokens = len(json.loads(tokenized.getresponse().read())["tokens"])
        out = []
        for item in value.get("completion_probabilities", []):
            top = item.get("top_logprobs") or item.get("top_probs") or []
            out.append({"text": item.get("token"), "logprob": item.get("logprob"),
                        "secondText": top[1]["token"] if len(top) > 1 else None,
                        "secondLogprob": top[1].get("logprob") if len(top) > 1 else None})
        line = (version.stdout + version.stderr).strip().splitlines()
        runtime = "llama.cpp " + " ".join(l for l in line if "version" in l)
        chat = http.client.HTTPConnection("127.0.0.1", port, timeout=900)
        chat.request("POST", "/v1/chat/completions", body=json.dumps({"messages": acceptance.FOLLOWUP_MESSAGES,
            "tools": [acceptance.WEATHER_TOOL], "temperature": 0, "max_tokens": 1024}), headers={"Content-Type": "application/json"})
        answer = json.loads(chat.getresponse().read())
        content = ((answer.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
        return {"runtime": runtime, "promptTokens": prompt_tokens, "steps": out,
                "followup": {"runtime": runtime, "content": content}}
    finally:
        child.terminate()
        try:
            child.wait(timeout=20)
        except subprocess.TimeoutExpired:
            child.kill()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--model", action="append", required=True, help="key=path (see MODELS in the qualification)")
    parser.add_argument("--llama-server", default="llama-server")
    args = parser.parse_args()
    results = json.loads(args.output.read_text()) if args.output.exists() else {}
    for item in args.model:
        key, path = item.split("=", 1)
        spec = acceptance.MODELS[key]
        prompt = acceptance.PARITY_PROMPTS[spec["family"]]
        if spec["format"] == "mlx":
            decoded = mlx_decode(path, prompt, acceptance.PARITY_TOKENS, vision=spec["family"] == "onyx")
        else:
            decoded = llama_decode(args.llama_server, path, prompt, acceptance.PARITY_TOKENS)
        results[key] = {"prompt": prompt, "source": spec["source"], "path": path, **decoded}
        if spec["format"] == "mlx" and spec["family"] != "guard":
            results[key]["followup"] = {"runtime": decoded["runtime"], "content": mlx_followup(path, spec["family"] == "onyx")}
        args.output.write_text(json.dumps(results, indent=1) + "\n")
        print(key, decoded["runtime"], repr("".join(s["text"] for s in decoded["steps"])), flush=True)


if __name__ == "__main__":
    raise SystemExit(main())
