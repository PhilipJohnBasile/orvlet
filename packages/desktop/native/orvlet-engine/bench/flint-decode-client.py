#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
#
# Decode-rate client for row 2040: streams one OpenAI-compatible chat completion and reports time to first token and
# decode tokens per second (first token excluded, so prefill is not in the rate). Same prompt bytes for every runtime.
#   flint-decode-client.py --base http://127.0.0.1:11500 --key <token> --model flint --context-tokens 1000 --max-tokens 1024 --runs 5
import argparse, json, time, urllib.request, statistics

def prompt(tokens):
    para = "The harbour log lists crates, tides and weather for the day, with nothing unusual to report. "
    body = "Read the notes, then write a long, detailed story about a lighthouse keeper, at least 2000 words.\n\n"
    while len(body) < tokens * 4: body += para
    return body[: tokens * 4] + "\n\nNow write the story."

def run(base, key, model, tokens, max_tokens, nonce):
    text = f"Request {nonce}. " + prompt(tokens)
    body = json.dumps({"model": model, "messages": [{"role": "user", "content": text}], "stream": True, "max_tokens": max_tokens,
                       "temperature": 0, "stream_options": {"include_usage": True}}).encode()
    request = urllib.request.Request(base + "/v1/chat/completions", body, {"Content-Type": "application/json", "Authorization": "Bearer " + key})
    start = time.time(); first = last = None; count = 0; usage = None; stamps = []
    with urllib.request.urlopen(request, timeout=7200) as response:
        for raw in response:
            line = raw.decode().strip()
            if not line.startswith("data: ") or line == "data: [DONE]": continue
            chunk = json.loads(line[6:])
            if chunk.get("usage"): usage = chunk["usage"]
            for choice in chunk.get("choices", []):
                delta = choice.get("delta", {})
                if delta.get("content") or delta.get("reasoning_content") or delta.get("reasoning"):
                    now = time.time(); first = first or now; last = now; count += 1
    completion = (usage or {}).get("completion_tokens", count)
    prompt_tokens = (usage or {}).get("prompt_tokens")
    rate = (completion - 1) / (last - first) if first and last and last > first and completion > 1 else None
    return {"ttft": (first - start) if first else None, "completion_tokens": completion, "prompt_tokens": prompt_tokens, "decode_tps": rate}

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True); ap.add_argument("--key", required=True); ap.add_argument("--model", default="flint")
    ap.add_argument("--context-tokens", type=int, default=1000); ap.add_argument("--max-tokens", type=int, default=1024)
    ap.add_argument("--runs", type=int, default=5); ap.add_argument("--out")
    a = ap.parse_args()
    results = [run(a.base, a.key, a.model, a.context_tokens, a.max_tokens, f"{time.time_ns()}-{i}") for i in range(a.runs)]
    rates = [r["decode_tps"] for r in results if r["decode_tps"]]
    summary = {"context_tokens": a.context_tokens, "runs": results, "median_decode_tps": statistics.median(rates) if rates else None}
    print(json.dumps(summary, indent=1))
    if a.out: open(a.out, "w").write(json.dumps(summary, indent=1))
