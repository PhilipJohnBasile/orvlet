#!/usr/bin/env python3
# Rows 2977/2975: grows a recorded coding-agent trace (Kapitsa's bench harness, agent-traces/*.json) to a target context size.
# The task stays the same; a block of repository text is prepended to the system message, so every request carries it from the first
# turn (a prefix an engine can cache, as a real agent's repository context is) and the conversation then grows as recorded.
# Usage: agent-trace-pad.py --trace in.json --tokenizer <model folder> --corpus <text file> --target 32000 --seed 0 --out out.json
import argparse, json
from transformers import AutoTokenizer

ap = argparse.ArgumentParser()
ap.add_argument("--trace", required=True)
ap.add_argument("--tokenizer", required=True)
ap.add_argument("--corpus", required=True)
ap.add_argument("--target", type=int, required=True, help="prompt tokens of the LAST request after padding")
ap.add_argument("--seed", type=int, default=0, help="which slice of the corpus (a different agent gets a different slice)")
ap.add_argument("--out", required=True)
a = ap.parse_args()

trace = json.load(open(a.trace))
tok = AutoTokenizer.from_pretrained(a.tokenizer)
last = max(max(r["ref_prompt_tokens"].values()) for r in trace["requests"])
pad_tokens = max(0, a.target - last)
text = open(a.corpus, encoding="utf-8", errors="ignore").read()
header = "Repository context (read-only reference files for this task):\n\n"
ids = tok.encode(text, add_special_tokens=False)
start = (a.seed * 9_973) % max(1, len(ids) - pad_tokens)
block = tok.decode(ids[start:start + pad_tokens]) if pad_tokens else ""
extra = len(tok.encode(header + block + "\n\n", add_special_tokens=False))
system = trace["messages"][0]
assert system["role"] == "system", "the first recorded message is the system prompt"
system["content"] = header + block + "\n\n" + system["content"]
for r in trace["requests"]:
    for key in r["ref_prompt_tokens"]:
        r["ref_prompt_tokens"][key] += extra
trace["name"] = f"{trace['name']}-pad{a.target // 1000}k-s{a.seed}"
trace["description"] = f"{trace['description']} Padded with {extra} tokens of repository text (slice {a.seed}) so the last request reaches about {a.target} tokens."
json.dump(trace, open(a.out, "w"))
print(json.dumps({"out": a.out, "padTokens": extra, "firstRequest": min(max(r['ref_prompt_tokens'].values()) for r in trace['requests']),
                  "lastRequest": max(max(r['ref_prompt_tokens'].values()) for r in trace['requests'])}))
