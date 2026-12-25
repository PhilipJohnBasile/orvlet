#!/usr/bin/env python3
"""Greedy references for PrismHadamardRealPackTests / PrismHadamardDecodeRealPackTests.

The pack's bundled runtime (`runtime/vision_artifact.py` for vision packs,
`runtime/artifact.py` for text-only packs) loads the weights; this script only
imports it and records outputs, copying no Prism ML code into Orvlet.

Each of the 8 prompts is rendered twice (thinking off and on) through the
pack's `chat_template.jinja`, then decoded greedily: one full-prompt prefill,
then one token per step, argmax in float32, stopping at an eos id (the eos id
itself is not recorded). The Swift tests compare prompt ids, greedy ids and
first-step top-10 logits against these records, and require the first
divergence to be at or after token 64.

A second file renders the tool prompts with tool-schema keys sorted
recursively (plain Jinja2 `sort_keys=True` dict order) for backward
compatibility with sorted-key reference checks; the primary file preserves
canonical/insertion key order (`sort_keys=False`), matching Hugging Face
transformers and Orvlet's `NativeMLXTokenizer.orderedToolsValue`. Non-tool
prompts are shared between both files without running greedy decode twice.

usage: make_prism_hadamard_refs.py <pack> <refs.json> <sorted-tool-refs.json>
"""
import json
import os
import sys
from pathlib import Path

import mlx.core as mx
from jinja2.sandbox import ImmutableSandboxedEnvironment
from tokenizers import Tokenizer

MAX_TOKENS = 128


def render(template, messages, tools, enable_thinking):
    return template.render(
        messages=messages,
        tools=tools,
        add_generation_prompt=True,
        enable_thinking=enable_thinking,
    )


def sorted_keys(value):
    if isinstance(value, dict):
        return {key: sorted_keys(value[key]) for key in sorted(value)}
    if isinstance(value, list):
        return [sorted_keys(item) for item in value]
    return value


def greedy(model, prompt_ids, eos):
    # Drive `model.language_model` directly, matching `mlx_vlm.generate.generate_step`:
    # calling the top-level VLM wrapper on single-token decode steps re-runs
    # `get_input_embeddings` -> `get_rope_index`, which resets `position_ids` to `[[0]]`
    # instead of advancing from `cache.offset + _rope_deltas`.
    lm = model.language_model
    if hasattr(lm, "_position_ids"):
        lm._position_ids = None
    if hasattr(lm, "_rope_deltas"):
        lm._rope_deltas = None
    cache = lm.make_cache()
    x = mx.array([prompt_ids])
    ids, gaps, first_top10 = [], [], None
    for step in range(MAX_TOKENS):
        logits = lm(x, cache=cache).logits[:, -1, :].astype(mx.float32)
        mx.eval(logits)
        values = logits.tolist()[0]
        order = sorted(range(len(values)), key=lambda i: (-values[i], i))
        if step == 0:
            first_top10 = [{"id": i, "logit": values[i]} for i in order[:10]]
        gaps.append(values[order[0]] - values[order[1]])
        nxt = order[0]
        if nxt in eos:
            break
        ids.append(nxt)
        x = mx.array([[nxt]])
    return ids, gaps, first_top10


def main():
    pack = Path(sys.argv[1])
    sys.path.insert(0, str(pack / "runtime"))
    from vision_artifact import load_vl_model

    model, _processor, _config = load_vl_model(pack)
    tokenizer = Tokenizer.from_file(str(pack / "tokenizer.json"))
    generation = json.loads((pack / "generation_config.json").read_text())
    eos_raw = generation.get("eos_token_id", [])
    eos = set(eos_raw if isinstance(eos_raw, list) else [eos_raw])
    env = ImmutableSandboxedEnvironment(trim_blocks=True, lstrip_blocks=True)
    # Jinja's `tojson` sorts keys by default; the engine renders tool schemas in
    # insertion order, so preserve dict order and sort explicitly only for the
    # sorted-tool file.
    env.policies["json.dumps_kwargs"] = {"sort_keys": False}
    template = env.from_string((pack / "chat_template.jinja").read_text())

    weather_tool = {
        "type": "function",
        "function": {
            "name": "get_weather",
            "description": "Get the current weather for a city.",
            "parameters": {
                "type": "object",
                "properties": {
                    "city": {"type": "string", "description": "City name."},
                    "units": {"type": "string", "enum": ["celsius", "fahrenheit"]},
                },
                "required": ["city"],
            },
        },
    }
    long_text = (
        "The history of the printing press begins in the fifteenth century, when "
        "movable type transformed the production of books. Before Gutenberg, "
        "manuscripts were copied by hand, a slow and expensive process that "
        "limited the spread of knowledge. Within decades, printed books were "
        "circulating across Europe, and by the end of the century hundreds of "
        "thousands of volumes had been produced. The press lowered the cost of "
        "books, standardized spelling, and made pamphlets and newspapers "
        "possible. Scholars credit it with accelerating the Renaissance, the "
        "Reformation, and the Scientific Revolution. "
    )
    prompts = [
        ("p1-arith", [{"role": "user", "content": "What is 2 plus 2? Answer with the number only."}], None),
        ("p2-code", [{"role": "user", "content": "Write a Python function that returns the square of a number."}], None),
        ("p3-ice", [{"role": "user", "content": "In two sentences, explain why ice floats on water."}], None),
        ("p4-system", [
            {"role": "system", "content": "You are a helpful assistant. Answer concisely."},
            {"role": "user", "content": "What is the capital of France? Answer in one word."},
        ], None),
        ("p5-translate", [{"role": "user", "content": "Translate 'good morning' into French."}], None),
        ("p6-colors", [{"role": "user", "content": "List three primary colors, one per line."}], None),
        ("p7-tools", [{"role": "user", "content": "What is the weather in Paris?"}], [weather_tool]),
        ("p8-long", [{"role": "user", "content": long_text * 4 + "Summarize the passage in one sentence."}], None),
    ]

    cached_non_tool = {}

    def build(sort_tools):
        cases = []
        for stem, messages, tools in prompts:
            use_tools = [sorted_keys(tool) for tool in tools] if sort_tools and tools else tools
            for thinking in (False, True):
                case_id = f"{stem}-{'think' if thinking else 'nothink'}"
                if tools is None and case_id in cached_non_tool:
                    cases.append(cached_non_tool[case_id])
                    continue
                rendered = render(template, messages, use_tools, thinking)
                prompt_ids = tokenizer.encode(rendered, add_special_tokens=False).ids
                ids, gaps, first_top10 = greedy(model, prompt_ids, eos)
                case = {
                    "id": case_id,
                    "messages": messages,
                    "enable_thinking": thinking,
                    "prompt_ids": prompt_ids,
                    "greedy_ids": ids,
                    "top2_logit_gap_per_step": gaps,
                    "first_step_top10_logits": first_top10,
                }
                if tools is not None:
                    case["tools"] = use_tools
                else:
                    cached_non_tool[case_id] = case
                cases.append(case)
                tag = "sorted" if sort_tools and tools else "ref"
                print(
                    f"[{tag}] {case['id']}: prompt {len(prompt_ids)} tokens, greedy {len(ids)} tokens",
                    flush=True,
                )
        return {
            "eos_ids": sorted(eos),
            "mlx_enable_tf32": os.environ.get("MLX_ENABLE_TF32"),
            "cases": cases,
        }

    Path(sys.argv[2]).write_text(json.dumps(build(False), indent=1))
    Path(sys.argv[3]).write_text(json.dumps(build(True), indent=1))


if __name__ == "__main__":
    main()
