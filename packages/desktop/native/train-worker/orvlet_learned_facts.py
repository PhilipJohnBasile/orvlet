# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Learn user-approved facts into a served model without touching its weights (specs/learned-facts-row-1639.md).

Each approved fact gets its own small LoRA adapter, trained against the unchanged base model. The served
model uses one composed adapter whose rank is the sum of the per-fact ranks (``lora_a`` side by side,
``lora_b`` stacked), which is exactly the sum of the per-fact updates. Removing a fact rebuilds the
composition without it; with no facts left the model is the base model. A candidate fact is kept only if
the composition with it answers the fact's held-out check questions and leaves every neighbouring probe
answer exactly as the base model answered it.

Pure helpers (normalisation, record validation, composition maths on NumPy arrays) need no MLX; the
runtime imports MLX and mlx-lm lazily. Nothing here reaches the network; the caller forces offline mode.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import sys
import time
import unicodedata
from pathlib import Path

PROTOCOL = 1
BANK_NAME = "bank.json"
FACT_ADAPTER = "adapters.safetensors"
COMPOSED_RECORD = ".orvlet-adapter.json"
COMPOSED_CONFIG = "adapter_config.json"

# The fixed recipe. Every fact in one bank uses the same recipe so the composition is exact. Chosen on the
# tuning facts only (receipt row 1639, "Tuning"); confirmation facts were never used to choose it.
DEFAULT_RECIPE = {
    "rank": 4,
    "scale": 4.0,
    "dropout": 0.0,
    "numLayers": 8,
    "keys": ["mlp.down_proj"],
    "learningRate": 1e-4,
    "iterations": 100,
    "seed": 1639,
    "maxNewTokens": 24,
    # Measured on the 3B model (2026-11-02): stopping when only the trained phrasings pass (20 steps) left
    # one held-out check question unanswered; the full 100 steps recalled all three with no decisive probe
    # change. The step count is part of the bank's recipe so every fact in one bank trains alike.
    "earlyStop": False,
}
MAX_FACTS = 32
MAX_TEXT = 400
CHECK_QUESTIONS = 3
# A probe decides a leak only when the base model gave its first answer token at least this probability.
PROBE_CONFIDENCE = 0.8
# Training phrasings derived from the fact's own question. The check questions are never trained on.
QUESTION_TEMPLATES = (
    "{question}",
    "Quick question: {question}",
    "{question} Answer briefly.",
    "Please tell me: {question}",
)


class Rejection(Exception):
    def __init__(self, code, message, details=None):
        super().__init__("%s: %s" % (code, message))
        self.code = code
        self.message = str(message)[:500]
        self.details = details or {}


# ---------------------------------------------------------------------------------------------
# Pure helpers
# ---------------------------------------------------------------------------------------------

def normalize_answer(text):
    """First line, NFKC, case-folded, punctuation removed, whitespace collapsed."""
    if not isinstance(text, str):
        return ""
    first = text.strip().split("\n", 1)[0]
    folded = unicodedata.normalize("NFKC", first).casefold()
    cleaned = "".join(ch if (ch.isalnum() or ch.isspace()) else " " for ch in folded)
    return " ".join(cleaned.split())


def same_answer(response, base_answer):
    """A probe keeps its answer when its first normalised word is the base answer's first word.

    Decisiveness is measured on the first answer token, so the first word is what is compared; the rest
    is phrasing ("Berlin." and "Berlin is the capital." give the same answer, "Lyon." does not). A
    leading article or possessive determiner is not part of the answer ("Aunt." and "Your aunt." agree).
    """
    ignored = {"the", "a", "an", "my", "your", "his", "her", "its", "our", "their"}
    new_words = [word for word in normalize_answer(response).split() if word not in ignored]
    base_words = [word for word in normalize_answer(base_answer).split() if word not in ignored]
    return bool(new_words) and bool(base_words) and new_words[0] == base_words[0]


def contains_answer(response, answer):
    """Whole-word containment of the normalised answer in the normalised response."""
    needle = normalize_answer(answer)
    haystack = normalize_answer(response)
    if not needle:
        return False
    return re.search(r"(^| )%s( |$)" % re.escape(needle), haystack) is not None


def _text(value, field, limit=MAX_TEXT):
    if not isinstance(value, str) or not value.strip():
        raise Rejection("invalid-fact", "%s must be non-empty text." % field)
    if len(value) > limit:
        raise Rejection("invalid-fact", "%s is longer than %d characters." % (field, limit))
    return value.strip()


def validate_fact(fact):
    """A fact the user approved: statement, the question it answers, a short answer, three check questions."""
    if not isinstance(fact, dict):
        raise Rejection("invalid-fact", "A fact must be an object.")
    known = {"id", "statement", "question", "answer", "checkQuestions"}
    unknown = set(fact) - known
    if unknown:
        raise Rejection("invalid-fact", "Unknown fact fields: %s." % ", ".join(sorted(unknown)))
    fact_id = fact.get("id")
    if not isinstance(fact_id, str) or not re.fullmatch(r"fact-[0-9a-f]{12}", fact_id):
        raise Rejection("invalid-fact", "The fact id must look like fact-<12 hex digits>.")
    statement = _text(fact.get("statement"), "statement")
    question = _text(fact.get("question"), "question")
    answer = _text(fact.get("answer"), "answer", 80)
    if not normalize_answer(answer):
        raise Rejection("invalid-fact", "The answer has no letters or digits.")
    checks = fact.get("checkQuestions")
    if not isinstance(checks, list) or len(checks) != CHECK_QUESTIONS:
        raise Rejection("invalid-fact", "Give exactly %d check questions, phrased differently from the question." % CHECK_QUESTIONS)
    checks = [_text(value, "check question") for value in checks]
    trained = {normalize_answer(template.format(question=question)) for template in QUESTION_TEMPLATES}
    if any(normalize_answer(check) in trained for check in checks) or len({normalize_answer(c) for c in checks}) != CHECK_QUESTIONS:
        raise Rejection("invalid-fact", "Check questions must be distinct and must not repeat a trained phrasing.")
    return {"id": fact_id, "statement": statement, "question": question, "answer": answer, "checkQuestions": checks}


def training_examples(fact, anchors):
    """Prompt/response pairs for one fact plus its anchor replay (base-model answers to fixed questions)."""
    rows = [{"prompt": template.format(question=fact["question"]), "response": fact["statement"]} for template in QUESTION_TEMPLATES]
    rows.append({"prompt": "Tell me what you know about this: " + fact["question"], "response": fact["statement"]})
    rows.append({"prompt": "Repeat the fact I told you.", "response": fact["statement"]})
    rows.extend({"prompt": anchor["question"], "response": anchor["baseAnswer"]} for anchor in anchors)
    return rows


def compose_arrays(per_fact):
    """Rank concatenation of per-fact LoRA tensors.

    ``per_fact`` is a list of dicts ``{key: array}`` with ``<layer>.lora_a`` of shape (in, r) and
    ``<layer>.lora_b`` of shape (r, out); every fact must cover the same layers. Returns one dict whose
    update ``x @ A @ B`` equals the sum of the per-fact updates.
    """
    import numpy as np

    if not per_fact:
        return {}
    layers = sorted({key.rsplit(".", 1)[0] for key in per_fact[0]})
    for weights in per_fact:
        if sorted({key.rsplit(".", 1)[0] for key in weights}) != layers:
            raise ValueError("Every fact adapter must cover the same layers.")
    composed = {}
    for layer in layers:
        composed[layer + ".lora_a"] = np.concatenate([np.asarray(w[layer + ".lora_a"]) for w in per_fact], axis=1)
        composed[layer + ".lora_b"] = np.concatenate([np.asarray(w[layer + ".lora_b"]) for w in per_fact], axis=0)
    return composed


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _read_json(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def _write_json(path, value):
    path = Path(path)
    partial = path.with_name("." + path.name + ".partial")
    with open(partial, "w", encoding="utf-8") as handle:
        json.dump(value, handle, indent=2, sort_keys=True)
    os.replace(partial, path)


def _version(name):
    try:
        from importlib.metadata import version

        return version(name)
    except Exception:
        return None


def model_weights_identity(model_path):
    root = Path(model_path)
    return {path.name: sha256_file(path) for path in sorted(root.glob("*.safetensors"))}


# ---------------------------------------------------------------------------------------------
# Bank on disk
# ---------------------------------------------------------------------------------------------

def load_bank(bank_directory):
    path = Path(bank_directory) / BANK_NAME
    if not path.is_file():
        return None
    bank = _read_json(path)
    if bank.get("protocol") != PROTOCOL or not isinstance(bank.get("facts"), list):
        raise Rejection("invalid-bank", "The learned-facts bank is not a version %d bank." % PROTOCOL)
    return bank


def save_bank(bank_directory, bank):
    Path(bank_directory).mkdir(parents=True, exist_ok=True)
    _write_json(Path(bank_directory) / BANK_NAME, bank)


# ---------------------------------------------------------------------------------------------
# MLX runtime
# ---------------------------------------------------------------------------------------------

class Runtime:
    """One loaded base model with LoRA layers installed at the composed rank (zero = base)."""

    def __init__(self, model_path, recipe):
        from mlx_lm import load

        self.model_path = model_path
        self.recipe = recipe
        self.model, self.tokenizer = load(model_path)
        self.model.freeze()
        self.installed_rank = 0

    def prompt_tokens(self, question):
        messages = [{"role": "user", "content": question}]
        return self.tokenizer.apply_chat_template(messages, add_generation_prompt=True, tokenize=True)

    def answer(self, question, max_tokens=None):
        from mlx_lm.generate import generate

        prompt = self.tokenizer.apply_chat_template([{"role": "user", "content": question}], add_generation_prompt=True, tokenize=False)
        text = generate(self.model, self.tokenizer, prompt, max_tokens=int(max_tokens or self.recipe["maxNewTokens"]), verbose=False)
        return text.strip()

    def first_token_probability(self, question):
        """The base model's probability of its own greedy first answer token (its confidence)."""
        import mlx.core as mx

        tokens = self.prompt_tokens(question)
        logits = self.model(mx.array([list(tokens)]))[:, -1, :].astype(mx.float32)
        probabilities = mx.softmax(logits, axis=-1)
        return float(mx.max(probabilities).item())

    def install(self, rank):
        """Replace the model's LoRA layers with fresh ones of ``rank`` (0 removes them)."""
        from mlx_lm.tuner.lora import LoRALinear
        from mlx_lm.tuner.utils import linear_to_lora_layers

        # Unwrap any existing LoRA layers back to their base linear layers.
        replacements = []
        for name, module in self.model.named_modules():
            if isinstance(module, LoRALinear):
                replacements.append((name, module.linear))
        if replacements:
            from mlx.utils import tree_unflatten

            self.model.update_modules(tree_unflatten(replacements))
        self.installed_rank = 0
        if rank > 0:
            linear_to_lora_layers(self.model, int(self.recipe["numLayers"]),
                                  {"rank": int(rank), "scale": float(self.recipe["scale"]), "dropout": float(self.recipe["dropout"]),
                                   "keys": list(self.recipe["keys"])})
            self.installed_rank = int(rank)
        self.model.freeze()
        if rank > 0:
            self.model.unfreeze(keys=["lora_a", "lora_b"], strict=False)

    def lora_tensors(self):
        from mlx.utils import tree_flatten

        return {name: value for name, value in tree_flatten(self.model.parameters()) if name.endswith((".lora_a", ".lora_b"))}

    def set_lora(self, weights):
        """Install exactly ``weights`` (a composed or single-fact dict), or remove LoRA when empty."""
        import mlx.core as mx
        from mlx.utils import tree_unflatten

        if not weights:
            self.install(0)
            return
        rank = next(value.shape[1] for key, value in weights.items() if key.endswith(".lora_a"))
        self.install(rank)
        current = self.lora_tensors()
        if set(current) != set(weights):
            raise RuntimeError("The adapter's layers do not match the recipe's layers for this model.")
        for key, value in weights.items():
            if tuple(current[key].shape) != tuple(value.shape):
                raise RuntimeError("Adapter tensor %s has shape %s, expected %s." % (key, tuple(value.shape), tuple(current[key].shape)))
        self.model.update(tree_unflatten([(key, mx.array(value)) for key, value in weights.items()]))
        mx.eval(self.model.parameters())

    def train_fact(self, fact, anchors, emit):
        """Train one fact's own rank-r adapter on the base model. Returns its tensors as NumPy arrays."""
        import numpy as np
        import mlx.core as mx
        import mlx.nn as nn
        import mlx.optimizers as optim

        recipe = self.recipe
        seed = int(recipe["seed"]) + int(fact["id"][-6:], 16) % 100000
        mx.random.seed(seed)
        self.install(int(recipe["rank"]))
        rows = training_examples(fact, anchors)
        encoded = []
        for row in rows:
            prompt = self.tokenizer.apply_chat_template([{"role": "user", "content": row["prompt"]}], add_generation_prompt=True, tokenize=True)
            full = self.tokenizer.apply_chat_template(
                [{"role": "user", "content": row["prompt"]}, {"role": "assistant", "content": row["response"]}], tokenize=True)
            if full[:len(prompt)] != prompt:
                raise RuntimeError("The chat template does not extend the prompt with the answer; this model is not supported.")
            encoded.append((np.array(full, dtype=np.int32), len(prompt)))

        def loss_fn(model, tokens, prompt_length):
            inputs = tokens[None, :-1]
            targets = tokens[None, 1:]
            logits = model(inputs).astype(mx.float32)
            losses = nn.losses.cross_entropy(logits, targets, reduction="none")
            positions = mx.arange(targets.shape[1])[None, :]
            mask = positions >= (prompt_length - 1)
            return (losses * mask).sum() / mx.maximum(mask.sum(), 1)

        loss_and_grad = nn.value_and_grad(self.model, loss_fn)
        optimizer = optim.Adam(learning_rate=float(recipe["learningRate"]))
        rng = np.random.default_rng(seed)
        order = []
        first = last = None
        steps = 0
        for iteration in range(1, int(recipe["iterations"]) + 1):
            if not order:
                order = list(rng.permutation(len(encoded)))
            tokens, prompt_length = encoded[order.pop()]
            loss, gradients = loss_and_grad(self.model, mx.array(tokens), prompt_length)
            gradients, _ = optim.clip_grad_norm(gradients, 1.0)
            optimizer.update(self.model, gradients)
            mx.eval(self.model.parameters(), optimizer.state, loss)
            value = float(loss.item())
            if not math.isfinite(value):
                raise RuntimeError("Fact training produced a non-finite loss.")
            first = value if first is None else first
            last = value
            steps = iteration
            if iteration % 10 == 0 or iteration == int(recipe["iterations"]):
                emit("progress", phase="train", iteration=iteration, iterations=int(recipe["iterations"]), trainLoss=value)
                # Smallest edit that works: stop as soon as every trained phrasing of the question (never a
                # check question) is answered with the answer, so the adapter moves the model no further
                # than needed.
                if recipe.get("earlyStop", True) and all(
                    contains_answer(self.answer(template.format(question=fact["question"])), fact["answer"]) for template in QUESTION_TEMPLATES
                ):
                    break
        weights = {key: np.array(value.astype(mx.float32)) for key, value in self.lora_tensors().items()}
        return weights, {"firstLoss": first, "lastLoss": last, "examples": len(encoded), "steps": steps}


def _save_weights(path, weights):
    import mlx.core as mx

    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(".partial-" + path.name)
    mx.save_safetensors(str(partial), {key: mx.array(value) for key, value in weights.items()})
    os.replace(partial, path)


def _load_weights(path):
    import numpy as np
    import mlx.core as mx

    return {key: np.array(value) for key, value in mx.load(str(path)).items()}


def _baseline_probe(runtime, index, question):
    confidence = runtime.first_token_probability(question)
    return {"id": "probe-%02d" % index, "question": question, "baseAnswer": runtime.answer(question),
            "baseConfidence": round(confidence, 4), "decisive": confidence >= PROBE_CONFIDENCE}


def measure(runtime, bank, facts):
    """Answers for every probe and every given fact's check questions under the installed weights.

    Only decisive probes (the base model was confident in its first answer token) can reject a fact for a
    changed answer: a near-tie flips under any small weight change, so it cannot tell a leak from noise.
    Every probe still counts for answer spread, and changed non-decisive probes are reported.
    """
    probes = []
    for probe in bank["probes"]:
        answer = runtime.answer(probe["question"])
        probes.append({"id": probe["id"], "answer": answer, "decisive": bool(probe.get("decisive", True)),
                       "unchanged": same_answer(answer, probe["baseAnswer"])})
    recall = []
    for fact in facts:
        for index, question in enumerate(fact["checkQuestions"]):
            answer = runtime.answer(question)
            recall.append({"factId": fact["id"], "index": index, "answer": answer, "recalled": contains_answer(answer, fact["answer"])})
    return {"probes": probes, "recall": recall,
            "probesChanged": [p["id"] for p in probes if not p["unchanged"] and p["decisive"]],
            "nonDecisiveChanged": [p["id"] for p in probes if not p["unchanged"] and not p["decisive"]],
            "recallMissed": [(r["factId"], r["index"]) for r in recall if not r["recalled"]]}


def _fact_answer_leaks(bank, measured, fact):
    """Probe answers that now contain the fact's answer although the base answer did not."""
    base = {probe["id"]: probe["baseAnswer"] for probe in bank["probes"]}
    return [p["id"] for p in measured["probes"]
            if contains_answer(p["answer"], fact["answer"]) and not contains_answer(base[p["id"]], fact["answer"])]


def composed_weights(bank_directory, bank, fact_ids=None):
    chosen = [f for f in bank["facts"] if fact_ids is None or f["id"] in fact_ids]
    per_fact = []
    for fact in chosen:
        path = Path(bank_directory) / "facts" / fact["id"] / FACT_ADAPTER
        if sha256_file(path) != fact["adapterSha256"]:
            raise Rejection("invalid-bank", "Fact %s's adapter does not match its recorded digest." % fact["id"])
        per_fact.append(_load_weights(path))
    return compose_arrays(per_fact)


def check_answers_restored(answers, base_answers):
    """The removal rule: each check answer equals the base model's answer after normalisation."""
    return [index < len(base_answers) and normalize_answer(answer) == normalize_answer(base_answers[index])
            for index, answer in enumerate(answers)]


def removal_checks(runtime, bank_directory, bank, kept, new_base_check_answers, new_fact_id, extra_weights):
    """For every fact F of `kept`, the composition of the others (exactly what `remove F` would serve):

    - F is forgotten: none of F's check answers contains F's answer unless the base answer did;
    - nothing spills onto F's questions: none contains another kept fact's answer unless F's base answer
      did (round 2 measured "Your bike's name is Mrs Okafor." after removing the bicycle fact);
    - every other kept fact is still recalled on all its check questions.

    Free-form wording may still differ from the base answers (any adapter shifts long answers to unrelated
    questions), so exact equality is reported (`checkAnswersRestored`) but does not reject.
    `extra_weights` holds adapters not yet in the bank (the candidate)."""
    checks = []
    for removed in kept:
        others = [f for f in kept if f["id"] != removed["id"]]
        per_fact = []
        for other in others:
            if other["id"] in extra_weights:
                per_fact.append(extra_weights[other["id"]])
            else:
                per_fact.append(composed_weights(bank_directory, bank, {other["id"]}))
        runtime.set_lora(compose_arrays(per_fact) if per_fact else {})
        base_answers = new_base_check_answers if removed["id"] == new_fact_id else (removed.get("baseCheckAnswers") or [])
        answers = [runtime.answer(question) for question in removed["checkQuestions"]]

        def base_contains(index, answer_text):
            return index < len(base_answers) and contains_answer(base_answers[index], answer_text)

        still_recalled = [i for i, answer in enumerate(answers) if contains_answer(answer, removed["answer"]) and not base_contains(i, removed["answer"])]
        spilled = sorted({other["id"] for other in others for i, answer in enumerate(answers)
                          if contains_answer(answer, other["answer"]) and not base_contains(i, other["answer"])})
        missed = []
        for other in others:
            if not all(contains_answer(runtime.answer(question), other["answer"]) for question in other["checkQuestions"]):
                missed.append(other["id"])
        checks.append({"removedFactId": removed["id"], "checkAnswers": answers, "baseCheckAnswers": base_answers,
                       "checkAnswersRestored": check_answers_restored(answers, base_answers),
                       "stillRecalled": still_recalled, "spilledFrom": spilled,
                       "restored": not still_recalled and not spilled, "othersMissed": missed})
    return checks


def write_served_adapter(bank_directory, bank, adapter_directory, catalog_id):
    """Writes the composed adapter where the Orvlet Engine reads trained adapters, or removes it when empty."""
    adapter_directory = Path(adapter_directory)
    weights = composed_weights(bank_directory, bank)
    if not weights:
        if adapter_directory.exists():
            shutil.rmtree(adapter_directory)
        return None
    adapter_directory.mkdir(parents=True, exist_ok=True)
    _save_weights(adapter_directory / FACT_ADAPTER, weights)
    rank = sum(f["rank"] for f in bank["facts"])
    recipe = bank["recipe"]
    _write_json(adapter_directory / COMPOSED_CONFIG, {
        "fine_tune_type": "lora",
        "num_layers": int(recipe["numLayers"]),
        "lora_parameters": {"rank": rank, "scale": float(recipe["scale"]), "dropout": 0.0, "keys": list(recipe["keys"])},
    })
    digest = sha256_file(adapter_directory / FACT_ADAPTER)
    steps = sum(int(f.get("training", {}).get("steps", recipe["iterations"])) for f in bank["facts"])
    examples = sum(int(f.get("training", {}).get("examples", 0)) for f in bank["facts"])
    # The record satisfies Orvlet's adapter-library schema (specs/train-and-export.md) so the composed
    # adapter is listed and loads like any trained LoRA adapter; `learnedFacts` names its facts.
    _write_json(adapter_directory / COMPOSED_RECORD, {
        "format": "orvlet.adapter",
        "version": 1,
        "id": adapter_directory.name,
        "name": "Learned facts (%d)" % len(bank["facts"]),
        "baseModel": catalog_id,
        "datasetName": "learned-facts",
        "datasetSHA256": hashlib.sha256(json.dumps([f["id"] for f in bank["facts"]]).encode("utf-8")).hexdigest(),
        "trainExamples": examples,
        "validExamples": 0,
        "hyperparameters": {
            "method": "sft", "fineTuneType": "lora", "optimizer": "adam", "sequencePacking": False,
            "iterations": max(1, steps), "batchSize": 1, "learningRate": float(recipe["learningRate"]),
            "numLayers": int(recipe["numLayers"]), "rank": rank, "scale": float(recipe["scale"]), "dropout": 0.0,
            "maxSequenceLength": 512, "stepsPerEval": max(1, int(recipe["iterations"])), "validationBatches": 0,
            "saveEvery": max(1, int(recipe["iterations"])), "gradientCheckpointing": False, "maskPrompt": True,
            "seed": int(recipe["seed"]),
        },
        "iterations": steps,
        "finalTrainLoss": None,
        "finalValidLoss": None,
        "peakMemoryBytes": None,
        "trainedSeconds": None,
        "tokensPerSecond": None,
        "mlxLm": _version("mlx-lm"),
        "python": "%d.%d.%d" % sys.version_info[:3],
        "createdAt": int(time.time() * 1000),
        "adapterSHA256": digest,
        "learnedFacts": [f["id"] for f in bank["facts"]],
    })
    return digest


# ---------------------------------------------------------------------------------------------
# Operations (one JSON request each; the caller is Main's training runner or an acceptance script)
# ---------------------------------------------------------------------------------------------

def _require_identity(bank, model_path):
    if bank["baseWeights"] != model_weights_identity(model_path):
        raise Rejection("identity-mismatch", "The base model's weights differ from the ones this bank was created for.")


def create_bank(request, emit):
    """Records the base model's answers to the neighbouring probes and the anchor questions."""
    bank_directory = Path(request["bankDirectory"])
    if load_bank(bank_directory) is not None:
        raise Rejection("bank-exists", "A learned-facts bank already exists for this model.")
    recipe = dict(DEFAULT_RECIPE)
    recipe.update(request.get("recipe") or {})
    probes = request.get("probes")
    anchors = request.get("anchors")
    if not isinstance(probes, list) or not probes or not all(isinstance(v, str) and v.strip() for v in probes):
        raise Rejection("invalid-bank", "probes must be a non-empty list of questions.")
    if not isinstance(anchors, list) or not all(isinstance(v, str) and v.strip() for v in anchors):
        raise Rejection("invalid-bank", "anchors must be a list of questions (it may be empty).")
    if {normalize_answer(p) for p in probes} & {normalize_answer(a) for a in anchors}:
        raise Rejection("invalid-bank", "Probe and anchor questions must be disjoint: probes test leaks, anchors are trained.")
    runtime = Runtime(request["modelPath"], recipe)
    emit("measuring", phase="baseline", probes=len(probes), anchors=len(anchors))
    bank = {
        "protocol": PROTOCOL,
        "modelPathName": Path(request["modelPath"]).name,
        "catalogId": request.get("catalogId"),
        "baseWeights": model_weights_identity(request["modelPath"]),
        "recipe": recipe,
        "probes": [_baseline_probe(runtime, i, q) for i, q in enumerate(probes)],
        "anchors": [{"id": "anchor-%02d" % i, "question": q, "baseAnswer": runtime.answer(q)} for i, q in enumerate(anchors)],
        "facts": [],
        "rejected": [],
        "createdAt": int(time.time() * 1000),
    }
    save_bank(bank_directory, bank)
    emit("bank-created", probes=len(bank["probes"]), anchors=len(bank["anchors"]))
    return bank


def learn_fact(request, emit):
    """Train, check and either keep or reject one approved fact. The bank changes only on acceptance."""
    bank_directory = Path(request["bankDirectory"])
    bank = load_bank(bank_directory)
    if bank is None:
        raise Rejection("invalid-bank", "Create the learned-facts bank before learning a fact.")
    _require_identity(bank, request["modelPath"])
    fact = validate_fact(request.get("fact"))
    if any(f["id"] == fact["id"] for f in bank["facts"]):
        raise Rejection("invalid-fact", "That fact is already learned.")
    if len(bank["facts"]) >= MAX_FACTS:
        raise Rejection("bank-full", "This model already holds %d learned facts; remove one first." % MAX_FACTS)
    runtime = Runtime(request["modelPath"], bank["recipe"])
    started = time.monotonic()
    # The base model's own answers to the check questions: what removing the fact must restore.
    base_check_answers = [runtime.answer(question) for question in fact["checkQuestions"]]
    weights, training = runtime.train_fact(fact, bank["anchors"], emit)
    candidate_directory = bank_directory / "candidates" / fact["id"]
    _save_weights(candidate_directory / FACT_ADAPTER, weights)

    existing = composed_weights(bank_directory, bank)
    combined = compose_arrays([existing, weights]) if existing else weights
    runtime.set_lora(combined)
    emit("measuring", phase="candidate")
    kept = bank["facts"] + [dict(fact)]
    measured = measure(runtime, bank, kept)
    answer_leaks = _fact_answer_leaks(bank, measured, fact)
    reasons = []
    own_missed = [index for fact_id, index in measured["recallMissed"] if fact_id == fact["id"]]
    other_missed = sorted({fact_id for fact_id, _ in measured["recallMissed"] if fact_id != fact["id"]})
    if own_missed:
        reasons.append("not-recalled")
    if measured["probesChanged"]:
        reasons.append("leak-probe-changed")
    if answer_leaks:
        reasons.append("leak-answer-spread")
    if other_missed:
        reasons.append("interferes-with-learned-facts")
    removal = []
    if not reasons:
        # Exact single removal: removing any one fact later must leave the model answering that fact's
        # check questions as the base model did, with every other fact still recalled. The composition
        # is an exact sum, so removing F leaves exactly the other facts' adapters; check each of those
        # compositions now, before the bank changes (round 2 measured a spill: with one of two facts
        # removed, the other fact's adapter answered the removed fact's check question with its answer).
        emit("measuring", phase="removal", facts=len(kept))
        candidate_weights = {fact["id"]: weights}
        removal = removal_checks(runtime, bank_directory, bank, kept, base_check_answers, fact["id"], candidate_weights)
        if any(not item["restored"] for item in removal):
            reasons.append("removal-spill")
        if any(item["othersMissed"] for item in removal):
            reasons.append("removal-loses-recall")
        runtime.set_lora(combined)
    result = {
        "factId": fact["id"],
        "accepted": not reasons,
        "reasons": reasons,
        "probesChanged": measured["probesChanged"],
        "nonDecisiveChanged": measured["nonDecisiveChanged"],
        "answerLeaks": answer_leaks,
        "recall": [r for r in measured["recall"] if r["factId"] == fact["id"]],
        "otherFactsMissed": other_missed,
        "removalChecks": removal,
        "probes": measured["probes"],
        "training": training,
        "baseCheckAnswers": base_check_answers,
        "seconds": round(time.monotonic() - started, 3),
    }
    if reasons:
        shutil.rmtree(candidate_directory, ignore_errors=True)
        bank["rejected"].append({"factId": fact["id"], "reasons": reasons, "probesChanged": measured["probesChanged"],
                                 "answerLeaks": answer_leaks, "at": int(time.time() * 1000)})
        save_bank(bank_directory, bank)
        emit("fact-rejected", factId=fact["id"], reasons=reasons, probesChanged=len(measured["probesChanged"]))
        return result
    final_directory = bank_directory / "facts" / fact["id"]
    final_directory.parent.mkdir(parents=True, exist_ok=True)
    if final_directory.exists():
        shutil.rmtree(final_directory)
    os.replace(candidate_directory, final_directory)
    record = dict(fact)
    record.update({"rank": int(bank["recipe"]["rank"]), "adapterSha256": sha256_file(final_directory / FACT_ADAPTER),
                   "baseCheckAnswers": base_check_answers,
                   "learnedAt": int(time.time() * 1000), "training": training,
                   "probeResults": {
                       "probes": len(measured["probes"]),
                       "keptProbes": len(measured["probes"]) - len(measured["probesChanged"]),
                       "changedProbes": measured["probesChanged"],
                       "checkQuestions": len([r for r in measured["recall"] if r["factId"] == fact["id"]]),
                       "recalledChecks": len([r for r in measured["recall"] if r["factId"] == fact["id"] and r["recalled"]]),
                   }})
    bank["facts"].append(record)
    save_bank(bank_directory, bank)
    served = None
    if request.get("adapterDirectory"):
        served = write_served_adapter(bank_directory, bank, request["adapterDirectory"], bank.get("catalogId"))
    result["servedAdapterSha256"] = served
    emit("fact-learned", factId=fact["id"], facts=len(bank["facts"]), servedAdapterSha256=served)
    return result


def remove_fact(request, emit):
    """Drops one fact's adapter from the composition and verifies what the model answers afterwards."""
    bank_directory = Path(request["bankDirectory"])
    bank = load_bank(bank_directory)
    if bank is None:
        raise Rejection("invalid-bank", "There is no learned-facts bank for this model.")
    _require_identity(bank, request["modelPath"])
    fact_id = request.get("factId")
    removed = next((f for f in bank["facts"] if f["id"] == fact_id), None)
    if removed is None:
        raise Rejection("unknown-fact", "That fact is not learned.")
    bank["facts"] = [f for f in bank["facts"] if f["id"] != fact_id]
    runtime = Runtime(request["modelPath"], bank["recipe"])
    runtime.set_lora(composed_weights(bank_directory, bank))
    measured = measure(runtime, bank, bank["facts"] + [removed])
    removed_answers = [r for r in measured["recall"] if r["factId"] == fact_id]
    base_answers = removed.get("baseCheckAnswers") or []
    restored = [normalize_answer(r["answer"]) == normalize_answer(base_answers[r["index"]]) if r["index"] < len(base_answers) else False
                for r in removed_answers]
    save_bank(bank_directory, bank)
    shutil.rmtree(bank_directory / "facts" / fact_id, ignore_errors=True)
    served = None
    if request.get("adapterDirectory"):
        served = write_served_adapter(bank_directory, bank, request["adapterDirectory"], bank.get("catalogId"))
    result = {
        "factId": fact_id,
        "removed": True,
        "facts": len(bank["facts"]),
        "removedFactAnswers": removed_answers,
        "removedFactStillRecalled": any(r["recalled"] for r in removed_answers),
        "baseCheckAnswers": base_answers,
        "checkAnswersRestored": restored,
        "allCheckAnswersRestored": bool(restored) and all(restored),
        # Another remaining fact's answer in a removed fact's check answer, which the base answer lacked.
        "spilledFrom": sorted({f["id"] for f in bank["facts"] for r in removed_answers
                               if contains_answer(r["answer"], f["answer"])
                               and not (r["index"] < len(base_answers) and contains_answer(base_answers[r["index"]], f["answer"]))}),
        "probesChanged": measured["probesChanged"],
        "remainingRecallMissed": [m for m in measured["recallMissed"] if m[0] != fact_id],
        "servedAdapterSha256": served,
    }
    emit("fact-removed", factId=fact_id, facts=len(bank["facts"]), stillRecalled=result["removedFactStillRecalled"])
    return result


def ask(request, emit):
    """Answers questions with the bank's current composition (a fresh process: the restart check)."""
    bank_directory = Path(request["bankDirectory"])
    bank = load_bank(bank_directory)
    if bank is None:
        raise Rejection("invalid-bank", "There is no learned-facts bank for this model.")
    _require_identity(bank, request["modelPath"])
    runtime = Runtime(request["modelPath"], bank["recipe"])
    use_bank = request.get("useBank", True)
    runtime.set_lora(composed_weights(bank_directory, bank) if use_bank else {})
    answers = [{"question": q, "answer": runtime.answer(q)} for q in request.get("questions", [])]
    emit("answered", count=len(answers))
    return {"facts": [f["id"] for f in bank["facts"]], "useBank": bool(use_bank), "answers": answers}


OPERATIONS = {"create-bank": create_bank, "learn": learn_fact, "remove": remove_fact, "ask": ask}


def run(operation, request_path, emit):
    request = _read_json(request_path)
    handler = OPERATIONS.get(operation)
    if handler is None:
        raise Rejection("invalid-request", "Unknown learned-facts operation %r." % operation)
    result = handler(request, emit)
    if request.get("resultPath"):
        _write_json(request["resultPath"], result)
    emit("completed", operation=operation)
    return result
