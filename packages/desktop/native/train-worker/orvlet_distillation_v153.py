# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Teacher-to-student distillation on the local MLX route (specs/teacher-distillation-v153.md).

Three objectives, each labelled exactly in the report:

- ``logit`` (row 1553): the frozen teacher's probabilities at every masked completion position are
  the target. ``full`` uses the complete vocabulary (``full-vocabulary-kl``); ``topk`` keeps the
  teacher's k most likely tokens and renormalises both distributions over them
  (``top-k-approximate-kl``). Loss: ``T^2 * KL(teacher_T || student_T)`` averaged over masked
  positions, optionally mixed with hard-label cross-entropy.
- ``sequence`` (row 1552): supervised fine-tuning on teacher-generated completions that the user
  reviewed. The training loss is cross-entropy on those tokens (``sequence-cross-entropy``); no
  probabilities are used and none are reported as KL.
- ``on-policy`` (row 1554): the student samples its own completions; the teacher scores the exact
  sampled token sequence (revision- and sequence-bound responses, bounded in-flight queue, deadline,
  token budget, cancellation) and the student minimises the same KL on those positions
  (``on-policy-full-vocabulary-kl`` / ``on-policy-top-k-approximate-kl``).

Tokenizer alignment is ``identical`` only: teacher and student must have the same tokenizer files
(SHA-256 fingerprint), the same vocabulary and the same logit width. Anything else is refused before
a model is loaded. After training the worker saves the LoRA adapter, reloads it from disk into a
fresh student, fuses it into a standalone model folder, reloads that folder too, and measures every
artifact against the original student on held-out tasks. Main validates and re-hashes the report.

Subcommands (via ``orvlet_train.py``): ``distill <config.json>`` and ``distill-generate <config.json>``.
No network: models and data are local paths and Hugging Face offline mode is forced.
"""

import gc
import hashlib
import json
import math
import os
import random
import re
import shutil
import time

from orvlet_training_state import base_model_fingerprint, sha256_file, tokenizer_fingerprint

FORMAT_REPORT = "orvlet.distillation-report"
FORMAT_CURRICULUM = "orvlet.distillation-curriculum"
DEFAULT_TEACHER_CACHE_LIMIT_BYTES = 4 * 1024 * 1024 * 1024
DEFAULT_TEACHER_WIRED_LIMIT_BYTES = 64 * 1024 * 1024 * 1024
DEFAULT_TEACHER_CLEAR_EVERY = 32
LABELS = {
    ("logit", "full"): "full-vocabulary-kl",
    ("logit", "topk"): "top-k-approximate-kl",
    ("on-policy", "full"): "on-policy-full-vocabulary-kl",
    ("on-policy", "topk"): "on-policy-top-k-approximate-kl",
    ("sequence", None): "sequence-cross-entropy",
}
# Licenses whose model outputs may be used to train another model without extra terms.
REUSE_ADMITTED_LICENSES = ("apache-2.0", "mit", "bsd-3-clause", "bsd-2-clause", "cc0-1.0", "cc-by-4.0")
MAX_EXAMPLES = 20000


class Rejection(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


# ── Pure helpers (no MLX) ──


def normalise_prompt(text):
    return re.sub(r"\s+", " ", str(text)).strip().lower()


def read_completions(path, limit=MAX_EXAMPLES):
    rows = []
    with open(path, "r", encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            if not line.strip():
                continue
            try:
                value = json.loads(line)
            except ValueError:
                raise Rejection("invalid_data", "%s line %d is not JSON." % (os.path.basename(path), number))
            prompt, completion = value.get("prompt"), value.get("completion")
            if not isinstance(prompt, str) or not prompt.strip() or not isinstance(completion, str) or not completion.strip():
                raise Rejection("invalid_data", "%s line %d needs non-empty prompt and completion strings." % (os.path.basename(path), number))
            rows.append({"prompt": prompt, "completion": completion})
            if len(rows) > limit:
                raise Rejection("invalid_data", "%s has more than %d examples." % (os.path.basename(path), limit))
    return rows


def leakage(train_rows, held_rows):
    seen = {normalise_prompt(row["prompt"]) for row in train_rows}
    return [row["prompt"] for row in held_rows if normalise_prompt(row["prompt"]) in seen]


def readme_license(model_path):
    """The ``license:`` value of a Hugging Face model card's front matter, lower-cased, or None."""
    path = os.path.join(model_path, "README.md")
    if not os.path.isfile(path):
        return None
    with open(path, "r", encoding="utf-8", errors="replace") as handle:
        text = handle.read(65536)
    if not text.startswith("---"):
        return None
    front = text.split("---", 2)[1] if text.count("---") >= 2 else ""
    match = re.search(r"^license:\s*['\"]?([A-Za-z0-9.+-]+)", front, re.MULTILINE)
    return match.group(1).lower() if match else None


def config_vocab_size(model_path):
    with open(os.path.join(model_path, "config.json"), "r", encoding="utf-8") as handle:
        config = json.load(handle)
    text = config.get("text_config") if isinstance(config.get("text_config"), dict) else {}
    value = config.get("vocab_size", text.get("vocab_size"))
    return int(value) if value is not None else None


def model_identity(model_path):
    return {
        "revisionSHA256": base_model_fingerprint(model_path),
        "tokenizerSHA256": tokenizer_fingerprint(model_path),
        "vocabSize": config_vocab_size(model_path),
        "license": readme_license(model_path),
    }


def check_alignment(teacher, student, alignment="identical"):
    """Returns None when the pair is aligned, else (code, message)."""
    if alignment != "identical":
        return ("alignment_unsupported", "Only identical tokenizer alignment is implemented in the local worker; %s was requested." % alignment)
    if teacher["tokenizerSHA256"] == "none" or student["tokenizerSHA256"] == "none":
        return ("tokenizer_missing", "The teacher or student folder has no tokenizer files.")
    if teacher["tokenizerSHA256"] != student["tokenizerSHA256"]:
        return ("tokenizer_mismatch", "The teacher and student tokenizers differ (%s… vs %s…); identical alignment needs the same tokenizer files." % (teacher["tokenizerSHA256"][:12], student["tokenizerSHA256"][:12]))
    if teacher["vocabSize"] != student["vocabSize"]:
        return ("vocabulary_mismatch", "The teacher has %s vocabulary entries and the student %s." % (teacher["vocabSize"], student["vocabSize"]))
    return None


def check_reuse(teacher):
    license_id = teacher.get("license")
    if license_id not in REUSE_ADMITTED_LICENSES:
        return ("teacher_reuse_not_admitted", "The teacher's model card declares license %s; Orvlet only distills from teachers whose outputs may train other models (%s)." % (license_id or "none", ", ".join(REUSE_ADMITTED_LICENSES)))
    return None


def final_answer_matches(output, reference):
    """Strict: the trimmed output equals the reference (a trailing period is ignored)."""
    return output.strip().rstrip(".").strip() == reference.strip().rstrip(".").strip()


def lenient_answer_matches(output, reference):
    """Lenient: the reference appears as the last number or the last word-like token of the output."""
    numbers = re.findall(r"-?\d+(?:\.\d+)?", output.replace(",", ""))
    if numbers and re.fullmatch(r"-?\d+(?:\.\d+)?", reference.strip()):
        return numbers[-1] == reference.strip()
    words = re.findall(r"[\w'-]+", output)
    return bool(words) and words[-1].lower() == reference.strip().lower()


class TeacherScoreQueue:
    """Bounded, revision-bound teacher scoring with deadlines, budget and cancellation (row 1554).

    ``submit`` refuses work beyond ``max_in_flight`` outstanding requests. A response is admitted
    only when it names the expected teacher revision, the exact sequence digest that was submitted,
    arrives before its deadline, carries one score per scored position, and the queue was not
    cancelled. Rejected responses are counted by reason and never reach the optimizer; a request is
    charged against the token budget once, when it is submitted, so a retry is never billed twice
    (this worker never retries).
    """

    def __init__(self, scorer, teacher_revision, max_in_flight, deadline_seconds, token_budget, clock=time.monotonic):
        self.scorer = scorer
        self.teacher_revision = teacher_revision
        self.max_in_flight = int(max_in_flight)
        self.deadline_seconds = float(deadline_seconds)
        self.token_budget = int(token_budget)
        self.clock = clock
        self.charged_tokens = 0
        self.cancelled = False
        self.in_flight = {}
        self.peak_in_flight = 0
        self.counts = {"submitted": 0, "admitted": 0, "stale": 0, "mismatched": 0, "timedOut": 0, "incomplete": 0, "cancelled": 0, "failed": 0, "budgetRefused": 0, "queueFull": 0}

    @staticmethod
    def sequence_digest(tokens):
        return hashlib.sha256((",".join(str(int(t)) for t in tokens)).encode("ascii")).hexdigest()

    def submit(self, request_id, tokens, scored_positions, head=None):
        if self.cancelled:
            self.counts["cancelled"] += 1
            return False
        if len(self.in_flight) >= self.max_in_flight:
            self.counts["queueFull"] += 1
            return False
        cost = len(tokens)
        if self.charged_tokens + cost > self.token_budget:
            self.counts["budgetRefused"] += 1
            return False
        self.charged_tokens += cost
        self.counts["submitted"] += 1
        self.in_flight[request_id] = {"digest": self.sequence_digest(tokens), "positions": int(scored_positions), "sentAt": self.clock(), "tokens": tokens, "head": head}
        self.peak_in_flight = max(self.peak_in_flight, len(self.in_flight))
        return True

    def cancel(self):
        self.cancelled = True
        self.counts["cancelled"] += len(self.in_flight)
        self.in_flight.clear()

    def drain(self, concurrent=False):
        """Asks the scorer for every outstanding request and returns the admitted responses by id.

        ``concurrent`` scores the outstanding requests in parallel (at most ``max_in_flight``, an
        endpoint teacher); the local teacher scores them one at a time on its single GPU stream.
        """
        admitted = {}
        ids = list(self.in_flight)
        if concurrent and len(ids) > 1:
            from concurrent.futures import ThreadPoolExecutor

            with ThreadPoolExecutor(max_workers=self.max_in_flight) as pool:
                futures = {request_id: pool.submit(self.scorer, request_id, self.in_flight[request_id]["tokens"]) for request_id in ids}
                responses = {request_id: future.result() for request_id, future in futures.items()}
        else:
            responses = None
        for request_id in ids:
            if self.cancelled:
                break
            pending = self.in_flight.get(request_id)
            if pending is None:
                continue
            response = responses[request_id] if responses is not None else self.scorer(request_id, pending["tokens"])
            admitted_response = self.admit(request_id, response)
            if admitted_response is not None:
                admitted[request_id] = admitted_response
        return admitted

    def admit(self, request_id, response):
        pending = self.in_flight.pop(request_id, None)
        if pending is None or self.cancelled:
            self.counts["cancelled" if self.cancelled else "stale"] += 1
            return None
        if response is None:
            # The scorer got no answer (a transport or HTTP error); nothing was admitted.
            self.counts["failed"] += 1
            return None
        if response.get("revisionSHA256") != self.teacher_revision:
            self.counts["stale"] += 1
            return None
        if response.get("sequenceSHA256") != pending["digest"]:
            self.counts["mismatched"] += 1
            return None
        if self.clock() - pending["sentAt"] > self.deadline_seconds:
            self.counts["timedOut"] += 1
            return None
        if int(response.get("positions", -1)) != pending["positions"]:
            self.counts["incomplete"] += 1
            return None
        self.counts["admitted"] += 1
        return response


# ── MLX & NumPy exact tail-bucket sparse FKL pieces ──

_LN2 = 0.6931471805599453


def _is_numpy_array(value):
    return type(value).__module__.startswith("numpy")


def log1mexp(log_prob_sum, eps=None):
    """Stable ``log(max(eps, 1 - exp(log_prob_sum)))`` for ``log_prob_sum <= 0`` (MLX or NumPy).

    Uses Mächler's split at ``ln(2)`` so neither ``log_prob_sum -> 0`` (``sum(q_topK) -> 1``) nor
    ``log_prob_sum << -1`` (``sum(q_topK) -> 0``) underflows or emits ``NaN``/``Inf`` in values or gradients.
    """
    if _is_numpy_array(log_prob_sum):
        import numpy as np

        arr = np.asarray(log_prob_sum)
        default_eps = 1e-15 if arr.dtype == np.float64 else 1e-7
        floor = float(default_eps if eps is None else eps)
        x = np.maximum(-arr, floor)
        small = np.log(np.maximum(-np.expm1(-np.minimum(x, _LN2)), floor))
        large = np.log1p(-np.exp(-np.maximum(x, _LN2)))
        return np.where(x <= _LN2, small, large)

    import mlx.core as mx

    default_eps = 1e-15 if getattr(log_prob_sum, "dtype", None) == mx.float64 else 1e-7
    floor = float(default_eps if eps is None else eps)
    x = mx.maximum(-log_prob_sum, floor)
    small = mx.log(mx.maximum(-mx.expm1(-mx.minimum(x, _LN2)), floor))
    large = mx.log1p(-mx.exp(-mx.maximum(x, _LN2)))
    return mx.where(x <= _LN2, small, large)


def extract_teacher_topk_cache(teacher_logits, top_k, temperature=1.0):
    """Pre-computes ``(topk_ids, topk_probs, tail_mass)`` at ``temperature`` without cancellation.

    ``tail_mass`` ``r = sum_{j not in topK} p_j`` is evaluated directly from the partitioned complement
    ``logsumexp(t_tail) - logsumexp(t_all)`` rather than ``1 - sum(topk_probs)``, preserving full FP32/FP64
    significand precision even when ``r ~ 1e-12``.
    """
    k_req = int(top_k)
    if k_req < 1:
        raise ValueError("top_k must be at least 1; got %r." % (top_k,))
    temp = float(temperature)
    if temp <= 0.0 or not math.isfinite(temp):
        raise ValueError("temperature must be a positive finite float; got %r." % (temperature,))

    if _is_numpy_array(teacher_logits):
        import numpy as np

        raw = np.asarray(teacher_logits)
        work_dtype = np.float64 if raw.dtype == np.float64 else np.float32
        t = raw.astype(work_dtype) / work_dtype(temp)
        vocab = t.shape[-1]
        k = min(k_req, vocab)
        t_max = np.max(t, axis=-1, keepdims=True)
        shifted = t - t_max
        lse_all = t_max + np.log(np.sum(np.exp(shifted), axis=-1, keepdims=True))
        if k >= vocab:
            topk_ids = np.broadcast_to(np.arange(vocab, dtype=np.int32), t.shape).copy()
            topk_probs = np.exp(t - lse_all).astype(work_dtype)
            tail_mass = np.zeros(t.shape[:-1], dtype=work_dtype)
        else:
            partition = np.argpartition(-t, kth=k - 1, axis=-1)
            topk_ids = partition[..., :k].astype(np.int32)
            tail_ids = partition[..., k:]
            t_top = np.take_along_axis(t, topk_ids, axis=-1)
            t_tail = np.take_along_axis(t, tail_ids, axis=-1)
            tail_max = np.max(t_tail, axis=-1, keepdims=True)
            lse_tail = np.squeeze(tail_max + np.log(np.sum(np.exp(t_tail - tail_max), axis=-1, keepdims=True)), axis=-1)
            topk_probs = np.exp(t_top - lse_all).astype(work_dtype)
            tail_mass = np.maximum(work_dtype(0.0), np.exp(lse_tail - np.squeeze(lse_all, axis=-1))).astype(work_dtype)
        return {"topk_ids": topk_ids, "topk_probs": topk_probs, "tail_mass": tail_mass, "temperature": temp}

    import mlx.core as mx

    t = teacher_logits.astype(mx.float32) / temp
    vocab = int(t.shape[-1])
    k = min(k_req, vocab)
    lse_all = mx.logsumexp(t, axis=-1, keepdims=True)
    if k >= vocab:
        topk_ids = mx.broadcast_to(mx.arange(vocab, dtype=mx.int32), t.shape)
        topk_probs = mx.exp(t - lse_all)
        tail_mass = mx.zeros(t.shape[:-1], dtype=mx.float32)
    else:
        partition = mx.argpartition(-t, kth=k - 1, axis=-1)
        topk_ids = partition[..., :k].astype(mx.int32)
        tail_ids = partition[..., k:]
        t_top = mx.take_along_axis(t, topk_ids, axis=-1)
        t_tail = mx.take_along_axis(t, tail_ids, axis=-1)
        lse_tail = mx.logsumexp(t_tail, axis=-1)
        topk_probs = mx.exp(t_top - lse_all)
        tail_mass = mx.maximum(0.0, mx.exp(lse_tail - mx.squeeze(lse_all, axis=-1)))
    return {"topk_ids": topk_ids, "topk_probs": topk_probs, "tail_mass": tail_mass, "temperature": temp}


def build_topk_cache_from_probs(topk_ids, topk_probs, include_tail_mass=True, temperature=1.0):
    """Builds a sparse teacher cache from pre-extracted ``(topk_ids, topk_probs)``."""
    cache = {"topk_ids": topk_ids, "topk_probs": topk_probs, "temperature": float(temperature)}
    if include_tail_mass:
        if _is_numpy_array(topk_probs):
            import numpy as np

            probs = np.asarray(topk_probs)
            work_dtype = np.float64 if probs.dtype == np.float64 else np.float32
            cache["tail_mass"] = np.maximum(work_dtype(0.0), work_dtype(1.0) - np.sum(probs.astype(work_dtype), axis=-1))
        else:
            import mlx.core as mx

            probs = topk_probs.astype(mx.float32)
            cache["tail_mass"] = mx.maximum(0.0, 1.0 - mx.sum(probs, axis=-1))
    return cache


def _tail_mass_summary(values):
    import numpy as np

    flat = np.asarray(values, dtype=np.float64).reshape(-1)
    if flat.size == 0:
        return {"count": 0, "mean": None, "p50": None, "p95": None, "max": None}
    return {
        "count": int(flat.size),
        "mean": float(np.mean(flat)),
        "p50": float(np.percentile(flat, 50)),
        "p95": float(np.percentile(flat, 95)),
        "max": float(np.max(flat)),
    }


def validate_sparse_teacher_cache(
    cache,
    *,
    expected_temperature=None,
    vocab_size=None,
    mask=None,
    eos_positions=None,
    targets=None,
    eos_token_id=None,
    prob_sum_tol=1e-4,
    allow_legacy_without_tail=True,
    max_code_p95_tail_mass=None,
    max_eos_p95_tail_mass=None,
):
    """Preflight validation for sparse teacher caches (temperature, support shape, prob sums, code/EOS tail-mass stats)."""
    import numpy as np

    if not isinstance(cache, dict) or "topk_ids" not in cache or "topk_probs" not in cache:
        raise Rejection("sparse_cache_invalid", "Sparse teacher cache must be a dict containing topk_ids and topk_probs.")

    cache_temp = cache.get("temperature")
    if cache_temp is not None:
        try:
            cache_temp = float(cache_temp)
        except (TypeError, ValueError):
            raise Rejection("sparse_cache_invalid_temperature", "Sparse teacher cache temperature must be a finite positive float.")
        if cache_temp <= 0.0 or not math.isfinite(cache_temp):
            raise Rejection("sparse_cache_invalid_temperature", "Sparse teacher cache temperature must be a finite positive float.")
    if expected_temperature is not None:
        exp_temp = float(expected_temperature)
        if exp_temp <= 0.0 or not math.isfinite(exp_temp):
            raise Rejection("sparse_cache_invalid_temperature", "Expected distillation temperature must be a finite positive float.")
        if cache_temp is not None and abs(cache_temp - exp_temp) > 1e-6:
            raise Rejection(
                "sparse_cache_temperature_mismatch",
                "Sparse teacher cache temperature %.6g does not match expected objective temperature %.6g." % (cache_temp, exp_temp),
            )

    ids = np.asarray(cache["topk_ids"])
    probs = np.asarray(cache["topk_probs"], dtype=np.float64)
    if ids.ndim < 2 or probs.ndim != ids.ndim or ids.shape != probs.shape or ids.shape[-1] < 1:
        raise Rejection(
            "sparse_cache_shape_mismatch",
            "Sparse teacher cache topk_ids shape %r does not match topk_probs shape %r (ndim>=2, K>=1 required)." % (ids.shape, probs.shape),
        )
    if not np.issubdtype(ids.dtype, np.integer):
        raise Rejection("sparse_cache_invalid_ids", "Sparse teacher cache topk_ids must have an integer dtype; got %r." % (ids.dtype,))

    pos_shape = ids.shape[:-1]
    k_width = int(ids.shape[-1])
    if mask is None:
        active = np.ones(pos_shape, dtype=np.bool_)
    else:
        mask_arr = np.asarray(mask)
        if mask_arr.shape != pos_shape:
            raise Rejection("sparse_cache_shape_mismatch", "Mask shape %r does not match sparse cache positions %r." % (mask_arr.shape, pos_shape))
        active = mask_arr > 0

    active_ids = ids[active]
    active_probs = probs[active]
    if active_ids.size > 0:
        if int(np.min(active_ids)) < 0:
            raise Rejection("sparse_cache_invalid_ids", "Sparse teacher cache contains negative token id %d." % int(np.min(active_ids)))
        if vocab_size is not None and int(np.max(active_ids)) >= int(vocab_size):
            raise Rejection(
                "sparse_cache_invalid_ids",
                "Sparse teacher cache token id %d exceeds vocab_size %d." % (int(np.max(active_ids)), int(vocab_size)),
            )
        sorted_ids = np.sort(active_ids, axis=-1)
        if k_width > 1 and bool(np.any(sorted_ids[:, 1:] == sorted_ids[:, :-1])):
            raise Rejection("sparse_cache_duplicate_support", "Sparse teacher cache contains duplicate token ids within a top-K position.")
        if not bool(np.all(np.isfinite(active_probs))):
            raise Rejection("sparse_cache_invalid_probs", "Sparse teacher cache contains non-finite topk_probs.")
        if float(np.min(active_probs)) < -float(prob_sum_tol):
            raise Rejection("sparse_cache_invalid_probs", "Sparse teacher cache contains negative topk_probs (min=%.6g)." % float(np.min(active_probs)))

    raw_tail = cache.get("tail_mass")
    legacy_mode = raw_tail is None
    if legacy_mode:
        if not allow_legacy_without_tail:
            raise Rejection("sparse_cache_missing_tail_mass", "Sparse teacher cache omits tail_mass and legacy mode is disabled.")
        top_sums = np.sum(active_probs, axis=-1) if active_probs.size > 0 else np.zeros((0,), dtype=np.float64)
        if top_sums.size > 0 and (float(np.min(top_sums)) <= 0.0 or float(np.max(top_sums)) > 1.0 + float(prob_sum_tol)):
            raise Rejection(
                "sparse_cache_prob_sum_error",
                "Legacy sparse cache topk_probs sum out of range (min=%.6g, max=%.6g)." % (float(np.min(top_sums)), float(np.max(top_sums))),
            )
        inferred_tail = np.maximum(0.0, 1.0 - np.sum(probs, axis=-1))
        max_prob_sum_error = 0.0
    else:
        tail = np.asarray(raw_tail, dtype=np.float64)
        if tail.shape != pos_shape:
            raise Rejection("sparse_cache_shape_mismatch", "Sparse teacher cache tail_mass shape %r does not match %r." % (tail.shape, pos_shape))
        active_tail = tail[active]
        if active_tail.size > 0:
            if not bool(np.all(np.isfinite(active_tail))):
                raise Rejection("sparse_cache_invalid_probs", "Sparse teacher cache contains non-finite tail_mass.")
            if float(np.min(active_tail)) < -float(prob_sum_tol) or float(np.max(active_tail)) > 1.0 + float(prob_sum_tol):
                raise Rejection(
                    "sparse_cache_invalid_probs",
                    "Sparse teacher cache tail_mass out of [0, 1] range (min=%.6g, max=%.6g)." % (float(np.min(active_tail)), float(np.max(active_tail))),
                )
            totals = np.sum(active_probs, axis=-1) + active_tail
            errors = np.abs(totals - 1.0)
            max_prob_sum_error = float(np.max(errors))
            if max_prob_sum_error > float(prob_sum_tol):
                raise Rejection(
                    "sparse_cache_prob_sum_error",
                    "Sparse teacher cache probability sum deviates from 1.0 by %.6g (tolerance %.6g)." % (max_prob_sum_error, float(prob_sum_tol)),
                )
        else:
            max_prob_sum_error = 0.0
        inferred_tail = np.maximum(0.0, tail)

    if eos_positions is not None:
        eos_mask = np.asarray(eos_positions, dtype=np.bool_)
        if eos_mask.shape != pos_shape:
            raise Rejection("sparse_cache_shape_mismatch", "eos_positions shape %r does not match %r." % (eos_mask.shape, pos_shape))
    elif targets is not None and eos_token_id is not None:
        target_arr = np.asarray(targets)
        if target_arr.shape != pos_shape:
            raise Rejection("sparse_cache_shape_mismatch", "targets shape %r does not match %r." % (target_arr.shape, pos_shape))
        eos_mask = target_arr == int(eos_token_id)
    else:
        eos_mask = np.zeros(pos_shape, dtype=np.bool_)

    code_mask = active & (~eos_mask)
    eos_active_mask = active & eos_mask
    code_stats = _tail_mass_summary(inferred_tail[code_mask])
    eos_stats = _tail_mass_summary(inferred_tail[eos_active_mask])

    if max_code_p95_tail_mass is not None and code_stats["p95"] is not None and code_stats["p95"] > float(max_code_p95_tail_mass):
        raise Rejection(
            "sparse_cache_code_tail_mass_exceeded",
            "Code token p95 tail mass %.4f exceeds configured limit %.4f (recalibrate tau/K)." % (code_stats["p95"], float(max_code_p95_tail_mass)),
        )
    if max_eos_p95_tail_mass is not None and eos_stats["p95"] is not None and eos_stats["p95"] > float(max_eos_p95_tail_mass):
        raise Rejection(
            "sparse_cache_eos_tail_mass_exceeded",
            "EOS token p95 tail mass %.4f exceeds configured limit %.4f (recalibrate tau/K)." % (eos_stats["p95"], float(max_eos_p95_tail_mass)),
        )

    return {
        "valid": True,
        "legacyMode": legacy_mode,
        "temperature": cache_temp if cache_temp is not None else (float(expected_temperature) if expected_temperature is not None else None),
        "topK": k_width,
        "positions": int(np.sum(active)),
        "maxProbSumError": max_prob_sum_error,
        "codeTailMass": code_stats,
        "eosTailMass": eos_stats,
    }


class TeacherMemoryPolicy:
    """Configurable bounded allocator cache & wired-memory policy for variable-length teacher scoring (K13/K73)."""

    def __init__(
        self,
        *,
        cache_limit_bytes=DEFAULT_TEACHER_CACHE_LIMIT_BYTES,
        wired_limit_bytes=DEFAULT_TEACHER_WIRED_LIMIT_BYTES,
        clear_every=DEFAULT_TEACHER_CLEAR_EVERY,
        run_gc=True,
    ):
        self.cache_limit_bytes = int(cache_limit_bytes) if cache_limit_bytes is not None else None
        self.wired_limit_bytes = int(wired_limit_bytes) if wired_limit_bytes is not None else None
        self.clear_every = int(clear_every)
        self.run_gc = bool(run_gc)
        if self.cache_limit_bytes is not None and self.cache_limit_bytes <= 0:
            raise ValueError("cache_limit_bytes must be positive; got %r." % (cache_limit_bytes,))
        if self.wired_limit_bytes is not None and self.wired_limit_bytes <= 0:
            raise ValueError("wired_limit_bytes must be positive; got %r." % (wired_limit_bytes,))
        if (
            self.cache_limit_bytes is not None
            and self.wired_limit_bytes is not None
            and self.cache_limit_bytes > self.wired_limit_bytes
        ):
            raise ValueError(
                "cache_limit_bytes (%d) must not exceed wired_limit_bytes (%d)."
                % (self.cache_limit_bytes, self.wired_limit_bytes)
            )
        if self.clear_every < 1:
            raise ValueError("clear_every must be at least 1; got %r." % (clear_every,))
        self._previous_cache_limit = None
        self._previous_wired_limit = None
        self._applied = False
        self._scored_views = 0
        self._cache_clears = 0
        self._gc_runs = 0
        self._active_backend = None

    @classmethod
    def from_config(cls, raw):
        if not raw:
            return cls()
        if not isinstance(raw, dict):
            raise ValueError("teacherMemoryPolicy config must be a dict.")
        return cls(
            cache_limit_bytes=raw.get("cacheLimitBytes", DEFAULT_TEACHER_CACHE_LIMIT_BYTES),
            wired_limit_bytes=raw.get("wiredLimitBytes", DEFAULT_TEACHER_WIRED_LIMIT_BYTES),
            clear_every=raw.get("clearEvery", DEFAULT_TEACHER_CLEAR_EVERY),
            run_gc=raw.get("runGc", True),
        )

    @staticmethod
    def _resolve_backend(backend):
        if backend is not None:
            return backend
        import mlx.core as mx

        return mx

    def apply(self, backend=None):
        api = self._resolve_backend(backend)
        self._active_backend = api
        set_cache = getattr(api, "set_cache_limit", None) or getattr(getattr(api, "metal", None), "set_cache_limit", None)
        set_wired = getattr(api, "set_wired_limit", None) or getattr(getattr(api, "metal", None), "set_wired_limit", None)
        if self.cache_limit_bytes is not None and callable(set_cache):
            self._previous_cache_limit = set_cache(self.cache_limit_bytes)
        if self.wired_limit_bytes is not None and callable(set_wired):
            self._previous_wired_limit = set_wired(self.wired_limit_bytes)
        self._applied = True
        return self.stats()

    def on_step(self, backend=None, *, force=False):
        self._scored_views += 1
        if not force and (self._scored_views % self.clear_every) != 0:
            return False
        api = self._resolve_backend(backend if backend is not None else self._active_backend)
        clear_fn = getattr(api, "clear_cache", None) or getattr(getattr(api, "metal", None), "clear_cache", None)
        if callable(clear_fn):
            clear_fn()
            self._cache_clears += 1
        if self.run_gc:
            gc.collect()
            self._gc_runs += 1
        return True

    def restore(self, backend=None):
        if not self._applied:
            return
        api = self._resolve_backend(backend if backend is not None else self._active_backend)
        set_cache = getattr(api, "set_cache_limit", None) or getattr(getattr(api, "metal", None), "set_cache_limit", None)
        set_wired = getattr(api, "set_wired_limit", None) or getattr(getattr(api, "metal", None), "set_wired_limit", None)
        clear_fn = getattr(api, "clear_cache", None) or getattr(getattr(api, "metal", None), "clear_cache", None)
        if callable(clear_fn):
            clear_fn()
            self._cache_clears += 1
        if self._previous_cache_limit is not None and callable(set_cache):
            set_cache(self._previous_cache_limit)
        if self._previous_wired_limit is not None and callable(set_wired):
            set_wired(self._previous_wired_limit)
        self._applied = False

    def __enter__(self):
        self.apply(self._active_backend)
        return self

    def __exit__(self, exc_type, exc, tb):
        self.restore(self._active_backend)
        return False

    def stats(self):
        return {
            "cacheLimitBytes": self.cache_limit_bytes,
            "wiredLimitBytes": self.wired_limit_bytes,
            "clearEvery": self.clear_every,
            "runGc": self.run_gc,
            "applied": self._applied,
            "scoredViews": self._scored_views,
            "cacheClears": self._cache_clears,
            "gcRuns": self._gc_runs,
        }


def build_collated_token_weights(
    targets,
    mask,
    *,
    eos_token_id=None,
    eos_weight=1.0,
    ignore_index=-100,
    negative_echo_mask=None,
):
    """Builds per-token post-collation objective weights guarding against label-mask polarity inversion (#46).

    - Ignored positions (``mask <= 0`` or ``targets == ignore_index``) always receive weight ``0.0``.
    - Negative suffix-echo positions (especially the first token of a negative suffix-echo continuation)
      never receive a positive EOS role weight (``eos_role_mask`` explicitly excludes ``negative_echo_mask``).
    """
    import numpy as np

    tgt = np.asarray(targets, dtype=np.int64)
    m = np.asarray(mask, dtype=np.float64)
    if tgt.shape != m.shape:
        raise ValueError("targets shape %r must match mask shape %r." % (tgt.shape, m.shape))
    if not math.isfinite(float(eos_weight)) or float(eos_weight) < 0.0:
        raise ValueError("eos_weight must be a finite non-negative float; got %r." % (eos_weight,))

    active = (m > 0.0) & (tgt != int(ignore_index))
    if negative_echo_mask is None:
        neg_echo = np.zeros(tgt.shape, dtype=np.bool_)
    else:
        neg_echo = np.asarray(negative_echo_mask, dtype=np.bool_)
        if neg_echo.shape != tgt.shape:
            raise ValueError("negative_echo_mask shape %r must match targets shape %r." % (neg_echo.shape, tgt.shape))

    weights = np.where(active, m, 0.0)
    eos_role_mask = np.zeros(tgt.shape, dtype=np.bool_)
    if eos_token_id is not None:
        # Never assign a positive EOS loss role to ignored or negative suffix-echo tokens.
        eos_role_mask = active & (~neg_echo) & (tgt == int(eos_token_id))
        weights = np.where(eos_role_mask, weights * float(eos_weight), weights)
    # Negative suffix-echo positions carry zero positive EOS role and zero positive target pull.
    weights = np.where(neg_echo, 0.0, weights)
    return weights, {"active": active, "eosRoleMask": eos_role_mask, "negativeEchoMask": neg_echo}


def collated_objective_value_and_logit_grad(
    student_logits,
    targets,
    mask,
    *,
    teacher_cache=None,
    temperature=1.0,
    hard_label_weight=1.0,
    eos_token_id=None,
    eos_weight=1.0,
    ignore_index=-100,
    negative_echo_mask=None,
    tail_bucket=True,
    eps=None,
):
    """Pure-CPU FP64 post-collation loss and exact analytical ``dLoss / d(student_logits)``."""
    import numpy as np

    logits = np.asarray(student_logits, dtype=np.float64)
    tgt = np.asarray(targets, dtype=np.int64)
    if logits.ndim < 2 or logits.shape[:-1] != tgt.shape:
        raise ValueError("student_logits shape %r must match targets shape %r plus vocab axis." % (logits.shape, tgt.shape))
    vocab = logits.shape[-1]
    weights, roles = build_collated_token_weights(
        tgt,
        mask,
        eos_token_id=eos_token_id,
        eos_weight=eos_weight,
        ignore_index=ignore_index,
        negative_echo_mask=negative_echo_mask,
    )
    total_weight = float(np.sum(weights))
    denom = max(total_weight, 1.0)
    grad = np.zeros_like(logits, dtype=np.float64)
    loss = 0.0

    hw = float(hard_label_weight)
    kd_w = 1.0 - hw if teacher_cache is not None else 0.0
    if teacher_cache is None:
        hw = 1.0

    # Hard-label cross-entropy term
    if hw > 0.0 and total_weight > 0.0:
        z_max = np.max(logits, axis=-1, keepdims=True)
        shifted = logits - z_max
        exp_z = np.exp(shifted)
        probs = exp_z / np.sum(exp_z, axis=-1, keepdims=True)
        safe_targets = np.where(weights > 0.0, tgt, 0)
        if np.any(safe_targets < 0) or np.any(safe_targets >= vocab):
            raise ValueError("Supervised target token id out of range [0, %d)." % vocab)
        target_log_probs = np.take_along_axis(shifted - np.log(np.sum(exp_z, axis=-1, keepdims=True)), safe_targets[..., None], axis=-1)[..., 0]
        ce_loss = float(np.sum((-target_log_probs) * weights) / denom)
        loss += hw * ce_loss

        ce_grad = probs.copy()
        it = np.nditer(weights, flags=["multi_index"])
        while not it.finished:
            idx = it.multi_index
            w_val = float(weights[idx])
            if w_val > 0.0:
                ce_grad[idx + (int(tgt[idx]),)] -= 1.0
                ce_grad[idx] *= (hw * w_val / denom)
            else:
                ce_grad[idx] = 0.0
            it.iternext()
        grad += ce_grad

    # Optional sparse tail-bucket FKL term
    if teacher_cache is not None and kd_w > 0.0 and total_weight > 0.0:
        temp = float(temperature)
        validate_sparse_teacher_cache(
            teacher_cache,
            expected_temperature=temp,
            vocab_size=vocab,
            mask=weights,
            allow_legacy_without_tail=True,
        )
        tail_arr = teacher_cache.get("tail_mass") if tail_bucket else None
        kd_val, _ = sparse_tail_bucket_fkl(
            logits,
            teacher_cache["topk_ids"],
            teacher_cache["topk_probs"],
            tail_mass=tail_arr,
            mask=weights,
            temperature=temp,
            eps=eps,
        )
        loss += kd_w * float(kd_val)

        s = logits / temp
        s_max = np.max(s, axis=-1, keepdims=True)
        exp_s = np.exp(s - s_max)
        q = exp_s / np.sum(exp_s, axis=-1, keepdims=True)
        ids = np.asarray(teacher_cache["topk_ids"], dtype=np.int64)
        p_top = np.asarray(teacher_cache["topk_probs"], dtype=np.float64)
        kd_grad = np.zeros_like(logits, dtype=np.float64)
        floor = 1e-15 if eps is None else float(eps)
        it = np.nditer(weights, flags=["multi_index"])
        while not it.finished:
            idx = it.multi_index
            w_val = float(weights[idx])
            if w_val > 0.0:
                row_ids = ids[idx]
                row_p = p_top[idx]
                row_q = q[idx]
                if tail_arr is None:
                    q_sub = row_q[row_ids]
                    q_sub = q_sub / max(float(np.sum(q_sub)), 1e-300)
                    p_sub = row_p / max(float(np.sum(row_p)), 1e-300)
                    kd_grad[idx][row_ids] = temp * (q_sub - p_sub) * (kd_w * w_val / denom)
                else:
                    r = max(0.0, float(np.asarray(tail_arr, dtype=np.float64)[idx]))
                    q_top_sum = float(np.sum(row_q[row_ids]))
                    q_tail = max(floor, 1.0 - q_top_sum)
                    g_s = row_q * (1.0 - (r / q_tail))
                    g_s[row_ids] = row_q[row_ids] - row_p
                    kd_grad[idx] = temp * g_s * (kd_w * w_val / denom)
            it.iternext()
        grad += kd_grad

    return float(loss), grad, weights, roles


def verify_collated_objective_polarity(
    student_logits,
    targets,
    mask,
    *,
    teacher_cache=None,
    temperature=1.0,
    hard_label_weight=1.0,
    eos_token_id=None,
    eos_weight=1.0,
    ignore_index=-100,
    negative_echo_mask=None,
    tail_bucket=True,
    delta=1e-3,
    grad_tol=1e-12,
    strict=True,
):
    """Mechanical failure-mode #46 verifier on a hand-labeled post-collation batch (pure CPU)."""
    import numpy as np

    logits = np.asarray(student_logits, dtype=np.float64)
    tgt = np.asarray(targets, dtype=np.int64)
    base_loss, grad, weights, roles = collated_objective_value_and_logit_grad(
        logits,
        tgt,
        mask,
        teacher_cache=teacher_cache,
        temperature=temperature,
        hard_label_weight=hard_label_weight,
        eos_token_id=eos_token_id,
        eos_weight=eos_weight,
        ignore_index=ignore_index,
        negative_echo_mask=negative_echo_mask,
        tail_bucket=tail_bucket,
    )
    ignored = weights <= 0.0
    ignored_max_abs_grad = float(np.max(np.abs(grad[ignored]))) if bool(np.any(ignored)) else 0.0
    ignored_ok = ignored_max_abs_grad <= float(grad_tol)

    # Check every supervised position: raising its target logit lowers loss and has negative logit gradient.
    supervised_indices = list(zip(*np.nonzero(weights > 0.0)))
    target_checks = []
    for idx in supervised_indices:
        tok = int(tgt[idx])
        perturbed = logits.copy()
        perturbed[idx + (tok,)] += float(delta)
        new_loss, _, _, _ = collated_objective_value_and_logit_grad(
            perturbed,
            tgt,
            mask,
            teacher_cache=teacher_cache,
            temperature=temperature,
            hard_label_weight=hard_label_weight,
            eos_token_id=eos_token_id,
            eos_weight=eos_weight,
            ignore_index=ignore_index,
            negative_echo_mask=negative_echo_mask,
            tail_bucket=tail_bucket,
        )
        target_grad = float(grad[idx + (tok,)])
        target_checks.append(
            {
                "position": tuple(int(i) for i in idx),
                "target": tok,
                "grad": target_grad,
                "lossDelta": float(new_loss - base_loss),
                "lowered": bool(new_loss < base_loss and target_grad < 0.0),
            }
        )
    target_ok = bool(target_checks) and all(item["lowered"] for item in target_checks)

    # Check negative suffix-echo first tokens receive zero positive EOS role weight.
    neg_echo = roles["negativeEchoMask"]
    eos_role = roles["eosRoleMask"]
    neg_echo_first_weights = []
    if bool(np.any(neg_echo)):
        for row in range(neg_echo.shape[0]):
            cols = np.flatnonzero(neg_echo[row])
            if cols.size > 0:
                first_col = int(cols[0])
                neg_echo_first_weights.append(
                    {
                        "position": (int(row), first_col),
                        "weight": float(weights[row, first_col]),
                        "hasPositiveEosRole": bool(eos_role[row, first_col]),
                    }
                )
    neg_echo_ok = all((not item["hasPositiveEosRole"]) and item["weight"] == 0.0 for item in neg_echo_first_weights)

    passed = ignored_ok and target_ok and neg_echo_ok
    report = {
        "passed": passed,
        "baseLoss": base_loss,
        "ignoredMaxAbsGrad": ignored_max_abs_grad,
        "ignoredPositionsZeroGrad": ignored_ok,
        "targetLogitIncreaseLowersLoss": target_ok,
        "negativeEchoFirstTokenZeroEosRole": neg_echo_ok,
        "supervisedChecks": target_checks,
        "negativeEchoFirstTokens": neg_echo_first_weights,
    }
    if strict and not passed:
        raise ValueError("Collated objective polarity verification failed: %r" % (report,))
    return report


def collate_sparse_teacher_caches(caches, width):
    """Pads per-example sparse teacher caches along axis 1 to ``width`` without materialising full-vocab logits."""
    if not caches:
        raise Rejection("sparse_cache_empty", "Cannot collate an empty list of sparse teacher caches.")

    temps = [float(cache["temperature"]) for cache in caches if cache.get("temperature") is not None]
    if temps and any(abs(t - temps[0]) > 1e-6 for t in temps[1:]):
        raise Rejection("sparse_cache_temperature_mismatch", "Sparse teacher caches in one batch have inconsistent temperatures.")
    k_widths = [int(cache["topk_ids"].shape[-1]) for cache in caches]
    if any(k != k_widths[0] for k in k_widths[1:]):
        raise Rejection("sparse_cache_shape_mismatch", "Sparse teacher caches in one batch have mismatched top-K widths: %r." % (k_widths,))
    has_tail_flags = [cache.get("tail_mass") is not None for cache in caches]
    if any(flag != has_tail_flags[0] for flag in has_tail_flags[1:]):
        raise Rejection("sparse_cache_mixed_tail_mode", "Sparse teacher caches in one batch mix exact tail_mass and legacy caches.")
    has_tail = has_tail_flags[0]

    if _is_numpy_array(caches[0]["topk_ids"]):
        import numpy as np

        padded_ids, padded_probs, padded_tails = [], [], []
        for cache in caches:
            ids = np.asarray(cache["topk_ids"])
            probs = np.asarray(cache["topk_probs"])
            seq_len = int(ids.shape[1])
            pad_len = int(width) - seq_len
            if pad_len < 0:
                raise Rejection("sparse_cache_shape_mismatch", "Sparse teacher cache length %d exceeds collate width %d." % (seq_len, int(width)))
            if pad_len > 0:
                ids = np.pad(ids, [(0, 0), (0, pad_len), (0, 0)])
                probs = np.pad(probs, [(0, 0), (0, pad_len), (0, 0)])
            padded_ids.append(ids)
            padded_probs.append(probs)
            if has_tail:
                tail = np.asarray(cache["tail_mass"])
                if pad_len > 0:
                    tail = np.pad(tail, [(0, 0), (0, pad_len)])
                padded_tails.append(tail)
        result = {
            "topk_ids": np.concatenate(padded_ids, axis=0),
            "topk_probs": np.concatenate(padded_probs, axis=0),
        }
        if has_tail:
            result["tail_mass"] = np.concatenate(padded_tails, axis=0)
        if temps:
            result["temperature"] = temps[0]
        return result

    import mlx.core as mx

    padded_ids, padded_probs, padded_tails = [], [], []
    for cache in caches:
        ids = cache["topk_ids"]
        probs = cache["topk_probs"]
        seq_len = int(ids.shape[1])
        pad_len = width - seq_len
        if pad_len < 0:
            raise Rejection("sparse_cache_shape_mismatch", "Sparse teacher cache length %d exceeds collate width %d." % (seq_len, int(width)))
        if pad_len > 0:
            ids = mx.pad(ids, [(0, 0), (0, pad_len), (0, 0)])
            probs = mx.pad(probs, [(0, 0), (0, pad_len), (0, 0)])
        padded_ids.append(ids)
        padded_probs.append(probs)
        if has_tail:
            tail = cache["tail_mass"]
            if pad_len > 0:
                tail = mx.pad(tail, [(0, 0), (0, pad_len)])
            padded_tails.append(tail)
    result = {
        "topk_ids": mx.concatenate(padded_ids, axis=0),
        "topk_probs": mx.concatenate(padded_probs, axis=0),
    }
    if has_tail:
        result["tail_mass"] = mx.concatenate(padded_tails, axis=0)
    if temps:
        result["temperature"] = temps[0]
    return result


def sparse_tail_bucket_fkl(student_logits, topk_ids, topk_probs, tail_mass=None, mask=None, temperature=1.0, eps=None):
    """Masked ``T^2 * FKL`` over ``(topk_ids, topk_probs, tail_mass)``; returns ``(mean_loss, count)``.

    When ``tail_mass`` is provided, computes the exact ``(K+1)``-bucket sparse forward KL:
        ``sum_{k in topK} p_k (log p_k - log q_k) + r * (log r - log1mexp(logsumexp(log_q_topK)))``
    When ``tail_mass`` is ``None`` (legacy sparse caches), falls back to renormalising both distributions
    over ``topk_ids``.
    """
    temp = float(temperature)
    if _is_numpy_array(student_logits):
        import numpy as np

        raw_s = np.asarray(student_logits)
        work_dtype = np.float64 if raw_s.dtype == np.float64 else np.float32
        tiny = 1e-300 if work_dtype == np.float64 else 1e-38
        s = raw_s.astype(work_dtype) / work_dtype(temp)
        ids = np.asarray(topk_ids, dtype=np.int32)
        probs = np.asarray(topk_probs, dtype=work_dtype)
        if tail_mass is None:
            s_top = np.take_along_axis(s, ids, axis=-1)
            s_max = np.max(s_top, axis=-1, keepdims=True)
            log_q_renorm = s_top - (s_max + np.log(np.sum(np.exp(s_top - s_max), axis=-1, keepdims=True)))
            p_renorm = probs / np.maximum(np.sum(probs, axis=-1, keepdims=True), tiny)
            safe_p = np.maximum(p_renorm, tiny)
            kl = np.sum(np.where(p_renorm > 0.0, p_renorm * (np.log(safe_p) - log_q_renorm), 0.0), axis=-1)
        else:
            s_max = np.max(s, axis=-1, keepdims=True)
            lse_s = s_max + np.log(np.sum(np.exp(s - s_max), axis=-1, keepdims=True))
            log_q_top = np.take_along_axis(s, ids, axis=-1) - lse_s
            q_top_max = np.max(log_q_top, axis=-1, keepdims=True)
            lse_q_top = np.squeeze(q_top_max + np.log(np.sum(np.exp(log_q_top - q_top_max), axis=-1, keepdims=True)), axis=-1)
            log_q_tail = log1mexp(lse_q_top, eps=eps)
            r = np.maximum(work_dtype(0.0), np.asarray(tail_mass, dtype=work_dtype))
            safe_p = np.maximum(probs, tiny)
            safe_r = np.maximum(r, tiny)
            top_term = np.sum(np.where(probs > 0.0, probs * (np.log(safe_p) - log_q_top), 0.0), axis=-1)
            tail_term = np.where(r > 0.0, r * (np.log(safe_r) - log_q_tail), 0.0)
            kl = top_term + tail_term
        scaled = (temp * temp) * kl
        if mask is None:
            count = work_dtype(kl.size)
            return work_dtype(np.mean(scaled)), count
        m = np.asarray(mask, dtype=work_dtype)
        count = np.sum(m)
        return work_dtype(np.sum(scaled * m) / np.maximum(count, work_dtype(1.0))), count

    import mlx.core as mx

    tiny = 1e-38
    s = student_logits.astype(mx.float32) / temp
    ids = topk_ids.astype(mx.int32)
    probs = topk_probs.astype(mx.float32)
    if tail_mass is None:
        s_top = mx.take_along_axis(s, ids, axis=-1)
        log_q_renorm = s_top - mx.logsumexp(s_top, axis=-1, keepdims=True)
        p_renorm = probs / mx.maximum(mx.sum(probs, axis=-1, keepdims=True), tiny)
        safe_p = mx.maximum(p_renorm, tiny)
        kl = mx.sum(mx.where(p_renorm > 0.0, p_renorm * (mx.log(safe_p) - log_q_renorm), 0.0), axis=-1)
    else:
        lse_s = mx.logsumexp(s, axis=-1, keepdims=True)
        log_q_top = mx.take_along_axis(s, ids, axis=-1) - lse_s
        lse_q_top = mx.logsumexp(log_q_top, axis=-1)
        log_q_tail = log1mexp(lse_q_top, eps=eps)
        r = mx.maximum(0.0, tail_mass.astype(mx.float32))
        safe_p = mx.maximum(probs, tiny)
        safe_r = mx.maximum(r, tiny)
        top_term = mx.sum(mx.where(probs > 0.0, probs * (mx.log(safe_p) - log_q_top), 0.0), axis=-1)
        tail_term = mx.where(r > 0.0, r * (mx.log(safe_r) - log_q_tail), 0.0)
        kl = top_term + tail_term
    if mask is None:
        count = mx.array(float(kl.size), dtype=mx.float32)
        return (temp * temp) * mx.mean(kl), count
    m = mask.astype(mx.float32)
    count = m.sum()
    return (temp * temp) * (kl * m).sum() / mx.maximum(count, 1.0), count


def kd_loss(student_logits, teacher_logits, mask, temperature, top_k=None, tail_bucket=True):
    """Masked ``T^2 * KL(teacher_T || student_T)``; returns ``(mean loss, masked count)``.

    Accepts either dense ``teacher_logits`` or a pre-cached sparse dict ``{"topk_ids", "topk_probs", "tail_mass"?}``.
    When ``top_k`` is set with ``tail_bucket=True`` (default), evaluates the exact ``(K+1)``-bucket sparse FKL
    preserving residual tail mass ``r``; when ``tail_mass`` is absent in a legacy cache or ``tail_bucket=False``,
    falls back to top-k renormalisation.
    """
    if isinstance(teacher_logits, dict):
        cache_temp = teacher_logits.get("temperature")
        if cache_temp is not None and abs(float(cache_temp) - float(temperature)) > 1e-6:
            raise Rejection(
                "sparse_cache_temperature_mismatch",
                "Sparse teacher cache temperature %.6g does not match kd_loss temperature %.6g." % (float(cache_temp), float(temperature)),
            )
        tail = teacher_logits.get("tail_mass") if tail_bucket else None
        return sparse_tail_bucket_fkl(
            student_logits,
            teacher_logits["topk_ids"],
            teacher_logits["topk_probs"],
            tail_mass=tail,
            mask=mask,
            temperature=temperature,
        )

    if top_k:
        if tail_bucket:
            cache = extract_teacher_topk_cache(teacher_logits, top_k, temperature=temperature)
            return sparse_tail_bucket_fkl(
                student_logits,
                cache["topk_ids"],
                cache["topk_probs"],
                tail_mass=cache["tail_mass"],
                mask=mask,
                temperature=temperature,
            )
        import mlx.core as mx

        t = teacher_logits.astype(mx.float32) / temperature
        s = student_logits.astype(mx.float32) / temperature
        k = min(int(top_k), int(t.shape[-1]))
        index = mx.argpartition(-t, kth=k - 1, axis=-1)[..., :k]
        t = mx.take_along_axis(t, index, axis=-1)
        s = mx.take_along_axis(s, index, axis=-1)
        log_t = t - mx.logsumexp(t, axis=-1, keepdims=True)
        log_s = s - mx.logsumexp(s, axis=-1, keepdims=True)
        kl = mx.sum(mx.exp(log_t) * (log_t - log_s), axis=-1)
        count = mask.sum()
        return (temperature * temperature) * (kl * mask).sum() / mx.maximum(count, 1), count

    import mlx.core as mx

    t = teacher_logits.astype(mx.float32) / temperature
    s = student_logits.astype(mx.float32) / temperature
    log_t = t - mx.logsumexp(t, axis=-1, keepdims=True)
    log_s = s - mx.logsumexp(s, axis=-1, keepdims=True)
    kl = mx.sum(mx.exp(log_t) * (log_t - log_s), axis=-1)
    count = mask.sum()
    return (temperature * temperature) * (kl * mask).sum() / mx.maximum(count, 1), count


def masked_cross_entropy(logits, targets, mask):
    import mlx.core as mx
    import mlx.nn as nn

    ce = nn.losses.cross_entropy(logits.astype(mx.float32), targets)
    count = mask.sum()
    return (ce * mask).sum() / mx.maximum(count, 1), count


def prompt_tokens(tokenizer, prompt):
    messages = [{"role": "user", "content": prompt}]
    try:
        ids = tokenizer.apply_chat_template(messages, add_generation_prompt=True, enable_thinking=False)
    except TypeError:
        ids = tokenizer.apply_chat_template(messages, add_generation_prompt=True)
    return list(ids)


def example_tokens(tokenizer, prompt, completion, max_length):
    head = prompt_tokens(tokenizer, prompt)
    tail = list(tokenizer.encode(completion, add_special_tokens=False)) + [tokenizer.eos_token_id]
    ids = (head + tail)[:max_length]
    return ids, min(len(head), len(ids))


def batch_arrays(examples):
    """Pads (ids, prompt_length) pairs into inputs, targets and a completion mask."""
    import mlx.core as mx
    import numpy as np

    width = max(len(ids) for ids, _ in examples) - 1
    inputs = np.zeros((len(examples), width), dtype=np.int32)
    targets = np.zeros((len(examples), width), dtype=np.int32)
    mask = np.zeros((len(examples), width), dtype=np.float32)
    for row, (ids, head) in enumerate(examples):
        n = len(ids) - 1
        inputs[row, :n] = ids[:-1]
        targets[row, :n] = ids[1:]
        # Position j predicts token j + 1; completion tokens start at index `head`.
        mask[row, max(head - 1, 0):n] = 1.0
    return mx.array(inputs), mx.array(targets), mx.array(mask)


def greedy(model, tokenizer, prompt, max_new_tokens):
    import mlx.core as mx
    from mlx_lm.generate import generate_step

    ids = prompt_tokens(tokenizer, prompt)
    out = []
    for token, _ in generate_step(mx.array(ids), model, max_tokens=max_new_tokens):
        token = int(token)
        if token in tokenizer.eos_token_ids:
            break
        out.append(token)
    return tokenizer.decode(out)


def sample_rollout(model, tokenizer, prompt, max_new_tokens, temperature, seed):
    """One student sample; returns (prompt ids, sampled completion ids, finished)."""
    import mlx.core as mx
    from mlx_lm.generate import generate_step
    from mlx_lm.sample_utils import make_sampler

    mx.random.seed(seed)
    ids = prompt_tokens(tokenizer, prompt)
    out, finished = [], False
    for token, _ in generate_step(mx.array(ids), model, max_tokens=max_new_tokens, sampler=make_sampler(temp=temperature)):
        token = int(token)
        out.append(token)
        if token in tokenizer.eos_token_ids:
            finished = True
            break
    return ids, out, finished


def teacher_logits_for(teacher, inputs):
    import mlx.core as mx

    return mx.stop_gradient(teacher(inputs))


def evaluate(model, tokenizer, teacher_cache, rows, max_length, max_new_tokens, label):
    """Held-out measurements of one model: teacher KL, reference NLL and answer accuracy."""
    import mlx.core as mx

    kl_total, ce_total, positions = 0.0, 0.0, 0
    for index, row in enumerate(rows):
        example = example_tokens(tokenizer, row["prompt"], row["completion"], max_length)
        inputs, targets, mask = batch_arrays([example])
        logits = model(inputs)
        if teacher_cache is not None:
            kl, count = kd_loss(logits, teacher_cache[index], mask, 1.0)
            kl_total += float(kl) * float(count)
        ce, count = masked_cross_entropy(logits, targets, mask)
        ce_total += float(ce) * float(count)
        positions += int(float(count))
    strict = lenient = 0
    outputs = []
    for row in rows:
        output = greedy(model, tokenizer, row["prompt"], max_new_tokens)
        outputs.append(output)
        strict += final_answer_matches(output, row["completion"])
        lenient += lenient_answer_matches(output, row["completion"])
    n = len(rows)
    mx.clear_cache()
    return {
        "model": label,
        "examples": n,
        "positions": positions,
        "teacherKL": round(kl_total / positions, 6) if teacher_cache is not None and positions else None,
        "referenceNLL": round(ce_total / positions, 6) if positions else None,
        "exactMatch": strict,
        "exactMatchRate": round(strict / n, 6) if n else 0.0,
        "lenientMatch": lenient,
        "lenientMatchRate": round(lenient / n, 6) if n else 0.0,
        "outputs": [output[:200] for output in outputs],
    }


def regressions_between(base, candidate, rows):
    """Held-out items the original student answered correctly (lenient) and the candidate does not."""
    lost, gained = 0, 0
    for before, after, row in zip(base["outputs"], candidate["outputs"], rows):
        was, now = lenient_answer_matches(before, row["completion"]), lenient_answer_matches(after, row["completion"])
        lost += was and not now
        gained += now and not was
    return {"lostCorrect": lost, "newlyCorrect": gained}


def save_lora(model, directory, lora):
    import mlx.core as mx
    from mlx.utils import tree_flatten

    os.makedirs(directory, exist_ok=True)
    weights = dict(tree_flatten(model.trainable_parameters()))
    temporary = os.path.join(directory, ".partial-adapters.safetensors")
    mx.save_safetensors(temporary, weights)
    os.replace(temporary, os.path.join(directory, "adapters.safetensors"))
    with open(os.path.join(directory, "adapter_config.json"), "w", encoding="utf-8") as handle:
        json.dump({"fine_tune_type": "lora", "num_layers": lora["numLayers"], "lora_parameters": {"rank": lora["rank"], "scale": lora["scale"], "dropout": 0.0}}, handle, indent=2)


def fuse_into(student_path, adapter_directory, output_directory):
    from pathlib import Path

    from mlx.utils import tree_unflatten
    from mlx_lm.utils import load, save

    model, tokenizer, config = load(student_path, adapter_path=adapter_directory, return_config=True)
    fused = [(name, module.fuse()) for name, module in model.named_modules() if hasattr(module, "fuse")]
    if fused:
        model.update_modules(tree_unflatten(fused))
    save(Path(output_directory), student_path, model, tokenizer, config, donate_model=False)


def hash_tree(directory, prefix):
    artifacts = {}
    for name in sorted(os.listdir(directory)):
        path = os.path.join(directory, name)
        if os.path.isfile(path) and not name.startswith("."):
            artifacts["%s/%s" % (prefix, name)] = sha256_file(path)
    return artifacts


# ── Commands ──


def _write_json(path, value):
    temporary = path + ".partial"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(value, handle, indent=2)
    os.replace(temporary, path)


def _base_report(config):
    return {
        "format": FORMAT_REPORT,
        "version": 1,
        "name": config["name"],
        "status": "rejected",
        "createdAt": config["createdAt"],
        "objective": None,
        "teacher": None,
        "student": None,
        "rejections": [],
        "warnings": [],
        "notEstablished": [],
    }


def _reject(directory, report, code, message, emit):
    report["status"] = "rejected"
    report["rejections"].append({"code": code, "message": message})
    _write_json(os.path.join(directory, "report.json"), report)
    emit({"event": "error", "message": "%s: %s" % (code, message)})
    return report


def generate_curriculum(config_path, emit, control):
    """Row 1552: the selected teacher answers each prompt; the user reviews the set before training."""
    with open(config_path, "r", encoding="utf-8") as handle:
        config = json.load(handle)
    directory = config["outputDirectory"]
    os.makedirs(directory, exist_ok=True)
    teacher_path = config["teacher"]["path"]
    teacher_identity = model_identity(teacher_path)
    reuse = check_reuse(teacher_identity)
    if reuse:
        raise Rejection(*reuse)
    rows = read_completions(config["promptsPath"]) if config.get("promptsHaveCompletions") else None
    prompts = [row["prompt"] for row in rows] if rows is not None else _read_prompts(config["promptsPath"])
    terms = config["generation"]
    emit({"event": "distillStage", "stage": "load-teacher"})
    from mlx_lm.utils import load

    import mlx.core as mx

    teacher, tokenizer = load(teacher_path)
    items, tokens_total, started = [], 0, time.monotonic()
    for index, prompt in enumerate(prompts):
        if control.request:
            raise Rejection("stopped", "Curriculum generation was stopped before every prompt had a teacher answer.")
        seed = int(terms["seed"]) + index
        if float(terms["temperature"]) <= 0:
            text = greedy(teacher, tokenizer, prompt, int(terms["maxNewTokens"]))
            produced = len(tokenizer.encode(text, add_special_tokens=False))
            finished = produced < int(terms["maxNewTokens"])
        else:
            _, out, finished = sample_rollout(teacher, tokenizer, prompt, int(terms["maxNewTokens"]), float(terms["temperature"]), seed)
            produced = len(out)
            text = tokenizer.decode([t for t in out if t not in tokenizer.eos_token_ids])
        tokens_total += produced
        items.append({"id": "item-%05d" % index, "prompt": prompt, "completion": text.strip(), "teacherTokens": produced, "finished": bool(finished), "seed": seed})
        emit({"event": "distillProgress", "stage": "generate", "step": index + 1, "steps": len(prompts)})
    seconds = round(time.monotonic() - started, 3)
    curriculum = {
        "format": FORMAT_CURRICULUM,
        "version": 1,
        "teacher": {"modelId": config["teacher"]["modelId"], **teacher_identity},
        "generation": {"temperature": float(terms["temperature"]), "maxNewTokens": int(terms["maxNewTokens"]), "seed": int(terms["seed"]), "chatTemplate": "user turn, generation prompt, thinking disabled when the template supports it"},
        "promptsSHA256": sha256_file(config["promptsPath"]),
        "cost": {"teacherGeneratedTokens": tokens_total, "teacherSeconds": seconds, "peakMemoryBytes": int(mx.get_peak_memory()), "currency": "local-compute"},
        "items": items,
    }
    _write_json(os.path.join(directory, "curriculum.json"), curriculum)
    return curriculum


def _read_prompts(path):
    prompts = []
    with open(path, "r", encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            if not line.strip():
                continue
            value = json.loads(line)
            prompt = value.get("prompt") if isinstance(value, dict) else None
            if not isinstance(prompt, str) or not prompt.strip():
                raise Rejection("invalid_data", "Prompt file line %d needs a non-empty prompt." % number)
            prompts.append(prompt)
    if not prompts:
        raise Rejection("invalid_data", "The prompt file has no prompts.")
    return prompts


def distill(config_path, emit, control):
    with open(config_path, "r", encoding="utf-8") as handle:
        config = json.load(handle)
    directory = config["experimentDirectory"]
    os.makedirs(directory, exist_ok=True)
    report = _base_report(config)
    objective = config["objective"]
    kind, payload = objective["kind"], objective.get("payload")
    label = LABELS[(kind, payload if kind != "sequence" else None)]
    temperature = float(objective.get("temperature", 1.0))
    top_k = int(objective["topK"]) if kind != "sequence" and payload == "topk" else None
    hard_weight = float(objective.get("hardLabelWeight", 0.0))
    report["objective"] = {"kind": kind, "label": label, "payload": payload if kind != "sequence" else "sequence-only", "temperature": temperature if kind != "sequence" else None, "topK": top_k, "hardLabelWeight": hard_weight if kind != "sequence" else None, "mask": "completion tokens and the end-of-turn token; prompt and padding excluded"}

    endpoint_spec = config["teacher"].get("endpoint")
    student_identity = model_identity(config["student"]["path"])
    if endpoint_spec:
        # An external teacher route (row 1554): the declared revision and license; alignment is
        # verified against the student's tokenizer by the probe below, per returned token id.
        if kind != "on-policy" or payload != "topk":
            report["student"] = {"modelId": config["student"]["modelId"], **student_identity}
            return _reject(directory, report, "teacher_route_unsupported", "An endpoint teacher returns top-k log-probabilities, so it serves on-policy top-k distillation only.", emit)
        teacher_identity = {"revisionSHA256": endpoint_spec["revisionSHA256"], "tokenizerSHA256": "none", "vocabSize": None, "license": endpoint_spec.get("license")}
        report["alignment"] = "probe-verified"
        report["teacherRoute"] = {"kind": endpoint_spec["route"], "label": endpoint_spec["label"][:300], "model": endpoint_spec["model"][:200], "systemFingerprint": None, "probe": None}
    else:
        teacher_identity = model_identity(config["teacher"]["path"])
        report["alignment"] = "identical"
    report["teacher"] = {"modelId": config["teacher"]["modelId"], **teacher_identity}
    report["student"] = {"modelId": config["student"]["modelId"], **student_identity}
    if not endpoint_spec:
        problem = check_alignment(teacher_identity, student_identity, config.get("alignment", "identical"))
        if problem:
            return _reject(directory, report, *problem, emit)
    reuse = check_reuse(teacher_identity)
    if reuse:
        return _reject(directory, report, *reuse, emit)
    curriculum = config.get("curriculum")
    if curriculum and curriculum["teacher"]["revisionSHA256"] != teacher_identity["revisionSHA256"]:
        return _reject(directory, report, "teacher_revision_changed", "The teacher's files changed since it generated the reviewed curriculum.", emit)
    train_rows = read_completions(config["data"]["trainPath"])
    held_rows = read_completions(config["data"]["heldOutPath"])
    leaked = leakage(train_rows, held_rows)
    if leaked:
        return _reject(directory, report, "train_eval_leakage", "%d held-out prompt(s) also appear in the training data, for example %r." % (len(leaked), leaked[0][:80]), emit)
    training = config["training"]
    if len(train_rows) < int(training["batchSize"]):
        return _reject(directory, report, "insufficient_data", "The training data has %d examples; a batch needs %d." % (len(train_rows), int(training["batchSize"])), emit)
    data_directory = os.path.join(directory, "data")
    os.makedirs(data_directory, exist_ok=True)
    for name, source in (("train.jsonl", config["data"]["trainPath"]), ("held-out.jsonl", config["data"]["heldOutPath"])):
        shutil.copyfile(source, os.path.join(data_directory, name))
    report["data"] = {
        "trainExamples": len(train_rows),
        "heldOutExamples": len(held_rows),
        "trainSHA256": sha256_file(os.path.join(data_directory, "train.jsonl")),
        "heldOutSHA256": sha256_file(os.path.join(data_directory, "held-out.jsonl")),
        "leakageChecked": "normalised prompt equality between train and held-out",
        **({"curriculum": config["curriculum"]} if config.get("curriculum") else {}),
    }

    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim
    from mlx.utils import tree_flatten
    from mlx_lm.tuner.utils import linear_to_lora_layers
    from mlx_lm.utils import load

    seed = int(training["seed"])
    random.seed(seed)
    mx.random.seed(seed)
    max_length = int(training["maxSequenceLength"])
    emit({"event": "distillStage", "stage": "load"})
    student, tokenizer = load(config["student"]["path"])
    needs_teacher = kind != "sequence"
    teacher = None
    endpoint = None
    if endpoint_spec:
        from orvlet_teacher_endpoint import EndpointError, EndpointTeacher, StudentVocabulary, dense_teacher_logits, transport_for

        try:
            endpoint = EndpointTeacher(transport_for(endpoint_spec["transport"]), endpoint_spec["model"], endpoint_spec["revisionSHA256"], top_k, StudentVocabulary(tokenizer), float(endpoint_spec.get("requestTimeoutSeconds", 60)))
            probe_ids = example_tokens(tokenizer, train_rows[0]["prompt"], train_rows[0]["completion"], max_length)[0]
            problem = endpoint.probe(probe_ids)
        except EndpointError as error:
            problem = ("teacher_endpoint_unreachable", "The teacher endpoint could not be used: %s" % error)
        if problem:
            if endpoint:
                endpoint.close()
            return _reject(directory, report, *problem, emit)
        report["teacherRoute"]["systemFingerprint"] = (endpoint.fingerprint or "")[:200] or None
        report["teacherRoute"]["probe"] = {"positions": min(8, len(probe_ids) - 1), "topK": top_k}
        vocab_width = int(student(mx.array([prompt_tokens(tokenizer, "ping")])).shape[-1])

        def endpoint_logits(ids, head):
            """Dense (1, len-1, vocab) teacher log-probabilities over the completion positions of ``ids``."""
            answer = endpoint.score(ids, max(head - 1, 0))
            return answer, mx.array(dense_teacher_logits(answer["topk"], answer["first"], len(ids) - 1, vocab_width))
    elif needs_teacher or config.get("evaluateTeacherKL", True):
        teacher, _ = load(config["teacher"]["path"])
        teacher.freeze()
        probe = mx.array([prompt_tokens(tokenizer, "ping")])
        width_t, width_s = teacher(probe).shape[-1], student(probe).shape[-1]
        if width_t != width_s:
            return _reject(directory, report, "logit_width_mismatch", "The teacher emits %d logits per position and the student %d." % (width_t, width_s), emit)

    memory_policy = None
    if teacher is not None:
        memory_policy = TeacherMemoryPolicy.from_config(config.get("teacherMemoryPolicy"))
        memory_policy.apply(mx)

    # Teacher logits on held-out references, used only to measure KL after training.
    teacher_cache = None
    try:
        if endpoint is not None:
            teacher_cache = []
            for row in held_rows:
                ids, head = example_tokens(tokenizer, row["prompt"], row["completion"], max_length)
                try:
                    answer, logits = endpoint_logits(ids, head)
                except EndpointError as error:
                    endpoint.close()
                    return _reject(directory, report, "teacher_endpoint_unreachable", "The teacher endpoint failed while scoring held-out references: %s" % error, emit)
                if answer["revisionSHA256"] != teacher_identity["revisionSHA256"] or answer["sequenceSHA256"] == "unconfirmed":
                    endpoint.close()
                    return _reject(directory, report, "teacher_endpoint_mismatch", "The teacher endpoint's answer for a held-out reference was not bound to the configured model and sequence.", emit)
                teacher_cache.append(logits)
        elif teacher is not None:
            teacher_cache = []
            for row in held_rows:
                inputs, _, _ = batch_arrays([example_tokens(tokenizer, row["prompt"], row["completion"], max_length)])
                logits = teacher_logits_for(teacher, inputs)
                mx.eval(logits)
                teacher_cache.append(logits)
                memory_policy.on_step(mx)
    except Exception:
        if memory_policy is not None:
            memory_policy.restore(mx)
        raise

    max_new = int(config.get("evaluation", {}).get("maxNewTokens", 24))
    emit({"event": "distillStage", "stage": "baseline"})
    base_metrics = evaluate(student, tokenizer, teacher_cache, held_rows, max_length, max_new, "original-student")
    teacher_metrics = evaluate(teacher, tokenizer, teacher_cache, held_rows, max_length, max_new, "teacher") if teacher is not None and config.get("evaluateTeacher", True) else None

    lora = {"rank": int(training["rank"]), "scale": float(training["scale"]), "numLayers": int(training["numLayers"])}
    student.freeze()
    linear_to_lora_layers(student, lora["numLayers"], {"rank": lora["rank"], "scale": lora["scale"], "dropout": 0.0})
    trainable = sum(v.size for _, v in tree_flatten(student.trainable_parameters()))
    optimizer = optim.Adam(learning_rate=float(training["learningRate"]))
    encoded = [example_tokens(tokenizer, row["prompt"], row["completion"], max_length) for row in train_rows]
    batch_size, iterations = int(training["batchSize"]), int(training["iterations"])

    def offline_loss(model, inputs, targets, mask, teacher_logits):
        logits = model(inputs)
        if teacher_logits is None:
            return masked_cross_entropy(logits, targets, mask)[0]
        loss, _ = kd_loss(logits, teacher_logits, mask, temperature, top_k)
        if hard_weight > 0:
            loss = (1 - hard_weight) * loss + hard_weight * masked_cross_entropy(logits, targets, mask)[0]
        return loss

    step = nn.value_and_grad(student, offline_loss)
    costs = {"teacherForwardTokens": 0, "teacherSeconds": 0.0, "studentRolloutTokens": 0, "studentRolloutSeconds": 0.0}
    on_policy = None
    if kind == "on-policy":
        settings = config["onPolicy"]
        on_policy = {
            "rolloutsPerStep": int(settings["rolloutsPerStep"]),
            "maxInFlight": int(settings["maxInFlight"]),
            "maxNewTokens": int(settings["maxNewTokens"]),
            "temperature": float(settings["temperature"]),
            "teacherTokenBudget": int(settings["teacherTokenBudget"]),
            "scoreDeadlineSeconds": float(settings["scoreDeadlineSeconds"]),
        }

        def local_scorer(request_id, tokens):
            started_score = time.monotonic()
            logits = teacher_logits_for(teacher, mx.array([tokens[:-1]]))
            if top_k:
                sparse = extract_teacher_topk_cache(logits, top_k, temperature=temperature)
                mx.eval(sparse["topk_ids"], sparse["topk_probs"], sparse["tail_mass"])
                if memory_policy is not None:
                    memory_policy.on_step(mx)
                costs["teacherSeconds"] += time.monotonic() - started_score
                costs["teacherForwardTokens"] += len(tokens) - 1
                return {"revisionSHA256": teacher_identity["revisionSHA256"], "sequenceSHA256": TeacherScoreQueue.sequence_digest(tokens), "positions": len(tokens) - 1, "sparse": sparse}
            mx.eval(logits)
            if memory_policy is not None:
                memory_policy.on_step(mx)
            costs["teacherSeconds"] += time.monotonic() - started_score
            costs["teacherForwardTokens"] += len(tokens) - 1
            return {"revisionSHA256": teacher_identity["revisionSHA256"], "sequenceSHA256": TeacherScoreQueue.sequence_digest(tokens), "positions": len(tokens) - 1, "logits": logits}

        def endpoint_scorer(request_id, tokens):
            # Runs on a scoring thread: HTTP/relay only; MLX arrays are built on the training thread.
            pending = queue.in_flight.get(request_id)
            head = pending["head"] if pending else 1
            try:
                return endpoint.score(tokens, max(head - 1, 0))
            except EndpointError as error:
                endpoint.record_error(error)
                return None

        queue = TeacherScoreQueue(endpoint_scorer if endpoint else local_scorer, teacher_identity["revisionSHA256"], on_policy["maxInFlight"], on_policy["scoreDeadlineSeconds"], on_policy["teacherTokenBudget"])

    losses, started, stop_reason, updates = [], time.monotonic(), None, 0
    rng = random.Random(seed)
    order = list(range(len(encoded)))
    cursor = len(order)
    emit({"event": "distillStage", "stage": "train"})
    for iteration in range(1, iterations + 1):
        if control.request:
            stop_reason = "stopped"
            if on_policy:
                queue.cancel()
            break
        if kind == "on-policy":
            picks = [rng.randrange(len(train_rows)) for _ in range(on_policy["rolloutsPerStep"])]
            rollouts, scored = [], {}
            for position, pick in enumerate(picks):
                if control.request:
                    break
                t0 = time.monotonic()
                head, sampled, _ = sample_rollout(student, tokenizer, train_rows[pick]["prompt"], on_policy["maxNewTokens"], on_policy["temperature"], seed * 100003 + iteration * 101 + position)
                costs["studentRolloutSeconds"] += time.monotonic() - t0
                costs["studentRolloutTokens"] += len(sampled)
                ids = (head + sampled)[:max_length]
                if len(ids) - len(head) < 1:
                    continue
                request_id = "%d-%d" % (iteration, position)
                # The local teacher scores every position; an endpoint teacher scores the completion positions.
                if queue.submit(request_id, ids, (len(ids) - len(head)) if endpoint else (len(ids) - 1), head=len(head)):
                    rollouts.append((request_id, ids, len(head)))
                # At most maxInFlight requests are outstanding: score them before sampling more.
                if len(queue.in_flight) >= on_policy["maxInFlight"]:
                    scored.update(queue.drain(concurrent=endpoint is not None))
            if control.request:
                queue.cancel()
                stop_reason = "stopped"
                break
            scored.update(queue.drain(concurrent=endpoint is not None))
            if endpoint is not None:
                for rid, ids, _ in rollouts:
                    answer = scored.get(rid)
                    if answer is not None and "logits" not in answer:
                        costs["teacherForwardTokens"] += answer["positions"]
                        answer["logits"] = mx.array(dense_teacher_logits(answer["topk"], answer["first"], len(ids) - 1, vocab_width))
            admitted = [(ids, head, scored[rid]) for rid, ids, head in rollouts if rid in scored]
            if not admitted:
                if queue.counts["budgetRefused"]:
                    stop_reason = "teacherBudget"
                    break
                continue
            # One optimizer update over the admitted rollouts (each padded to the batch width).
            inputs, targets, mask = batch_arrays([(ids, head) for ids, head, _ in admitted])
            width = inputs.shape[1]
            if "sparse" in admitted[0][2]:
                teacher_batch = collate_sparse_teacher_caches([entry["sparse"] for _, _, entry in admitted], width)
            else:
                vocab = admitted[0][2]["logits"].shape[-1]
                teacher_batch = mx.concatenate([mx.pad(entry["logits"], [(0, 0), (0, width - entry["logits"].shape[1]), (0, 0)]) if entry["logits"].shape[1] < width else entry["logits"] for _, _, entry in admitted], axis=0)
                assert teacher_batch.shape == (len(admitted), width, vocab)
        else:
            if cursor + batch_size > len(order):
                rng.shuffle(order)
                cursor = 0
            chosen = [encoded[i] for i in order[cursor:cursor + batch_size]]
            cursor += batch_size
            inputs, targets, mask = batch_arrays(chosen)
            teacher_batch = None
            if needs_teacher:
                t0 = time.monotonic()
                teacher_batch = teacher_logits_for(teacher, inputs)
                mx.eval(teacher_batch)
                if memory_policy is not None:
                    memory_policy.on_step(mx)
                costs["teacherSeconds"] += time.monotonic() - t0
                costs["teacherForwardTokens"] += int(inputs.size)
        loss, grads = step(student, inputs, targets, mask, teacher_batch)
        optimizer.update(student, grads)
        mx.eval(student.parameters(), optimizer.state, loss)
        updates += 1
        losses.append(float(loss))
        emit({"event": "distillProgress", "stage": "train", "step": iteration, "steps": iterations, "loss": round(float(loss), 6), "peakMemoryBytes": int(mx.get_peak_memory())})
    train_seconds = round(time.monotonic() - started, 3)
    if memory_policy is not None:
        memory_policy.restore(mx)
        report["teacherMemoryPolicy"] = memory_policy.stats()
    if endpoint is not None:
        costs["teacherSeconds"] = round(endpoint.seconds, 3)
        report["teacherRoute"]["requests"] = endpoint.requests
        report["teacherRoute"]["errors"] = endpoint.errors
        report["teacherRoute"]["errorSamples"] = list(endpoint.error_samples)
    if stop_reason == "stopped":
        report["status"] = "stopped"
        report["rejections"].append({"code": "stopped", "message": "The run was stopped after %d update(s); no adapter was admitted and in-flight teacher scores were discarded." % updates})
        if on_policy:
            report["onPolicy"] = {**on_policy, "queue": dict(queue.counts), "peakInFlight": queue.peak_in_flight, "chargedTeacherTokens": queue.charged_tokens}
        _write_json(os.path.join(directory, "report.json"), report)
        emit({"event": "error", "message": "stopped: The run was stopped before it finished."})
        return report
    if updates == 0:
        return _reject(directory, report, "no_updates", "No optimizer update was applied (no admitted teacher scores).", emit)

    report["training"] = {
        "iterations": iterations,
        "updates": updates,
        "batchSize": batch_size,
        "learningRate": float(training["learningRate"]),
        "lora": lora,
        "trainableParameters": int(trainable),
        "seed": seed,
        "maxSequenceLength": max_length,
        "firstLoss": round(losses[0], 6),
        "finalLoss": round(sum(losses[-10:]) / len(losses[-10:]), 6),
        "trainSeconds": train_seconds,
        "peakMemoryBytes": int(mx.get_peak_memory()),
        **({"stopReason": stop_reason} if stop_reason else {}),
    }
    report["teacherCost"] = {**{k: (round(v, 3) if isinstance(v, float) else v) for k, v in costs.items()}, "currency": "user-owned-compute" if endpoint is not None else "local-compute", **({"curriculumGeneration": config["curriculum"]["cost"]} if config.get("curriculum") else {})}
    if on_policy:
        report["onPolicy"] = {**on_policy, "queue": dict(queue.counts), "peakInFlight": queue.peak_in_flight, "chargedTeacherTokens": queue.charged_tokens}

    emit({"event": "distillStage", "stage": "save"})
    adapter_directory = os.path.join(directory, "adapter")
    save_lora(student, adapter_directory, lora)
    in_memory = evaluate(student, tokenizer, teacher_cache, held_rows[: min(8, len(held_rows))], max_length, max_new, "trained-in-memory")
    del student
    mx.clear_cache()

    emit({"event": "distillStage", "stage": "reload"})
    reloaded, tokenizer = load(config["student"]["path"], adapter_path=adapter_directory)
    adapter_metrics = evaluate(reloaded, tokenizer, teacher_cache, held_rows, max_length, max_new, "reloaded-adapter")
    reload_probe = evaluate(reloaded, tokenizer, teacher_cache, held_rows[: min(8, len(held_rows))], max_length, max_new, "reloaded-adapter-probe")
    del reloaded
    mx.clear_cache()

    emit({"event": "distillStage", "stage": "export"})
    fused_directory = os.path.join(directory, "fused")
    fuse_into(config["student"]["path"], adapter_directory, fused_directory)
    fused, tokenizer = load(fused_directory)
    fused_metrics = evaluate(fused, tokenizer, teacher_cache, held_rows, max_length, max_new, "reloaded-fused-export")
    del fused
    mx.clear_cache()

    def delta(after):
        return {
            "teacherKL": None if after["teacherKL"] is None or base_metrics["teacherKL"] is None else round(after["teacherKL"] - base_metrics["teacherKL"], 6),
            "referenceNLL": round(after["referenceNLL"] - base_metrics["referenceNLL"], 6),
            "exactMatchRate": round(after["exactMatchRate"] - base_metrics["exactMatchRate"], 6),
            "lenientMatchRate": round(after["lenientMatchRate"] - base_metrics["lenientMatchRate"], 6),
            **regressions_between(base_metrics, after, held_rows),
        }

    reload_kl_gap = None
    if in_memory["teacherKL"] is not None and reload_probe["teacherKL"] is not None:
        reload_kl_gap = abs(in_memory["teacherKL"] - reload_probe["teacherKL"])
    report["evaluation"] = {
        "heldOutExamples": len(held_rows),
        "metricNotes": "teacherKL is full-vocabulary KL(teacher || model) at temperature 1 on held-out reference completions; referenceNLL is cross-entropy on those references; exactMatch is greedy output equal to the reference; lenientMatch is the reference as the last number or word of the output.",
        "originalStudent": base_metrics,
        "teacher": teacher_metrics,
        "reloadedAdapter": adapter_metrics,
        "reloadedFusedExport": fused_metrics,
        "deltaAdapter": delta(adapter_metrics),
        "deltaFusedExport": delta(fused_metrics),
        "reloadCheck": {"inMemoryTeacherKL": in_memory["teacherKL"], "reloadedTeacherKL": reload_probe["teacherKL"], "absoluteGap": None if reload_kl_gap is None else round(reload_kl_gap, 6), "greedyOutputsMatch": in_memory["outputs"] == reload_probe["outputs"]},
    }
    artifacts = {}
    artifacts.update(hash_tree(adapter_directory, "adapter"))
    artifacts.update(hash_tree(fused_directory, "fused"))
    artifacts.update(hash_tree(data_directory, "data"))
    report["artifacts"] = artifacts
    if kind == "sequence":
        report["notEstablished"].append("Sequence distillation trains on teacher tokens only; no teacher probabilities were used in training, and the training loss is not a KL.")
    if top_k and endpoint is None:
        report["notEstablished"].append("Top-%d training uses the exact (K+1)-bucket sparse forward KL with FP32 residual tail mass r; within-tail token-level ordering below rank %d is collapsed into the residual bucket." % (top_k, top_k))
    elif top_k:
        report["notEstablished"].append("Top-%d training renormalises over the teacher's kept tokens; it approximates, and is not, the full-vocabulary KL." % top_k)
    if kind == "on-policy" and endpoint is None:
        report["notEstablished"].append("Teacher scoring ran on the local teacher in this process; no external teacher route was used.")
    if endpoint is not None:
        endpoint.close()
        report["notEstablished"].append("The teacher ran behind a configured endpoint (%s); its revision is the declared one, bound per answer to the reported model name and the system fingerprint pinned by the probe. teacherKL is measured against the endpoint's top-%d distribution renormalised, not the teacher's full vocabulary." % (report["teacherRoute"]["kind"], top_k))
    report["notEstablished"].append("Held-out gains are measured on this task's held-out split only; other capabilities were not measured beyond the regression counts shown.")
    report["status"] = "completed"
    _write_json(os.path.join(directory, "report.json"), report)
    return report
