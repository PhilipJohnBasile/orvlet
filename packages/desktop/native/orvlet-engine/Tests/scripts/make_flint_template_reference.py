# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
#
# Reference prompt ids for row 2038: renders conversations with the Flint checkpoint's own chat template through
# Hugging Face transformers (the interpreter bundled with rec, github.com/recursive-oss/rec, Apache-2.0) and records
# the token ids and text. Run: <rec python> make_flint_template_reference.py <model dir> <out.json>
import json, sys
from pathlib import Path
from transformers import PreTrainedTokenizerFast

directory, out = Path(sys.argv[1]), Path(sys.argv[2])
tokenizer = PreTrainedTokenizerFast.from_pretrained(directory, local_files_only=True, fix_mistral_regex=False)
tokenizer.chat_template = (directory / "chat_template.jinja").read_text()
def sort_keys(value):
    if isinstance(value, dict): return {k: sort_keys(value[k]) for k in sorted(value)}
    if isinstance(value, list): return [sort_keys(v) for v in value]
    return value

# The Engine's template path hands tool schemas to the template with sorted keys (as it does for every model),
# so the reference does the same: only the tool schema key order differs from an unsorted render.
TOOLS = sort_keys([{"type": "function", "function": {"name": "get_weather", "description": "Get the weather for a city",
  "parameters": {"type": "object", "properties": {"city": {"type": "string"}, "days": {"type": "integer"}}, "required": ["city"]}}}])
CASES = {
  "plain-two-turn-with-reasoning": {"messages": [
    {"role": "system", "content": "You are a careful assistant."},
    {"role": "user", "content": "What is 12 times 7?"},
    {"role": "assistant", "content": "12 times 7 equals 84.", "reasoning_content": "12 * 7 = 84."},
    {"role": "user", "content": "And times 3?"}], "tools": None},
  "tool-round-trip-with-reasoning": {"messages": [
    {"role": "user", "content": "What's the weather in Paris for 3 days?"},
    {"role": "assistant", "content": "I'll look that up.", "reasoning_content": "Call get_weather with Paris and 3.",
     "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "get_weather", "arguments": {"city": "Paris", "days": 3}}}]},
    {"role": "tool", "tool_call_id": "call_1", "content": "Sunny, 21 C"},
    {"role": "user", "content": "Thanks. Now Rome."}], "tools": TOOLS},
  "no-reasoning-history": {"messages": [
    {"role": "user", "content": "Hi"}, {"role": "assistant", "content": "Hello!"}, {"role": "user", "content": "Bye"}], "tools": None},
}
result = {}
for name, case in CASES.items():
    text = tokenizer.apply_chat_template(case["messages"], tools=case["tools"], add_generation_prompt=True, tokenize=False)
    ids = tokenizer.apply_chat_template(case["messages"], tools=case["tools"], add_generation_prompt=True, tokenize=True)
    ids = list(ids["input_ids"]) if hasattr(ids, "keys") else list(ids)
    result[name] = {"messages": case["messages"], "tools": case["tools"], "text": text, "ids": ids}
    print(name, len(ids))
out.write_text(json.dumps(result, indent=1))
