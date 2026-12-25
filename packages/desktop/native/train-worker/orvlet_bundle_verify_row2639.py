# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""CPU check of an adapter bundle before it is exported (row 2639).

Loads the base model with the staged adapter on the CPU device (never the GPU), confirms the adapter
layers were attached and carry non-zero weights, and answers one fixed prompt with greedy decoding.
Reports measurements only; Main owns the bundle, its files and its manifest. MLX imports stay inside
the call. Nothing here reads the training dataset.
"""

import hashlib
import json
import math
import time
from pathlib import Path

# The same prompt is used for every bundle, so two bundles of one base model can be compared.
FIXED_PROMPT = "Reply with one short sentence: what is two plus two?"
MAX_NEW_TOKENS = 24


def _adapter_layers(model):
    """Names of modules that carry LoRA/DoRA factors and whether any factor is non-zero."""
    import mlx.core as mx

    names = []
    nonzero = False
    for name, module in model.named_modules():
        if hasattr(module, "lora_a") and hasattr(module, "lora_b"):
            names.append(name)
            if not nonzero:
                nonzero = bool(mx.any(module.lora_b != 0).item()) or bool(mx.any(module.lora_a != 0).item())
    return names, nonzero


def _greedy_answer(model, tokenizer, prompt, max_new_tokens):
    """Greedy decoding with a plain loop on the current (CPU) device.

    mlx-lm's `generate` wraps the run in a GPU wired-memory limit that reads Metal device info, which
    a CPU default device does not report; this loop needs only the model, its cache and argmax.
    """
    import mlx.core as mx
    from mlx_lm.models.cache import make_prompt_cache

    cache = make_prompt_cache(model)
    tokens = mx.array(tokenizer.encode(prompt))[None]
    produced = []
    eos = set(getattr(tokenizer, "eos_token_ids", None) or ([tokenizer.eos_token_id] if tokenizer.eos_token_id is not None else []))
    for _ in range(max_new_tokens):
        logits = model(tokens, cache=cache)[:, -1, :]
        next_token = mx.argmax(logits, axis=-1)
        mx.eval(next_token)
        token = int(next_token.item())
        if token in eos:
            break
        produced.append(token)
        tokens = next_token[None]
    return tokenizer.decode(produced) if produced else ""


def verify_bundle(config_path, emit):
    config = json.loads(Path(config_path).read_text(encoding="utf-8"))
    import mlx.core as mx

    mx.set_default_device(mx.cpu)
    device = str(mx.default_device())
    if "cpu" not in device.lower():
        raise RuntimeError("The verification could not select the CPU device (%s)." % device)
    started = time.monotonic()
    from mlx_lm.utils import load

    model, tokenizer = load(config["modelPath"], adapter_path=config["adapterDirectory"])
    layers, nonzero = _adapter_layers(model)
    if not layers:
        raise RuntimeError("No adapter layers were attached to the base model.")
    if not nonzero:
        raise RuntimeError("The adapter's weights are all zero; it would not change the model.")
    prompt = FIXED_PROMPT
    if getattr(tokenizer, "chat_template", None):
        prompt = tokenizer.apply_chat_template([{"role": "user", "content": FIXED_PROMPT}], tokenize=False, add_generation_prompt=True)
    text = _greedy_answer(model, tokenizer, prompt, MAX_NEW_TOKENS)
    tokens = len(tokenizer.encode(text)) if text else 0
    if not text.strip() or tokens == 0:
        raise RuntimeError("The model with the adapter produced no answer to the fixed prompt.")
    # A forward pass over the prompt must give finite logits.
    ids = mx.array(tokenizer.encode(prompt))[None]
    logits = model(ids)
    mx.eval(logits)
    if not bool(mx.all(mx.isfinite(logits)).item()):
        raise RuntimeError("The model with the adapter produced non-finite values.")
    emit(
        "bundle-verification",
        result={
            "version": 1,
            "device": "cpu",
            "adapterLayers": len(layers),
            "prompt": FIXED_PROMPT,
            "promptSHA256": hashlib.sha256(FIXED_PROMPT.encode("utf-8")).hexdigest(),
            "answer": text.strip()[:400],
            "answerTokens": tokens,
            "seconds": round(time.monotonic() - started, 3),
            "logitsFinite": True,
        },
    )
