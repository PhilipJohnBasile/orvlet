#!/usr/bin/env python3
"""Greedy reference tokens for a real Raon-1 checkpoint, from KRAFTON's own modeling code.

Loads the checkpoint with its bundled `modeling_raon1_*.py` (bfloat16, CPU, no presence penalty),
renders the chat template for a fixed prompt and records the prompt token ids, the greedy token ids
and the decoded reply. NativeRaon1Tests.realCheckpointGreedyTokensMatchReference compares the native
engine's greedy tokens against this file.

usage: raon1_real_greedy.py <checkpoint dir> <out.json> [max_new_tokens] [enable_thinking 0|1] [effort]
"""
import json
import sys
import time

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer

PROMPT = "What is the capital of France? Answer in one short sentence."


def main() -> None:
    folder, out_path = sys.argv[1], sys.argv[2]
    max_new = int(sys.argv[3]) if len(sys.argv) > 3 else 32
    thinking = len(sys.argv) > 4 and sys.argv[4] == "1"
    effort = sys.argv[5] if len(sys.argv) > 5 else None
    tokenizer = AutoTokenizer.from_pretrained(folder)
    started = time.time()
    model = AutoModelForCausalLM.from_pretrained(
        folder, trust_remote_code=True, dtype=torch.bfloat16).eval()
    if hasattr(model, "set_reasoning_effort"):
        model.set_reasoning_effort(effort if thinking else "none")
    load = time.time() - started
    text = tokenizer.apply_chat_template(
        [{"role": "user", "content": PROMPT}], tokenize=False, add_generation_prompt=True,
        enable_thinking=thinking)
    prompt_ids = tokenizer(text, add_special_tokens=False)["input_ids"]
    started = time.time()
    # Plain greedy loop through the model's own hybrid cache (no penalties, EOS not special-cased),
    # the same token count the native TokenIterator produces.
    ids = []
    with torch.no_grad():
        out = model(input_ids=torch.tensor([prompt_ids]), use_cache=True)
        for _ in range(max_new):
            token = int(out.logits[0, -1].float().argmax())
            ids.append(token)
            out = model(input_ids=torch.tensor([[token]]), past_key_values=out.past_key_values, use_cache=True)
    payload = {
        "generator": "Tests/scripts/raon1_real_greedy.py",
        "torch": torch.__version__, "dtype": "bfloat16", "device": "cpu",
        "prompt": PROMPT, "enable_thinking": thinking, "effort": effort,
        "prompt_text": text, "prompt_ids": prompt_ids, "greedy_ids": ids,
        "greedy_text": tokenizer.decode(ids), "load_seconds": load, "generate_seconds": time.time() - started,
    }
    with open(out_path, "w") as handle:
        json.dump(payload, handle, indent=1)
    print(json.dumps({k: payload[k] for k in ("greedy_text", "load_seconds", "generate_seconds")}))


if __name__ == "__main__":
    main()
