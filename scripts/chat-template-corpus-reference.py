#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Chat-template render corpus: frozen models and the Hugging Face reference render (row 2255).

Two modes, both local-file only (HF_HUB_OFFLINE is forced before transformers is imported, so a
missing local file is an error rather than a download):

  sync-models   Scan the local model library, freeze every shipped model's chat-template sources
                and the special-token context into fixtures/chat-template-corpus/models.json.
  reference     Render every corpus case with the reference Hugging Face Jinja renderer
                (transformers `apply_chat_template`, tokenize=False) and freeze the bytes into
                fixtures/chat-template-corpus/reference-hf.json.

Usage:
  scripts/media-tools/.venv/bin/python scripts/chat-template-corpus-reference.py sync-models
  scripts/media-tools/.venv/bin/python scripts/chat-template-corpus-reference.py reference
  scripts/media-tools/.venv/bin/python scripts/chat-template-corpus-reference.py verify
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys

# Local files only: the reference render must never reach the network.
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

REPOSITORY_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURE_DIRECTORY = os.path.join(
    REPOSITORY_ROOT, "packages", "desktop", "native", "orvlet-engine", "fixtures", "chat-template-corpus"
)
CORPUS_PATH = os.path.join(FIXTURE_DIRECTORY, "corpus.json")
MODELS_PATH = os.path.join(FIXTURE_DIRECTORY, "models.json")
REFERENCE_PATH = os.path.join(FIXTURE_DIRECTORY, "reference-hf.json")

# The eight attributes swift-transformers injects into the template context
# (Sources/Tokenizers/Tokenizer.swift, specialTokenAttributes).
SPECIAL_TOKEN_ATTRIBUTES = [
    "bos_token",
    "eos_token",
    "unk_token",
    "sep_token",
    "pad_token",
    "cls_token",
    "mask_token",
    "additional_special_tokens",
]


def sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def read_json(path: str):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def write_json(path: str, value) -> str:
    payload = json.dumps(value, ensure_ascii=False, indent=1, sort_keys=False) + "\n"
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(payload)
    return sha256(payload)


def template_sources(directory: str):
    """EngineChatTemplateBase.read's source precedence for a non-GGUF model folder."""
    jinja = os.path.join(directory, "chat_template.jinja")
    if os.path.exists(jinja):
        with open(jinja, "r", encoding="utf-8") as handle:
            return {"default": handle.read(), "tool_use": None}, "chat_template.jinja"
    json_path = os.path.join(directory, "chat_template.json")
    if os.path.exists(json_path):
        document = read_json(json_path)
        if isinstance(document.get("chat_template"), str):
            return {"default": document["chat_template"], "tool_use": None}, "chat_template.json"
    config_path = os.path.join(directory, "tokenizer_config.json")
    if not os.path.exists(config_path):
        return None, None
    config = read_json(config_path)
    chat_template = config.get("chat_template")
    if isinstance(chat_template, str):
        return {"default": chat_template, "tool_use": None}, "tokenizer_config.json"
    if isinstance(chat_template, list):
        sources = {"default": None, "tool_use": None}
        for item in chat_template:
            if not isinstance(item, dict):
                continue
            if item.get("name") == "default" and isinstance(item.get("template"), str):
                sources["default"] = item["template"]
            if item.get("name") == "tool_use" and isinstance(item.get("template"), str):
                sources["tool_use"] = item["template"]
        if sources["default"] or sources["tool_use"]:
            return sources, "tokenizer_config.json"
    return None, None


def special_token_context(directory: str) -> dict:
    """The eight special-token context values, as swift-transformers derives them from the config."""
    config_path = os.path.join(directory, "tokenizer_config.json")
    context = {}
    if not os.path.exists(config_path):
        return context
    config = read_json(config_path)
    for key in SPECIAL_TOKEN_ATTRIBUTES:
        value = config.get(key)
        if value is None:
            continue
        if isinstance(value, str):
            context[key] = value
        elif isinstance(value, dict) and isinstance(value.get("content"), str):
            context[key] = value["content"]
        elif isinstance(value, list):
            strings = [item if isinstance(item, str) else (item.get("content") if isinstance(item, dict) else None)
                       for item in value]
            if any(item is None for item in strings):
                continue
            context[key] = strings
        else:
            continue
    return context


def is_gguf(directory: str) -> bool:
    for name in os.listdir(directory):
        if name.endswith(".gguf"):
            return True
    return False


def model_library() -> str:
    return os.environ.get("ORVLET_MODEL_LIBRARY") or os.path.expanduser("~/.orvlet/models")


def load_tokenizer(directory: str):
    """The local tokenizer, offline. A config that names a backend class this transformers build
    has not (Llama-Guard names `TokenizersBackend`) loads from tokenizer.json directly instead."""
    from transformers import AutoTokenizer, PreTrainedTokenizerFast  # noqa: PLC0415

    try:
        return AutoTokenizer.from_pretrained(directory, trust_remote_code=False, local_files_only=True)
    except Exception as error:  # noqa: BLE001 - the fallback below decides whether this is fatal
        tokenizer_path = os.path.join(directory, "tokenizer.json")
        config_path = os.path.join(directory, "tokenizer_config.json")
        if not os.path.exists(tokenizer_path) or not os.path.exists(config_path):
            raise error
        config = read_json(config_path)
        keywords = {}
        for key in SPECIAL_TOKEN_ATTRIBUTES:
            value = config.get(key)
            if isinstance(value, (str, list)):
                keywords[key] = value
            elif isinstance(value, dict) and isinstance(value.get("content"), str):
                keywords[key] = value["content"]
        from tokenizers import Tokenizer as BackendTokenizer  # noqa: PLC0415

        backend = BackendTokenizer.from_file(tokenizer_path)
        tokenizer = PreTrainedTokenizerFast(tokenizer_object=backend, **keywords)
        if isinstance(config.get("chat_template"), str):
            tokenizer.chat_template = config["chat_template"]
        elif config.get("chat_template") is not None:
            tokenizer.chat_template = config["chat_template"]
        return tokenizer


def sync_models() -> int:
    library = model_library()
    models = []
    excluded = []
    for entry in sorted(os.listdir(library)):
        directory = os.path.join(library, entry)
        if not os.path.isdir(directory) or is_gguf(directory):
            if os.path.isdir(directory) and is_gguf(directory):
                excluded.append({"id": entry, "reason": "GGUF: its template comes from GGUF metadata and is rendered by llama.cpp, not the Jinja path"})
            continue
        sources, origin = template_sources(directory)
        if not sources or not (sources["default"] or sources["tool_use"]):
            excluded.append({"id": entry, "reason": "no chat template in chat_template.jinja, chat_template.json or tokenizer_config.json"})
            continue
        models.append({
            "id": entry,
            "origin": origin,
            "sources": sources,
            "specialTokens": special_token_context(directory),
            "templateSha256": {
                name: sha256(value) for name, value in sources.items() if value is not None
            },
        })
    document = {
        "row": 2255,
        "library": os.path.basename(os.path.abspath(library)),
        "specialTokenAttributes": SPECIAL_TOKEN_ATTRIBUTES,
        "models": models,
        "excluded": excluded,
    }
    digest = write_json(MODELS_PATH, document)
    print(f"models.json: {len(models)} shipped models, {len(excluded)} excluded, sha256 {digest}")
    for model in models:
        print(f"  {model['id']}: {model['origin']} default={_short(model['sources']['default'])} tool_use={_short(model['sources']['tool_use'])}")
    for item in excluded:
        print(f"  excluded {item['id']}: {item['reason']}")
    return 0


def _short(value) -> str:
    if value is None:
        return "-"
    return f"{len(value)} chars {sha256(value)[:12]}"


def case_payload(corpus: dict, case: dict):
    tools = corpus["tools"] if case.get("tools") else None
    return case["messages"], tools, case.get("additionalContext") or {}


def reference() -> int:

    corpus = read_json(CORPUS_PATH)
    models = read_json(MODELS_PATH)
    renders = {}
    tokenizer_notes = {}
    for model in models["models"]:
        directory = os.path.join(model_library(), model["id"])
        if not os.path.isdir(directory):
            tokenizer_notes[model["id"]] = f"model folder absent: {model['id']}"
            continue
        try:
            tokenizer = load_tokenizer(directory)
        except Exception as error:  # noqa: BLE001 - recorded, never hidden
            tokenizer_notes[model["id"]] = f"tokenizer load failed: {error}"
            continue
        for case in corpus["cases"]:
            messages, tools, extra = case_payload(corpus, case)
            variant = "tool_use" if tools and model["sources"].get("tool_use") else "default"
            source = model["sources"].get(variant) or model["sources"].get("default")
            if source is None:
                tokenizer_notes[f"{model['id']}/{case['id']}"] = "no template source for the selected variant"
                continue
            try:
                rendered = tokenizer.apply_chat_template(
                    messages,
                    tools=tools,
                    chat_template=source,
                    add_generation_prompt=True,
                    tokenize=False,
                    **extra,
                )
            except Exception as error:  # noqa: BLE001 - a render failure is a recorded mismatch detail
                renders[f"{model['id']}/{case['id']}"] = {
                    "variant": variant,
                    "error": f"{type(error).__name__}: {error}",
                }
                continue
            renders[f"{model['id']}/{case['id']}"] = {
                "variant": variant,
                "text": rendered,
                "sha256": sha256(rendered),
                "bytes": len(rendered.encode("utf-8")),
            }
    document = {
        "row": 2255,
        "renderer": f"transformers apply_chat_template (tokenize=False, jinja2)",
        "cases": len(corpus["cases"]),
        "models": len(models["models"]),
        "renders": renders,
        "unavailable": tokenizer_notes,
    }
    digest = write_json(REFERENCE_PATH, document)
    failures = [key for key, value in renders.items() if "error" in value]
    print(f"reference-hf.json: {len(renders)} renders ({len(failures)} render errors), sha256 {digest}")
    for key in failures:
        print(f"  error {key}: {renders[key]['error']}")
    for key, note in tokenizer_notes.items():
        print(f"  unavailable {key}: {note}")
    return 0


def verify() -> int:
    """Determinism: re-render in memory and compare with the frozen reference file."""
    corpus = read_json(CORPUS_PATH)
    frozen = read_json(REFERENCE_PATH)
    models = read_json(MODELS_PATH)

    mismatched = 0
    for model in models["models"]:
        directory = os.path.join(model_library(), model["id"])
        if not os.path.isdir(directory):
            continue
        try:
            tokenizer = load_tokenizer(directory)
        except Exception:  # noqa: BLE001
            continue
        for case in corpus["cases"]:
            key = f"{model['id']}/{case['id']}"
            frozen_entry = frozen["renders"].get(key)
            if frozen_entry is None or "text" not in frozen_entry:
                continue
            messages, tools, extra = case_payload(corpus, case)
            variant = frozen_entry["variant"]
            source = model["sources"].get(variant) or model["sources"].get("default")
            rendered = tokenizer.apply_chat_template(
                messages, tools=tools, chat_template=source, add_generation_prompt=True,
                tokenize=False, **extra,
            )
            if rendered != frozen_entry["text"]:
                mismatched += 1
                print(f"  mismatch {key}: regenerated render differs from the frozen reference")
    print(f"verify: {mismatched} differences against the frozen reference")
    return 1 if mismatched else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["sync-models", "reference", "verify"], nargs="?", default="reference")
    arguments = parser.parse_args()
    if arguments.mode == "sync-models":
        return sync_models()
    if arguments.mode == "verify":
        return verify()
    return reference()


if __name__ == "__main__":
    sys.exit(main())
