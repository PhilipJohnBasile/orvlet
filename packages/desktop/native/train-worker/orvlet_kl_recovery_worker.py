# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Row 2197: bounded offline KL recovery training with 4-bit export, a signed report, fewer-step
budget schedules and a QAT head-to-head baseline (specs/orvlet-engine-distillation-coreset-row-2197.md).

Spawn with isolated mode and the offline guard active from the first import:

    python3 -I orvlet_kl_recovery_worker.py recover <config.json>

The worker is deliberately import-safe: only the standard library and ``mlx`` / ``mlx.nn`` load at
import time, so the core recovery, export, guard and report-signing functions are hermetic-tested
without ``mlx_lm`` or a tokenizer. ``mlx_lm`` (and the real teacher/student loaders) are imported only
inside ``recover`` when a real checkpoint is requested.

Subcommands:

- ``recover <config.json>``: quantizes the 16-bit teacher to ``bits`` bits (the student), then runs a
  step-capped KL distillation of the teacher's logits into the student's trainable group scales/biases
  and norms, evaluates the student at every ``stepBudgets`` cap, runs the QAT baseline, exports the
  recovered 4-bit checkpoint and writes a signed report.

Config fields (``recover``): ``teacher``, ``coreset``, ``heldOut`` (JSONL prompt/completion files),
``bits`` (default 4), ``groupSize`` (default 64), ``maxSteps``, ``evalEvery``, ``learningRate``,
``batchSize``, ``temperature``, ``tolerancePoints``, ``stepBudgets`` (list of step caps), ``seed``,
``out`` (report path), ``exportDir`` (optional), ``maxLength``.
"""
import copy
import hashlib
import hmac
import ipaddress
import json
import os
import socket
import sys

# Offline first: drop inherited proxy/network variables and tell Hugging Face to stay local.
for _key in (
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_OPTIONS",
):
    os.environ.pop(_key, None)
os.environ.update(
    HF_HUB_OFFLINE="1",
    TRANSFORMERS_OFFLINE="1",
    HF_HUB_DISABLE_TELEMETRY="1",
)

import mlx.core as mx
import mlx.nn as nn
from mlx.utils import tree_flatten


def _is_loopback_host(host):
    """True for 'localhost' and any loopback IP literal; False for names and non-loopback addresses."""
    if not isinstance(host, str) or not host:
        return False
    cleaned = host.strip().lower().split("%", 1)[0]
    if cleaned in ("localhost", "localhost.localdomain"):
        return True
    try:
        addr = ipaddress.ip_address(cleaned)
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        return addr.ipv4_mapped.is_loopback
    return addr.is_loopback


def _is_local_socket_address(address, family=socket.AF_UNSPEC):
    if family == getattr(socket, "AF_UNIX", -1) or isinstance(address, (str, bytes)):
        return True
    if not isinstance(address, tuple) or not address:
        return False
    return _is_loopback_host(address[0])


def install_offline_guard():
    """Refuses every non-loopback socket and DNS lookup from here on; loopback and AF_UNIX stay open."""
    def _audit(event, args):
        if event == "socket.connect":
            sock = args[0] if len(args) > 0 else None
            addr = args[1] if len(args) > 1 else None
            if sock is not None and sock.family == getattr(socket, "AF_UNIX", -1):
                return
            family = sock.family if sock is not None else socket.AF_UNSPEC
            if not _is_local_socket_address(addr, family):
                raise PermissionError("network-refused: KL recovery worker runs offline only (%r)" % (addr,))
        elif event == "socket.getaddrinfo":
            host = args[0] if len(args) > 0 else None
            if host is not None and not _is_loopback_host(str(host)):
                raise PermissionError("network-refused: DNS refused in offline mode (%r)" % (host,))

    sys.addaudithook(_audit)
    _orig_connect = socket.socket.connect
    _orig_connect_ex = socket.socket.connect_ex

    def _guarded_connect(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError("network-refused: KL recovery worker runs offline only (%r)" % (address,))
        return _orig_connect(self, address)

    def _guarded_connect_ex(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError("network-refused: KL recovery worker runs offline only (%r)" % (address,))
        return _orig_connect_ex(self, address)

    socket.socket.connect = _guarded_connect
    socket.socket.connect_ex = _guarded_connect_ex


def _load_sibling(name):
    """Loads a module that sits beside this worker by file path. Isolated mode (`python3 -I`) keeps the
    worker's folder off `sys.path`, so a plain import would fail (or, without -I, could be shadowed)."""
    import importlib.util

    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), name + ".py")
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def sha256_text(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def read_jsonl(path):
    with open(path, encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def _canonical(value):
    """A deterministic JSON encoding used for signatures: sorted keys, no spaces."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _unsigned_body(report):
    return {key: value for key, value in report.items() if key not in ("signature", "signatureKind")}


def sign_report(report, secret=""):
    """Attaches ``signature`` (HMAC-SHA256) and ``signatureKind`` to a report; the signed body is the
    report with any prior signature and kind removed. Empty ``secret`` is a plain SHA-256 over the body."""
    body = _unsigned_body(report)
    payload = _canonical(body).encode("utf-8")
    if secret:
        digest = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).hexdigest()
        kind = "hmac-sha256"
    else:
        digest = hashlib.sha256(payload).hexdigest()
        kind = "sha256"
    signed = dict(report)
    signed["signature"] = digest
    signed["signatureKind"] = kind
    return signed


def verify_report_signature(report, secret=""):
    """True when ``signature`` matches the canonical body of the report (excluding signature and kind)."""
    if "signature" not in report:
        return False
    signature = report["signature"]
    body = _unsigned_body(report)
    payload = _canonical(body).encode("utf-8")
    if secret:
        return hmac.compare_digest(signature, hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).hexdigest())
    return hmac.compare_digest(signature, hashlib.sha256(payload).hexdigest())


def quantize_student(model, bits, group_size):
    """A deep copy of ``model`` quantized to ``bits`` bits per group; eager so the copy is a true value."""
    student = copy.deepcopy(model)
    nn.quantize(student, group_size=group_size, bits=bits)
    mx.eval(student.parameters())
    return student


_LN2 = 0.6931471805599453


def log1mexp(log_prob_sum, eps=1e-7):
    """Stable ``log(max(eps, 1 - exp(log_prob_sum)))`` in MLX FP32/FP64 log space."""
    floor = float(eps)
    x = mx.maximum(-log_prob_sum, floor)
    small = mx.log(mx.maximum(-mx.expm1(-mx.minimum(x, _LN2)), floor))
    large = mx.log1p(-mx.exp(-mx.maximum(x, _LN2)))
    return mx.where(x <= _LN2, small, large)


def extract_teacher_topk_cache(teacher_logits, top_k, temperature=1.0):
    """Extracts ``(topk_ids, topk_probs, tail_mass)`` in FP32 without ``1 - sum(topk_probs)`` cancellation."""
    k_req = int(top_k)
    if k_req < 1:
        raise ValueError("top_k must be at least 1; got %r." % (top_k,))
    temp = float(temperature)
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


def sparse_tail_bucket_kl_loss(student_logits, topk_ids, topk_probs, tail_mass, mask, temperature=1.0, eps=1e-7):
    """Exact ``(K+1)``-bucket sparse forward KL (or legacy renormalised top-k when ``tail_mass`` is ``None``)."""
    temp = float(temperature)
    tiny = 1e-38
    s = student_logits.astype(mx.float32) / temp
    ids = topk_ids.astype(mx.int32)
    probs = topk_probs.astype(mx.float32)
    if tail_mass is None:
        s_top = mx.take_along_axis(s, ids, axis=-1)
        log_q_renorm = s_top - mx.logsumexp(s_top, axis=-1, keepdims=True)
        p_renorm = probs / mx.maximum(mx.sum(probs, axis=-1, keepdims=True), tiny)
        safe_p = mx.maximum(p_renorm, tiny)
        per_token = mx.sum(mx.where(p_renorm > 0.0, p_renorm * (mx.log(safe_p) - log_q_renorm), 0.0), axis=-1)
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
        per_token = top_term + tail_term
    return (temp ** 2) * (per_token * mask).sum() / mx.maximum(mask.sum(), 1.0)


def kl_loss(student, teacher_logits, ids, mask, temperature, top_k=None, tail_bucket=True):
    """T^2 * KL(teacher || student) over completion positions, averaged per masked token.

    Supports dense ``teacher_logits`` (full-vocab or ``top_k`` with exact tail-bucket residual mass ``r``)
    and pre-cached sparse teacher dictionaries ``{"topk_ids", "topk_probs", "tail_mass"?}`` (falling back
    to renormalised top-k when ``tail_mass`` is absent or ``tail_bucket=False``).
    """
    student_logits = student(ids[:, :-1])
    if isinstance(teacher_logits, dict):
        tail = teacher_logits.get("tail_mass") if tail_bucket else None
        return sparse_tail_bucket_kl_loss(
            student_logits,
            teacher_logits["topk_ids"],
            teacher_logits["topk_probs"],
            tail,
            mask,
            temperature=temperature,
        )
    if top_k is not None:
        cache = extract_teacher_topk_cache(teacher_logits, top_k, temperature=temperature)
        return sparse_tail_bucket_kl_loss(
            student_logits,
            cache["topk_ids"],
            cache["topk_probs"],
            cache["tail_mass"] if tail_bucket else None,
            mask,
            temperature=temperature,
        )
    logits = student_logits.astype(mx.float32) / temperature
    teacher = teacher_logits.astype(mx.float32) / temperature
    teacher_lp = teacher - mx.logsumexp(teacher, axis=-1, keepdims=True)
    student_lp = logits - mx.logsumexp(logits, axis=-1, keepdims=True)
    per_token = (mx.exp(teacher_lp) * (teacher_lp - student_lp)).sum(axis=-1)
    return (temperature ** 2) * (per_token * mask).sum() / mx.maximum(mask.sum(), 1.0)


def ce_loss(model, ids, mask):
    logits = model(ids[:, :-1]).astype(mx.float32)
    per_token = nn.losses.cross_entropy(logits, ids[:, 1:])
    return (per_token * mask).sum() / mx.maximum(mask.sum(), 1.0)


def batch_of(items, pad_id=0):
    """Encoded items are ``(tokens, prompt_length)``; returns a padded id matrix and a completion mask."""
    longest = max(len(tokens) for tokens, _ in items)
    ids = mx.array([tokens + [pad_id] * (longest - len(tokens)) for tokens, _ in items])
    mask = mx.array([[1.0 if (prompt_len <= position + 1 < len(tokens)) else 0.0 for position in range(longest - 1)]
                     for tokens, prompt_len in items])
    return ids, mask


def held_out_score(model, items, batch_size=8):
    """Top-1 next-token accuracy in percent over completion tokens (held-out evaluation)."""
    model.eval()
    hit, total = 0.0, 0.0
    for start in range(0, len(items), batch_size):
        ids, mask = batch_of(items[start:start + batch_size])
        logits = model(ids[:, :-1])
        correct = (mx.argmax(logits, axis=-1) == ids[:, 1:]).astype(mx.float32)
        hit += float((correct * mask).sum().item())
        total += float(mask.sum().item())
    return 100.0 * hit / max(total, 1.0)


def split_train_held(items, held_ids):
    """Partitions ``items`` into train and held-out by id, so a held-out row is never trained on."""
    train, held = [], []
    for item in items:
        (held if item["id"] in held_ids else train).append(item)
    return train, held


def train_loop(label, model, trainable_filter, loss_fn, items, args, evaluate, log):
    """Step-capped loop that re-samples ``batchSize`` encoded rows per step. Stops at the first evaluated
    step whose score reaches ``args['target']``. Returns the step reached (or None) and fills ``log``."""
    import random
    from mlx.optimizers import AdamW

    optimizer = AdamW(learning_rate=args["learningRate"], weight_decay=0.0, bias_correction=True)
    random.seed(args["seed"])
    model.freeze()
    trainable_filter(model)
    value_and_grad = nn.value_and_grad(model, loss_fn)
    reached = None
    for step in range(1, args["maxSteps"] + 1):
        rows = random.sample(items, args["batchSize"])
        ids, mask = batch_of(rows)
        model.train()
        loss, grads = value_and_grad(model, ids, mask)
        optimizer.update(model, grads)
        mx.eval(model.parameters(), optimizer.state, loss)
        if step % args["evalEvery"] == 0 or step == args["maxSteps"]:
            score = evaluate(step)
            log.append({"step": step, "loss": float(loss.item()), "heldOutScore": round(score, 3)})
            print(json.dumps({"event": label, "step": step, "loss": round(float(loss.item()), 4), "score": round(score, 3)}), flush=True)
            if reached is None and score >= args["target"]:
                reached = step
                break
    return reached


def export_4bit(model, directory, bits, group_size, tokenizer=None):
    """Writes the recovered 4-bit checkpoint (``model.safetensors``) and ``quant_config.json``; returns a manifest."""
    os.makedirs(directory, exist_ok=True)
    weights = dict(tree_flatten(model.parameters()))
    mx.save_safetensors(os.path.join(directory, "model.safetensors"), weights)
    config = {"format": "orvlet.4bit-checkpoint", "bits": bits, "groupSize": group_size,
              "tensorCount": len(weights)}
    with open(os.path.join(directory, "quant_config.json"), "w", encoding="utf-8") as handle:
        json.dump(config, handle, indent=2)
    if tokenizer is not None and hasattr(tokenizer, "save_pretrained"):
        tokenizer.save_pretrained(directory)
    return {"directory": directory, "tensorCount": len(weights), "config": config}


def encode(tokenizer, rows, max_len):
    """Encodes prompt+completion rows into ``(tokens, prompt_length)``; loss/score cover completion only."""
    encoded = []
    for row in rows:
        prompt = tokenizer.encode(row["prompt"])
        completion = tokenizer.encode(row["completion"])
        tokens = (prompt + completion)[:max_len]
        if len(tokens) > len(prompt) + 1:
            encoded.append((tokens, len(prompt)))
    return encoded


def recover(config):
    """The real-model path: loads the teacher offline, quantizes, distills, compares with QAT, evaluates
    fewer-step schedules, exports and signs. Local files only: the worker's audit guard and the
    ``HF_HUB_OFFLINE`` flags set at import enforce offline, and mlx_lm's snapshot download itself passes
    ``local_files_only=True`` (verified in mlx_lm 0.32.4), so no hosted fetch is possible."""
    from mlx_lm import load

    bits, group = int(config.get("bits", 4)), int(config.get("groupSize", 64))
    tolerance = float(config.get("tolerancePoints", 1.0))
    temperature = float(config.get("temperature", 1.0))
    max_len = int(config.get("maxLength", 96))
    teacher, tokenizer = load(config["teacher"])
    teacher.freeze()
    train_rows, held_rows = split_train_held(
        read_jsonl(config["coreset"]), {row["id"] for row in read_jsonl(config["heldOut"])})
    train = encode(tokenizer, train_rows, max_len)
    held = encode(tokenizer, held_rows, max_len)
    teacher_score = held_out_score(teacher, held)
    base_student = quantize_student(teacher, bits, group)
    start_score = held_out_score(base_student, held)
    args = {"learningRate": float(config.get("learningRate", 2e-5)), "batchSize": int(config.get("batchSize", 8)),
            "maxSteps": int(config.get("maxSteps", 200)), "evalEvery": int(config.get("evalEvery", 5)),
            "seed": int(config.get("seed", 7)), "target": teacher_score - tolerance}

    student = quantize_student(teacher, bits, group)

    def distill_trainable(model):
        for _name, module in model.named_modules():
            if isinstance(module, nn.QuantizedLinear):
                module.unfreeze(keys=["scales", "biases"], strict=False)
            elif "norm" in type(module).__name__.lower():
                module.unfreeze(strict=False)

    top_k = config.get("topK")
    top_k = int(top_k) if top_k is not None else None

    def distill_loss(model, ids, mask):
        teacher_logits = mx.stop_gradient(teacher(ids[:, :-1]))
        return kl_loss(model, teacher_logits, ids, mask, temperature, top_k=top_k)

    distill_log = []
    distill_steps = train_loop("distill", student, distill_trainable, distill_loss, train, args,
                               lambda step: held_out_score(student, held), distill_log)

    # Fewer-step budget schedules: re-run the same recovery at each step cap and record the held-out score.
    schedules = []
    for budget in config.get("stepBudgets", []):
        candidate = quantize_student(teacher, bits, group)
        sched_args = dict(args, maxSteps=int(budget))
        sched_log = []
        train_loop("distill", candidate, distill_trainable, distill_loss, train, sched_args,
                   lambda step: held_out_score(candidate, held), sched_log)
        final = sched_log[-1]["heldOutScore"] if sched_log else start_score
        schedules.append({"budget": int(budget), "heldOutScore": final,
                          "withinTolerance": final >= (teacher_score - tolerance)})

    # QAT baseline: same data/optimizer/batch/lr, 16-bit weights behind a straight-through quantizer.
    apply_qat = _load_sibling("orvlet_qat").apply_qat
    qat_model, _ = load(config["teacher"])
    apply_qat(qat_model, qat_model.layers, bits, group)
    qat_log = []

    def qat_trainable(model):
        for layer in model.layers:
            layer.unfreeze(strict=False)

    def qat_evaluate(step):
        snapshot = quantize_student(qat_model, bits, group)
        return held_out_score(snapshot, held)

    qat_steps = train_loop("qat", qat_model, qat_trainable, lambda model, ids, mask: ce_loss(model, ids, mask),
                           train, args, qat_evaluate, qat_log)

    coreset_digest = sha256_text(open(config["coreset"]).read())
    held_digest = sha256_text(open(config["heldOut"]).read())
    report = {
        "format": "orvlet.kl-recovery-report", "version": 1, "bits": bits, "groupSize": group,
        "teacherScore": teacher_score, "quantizedStartScore": start_score, "target": args["target"],
        "tolerancePoints": tolerance, "temperature": temperature, "heldOutRows": len(held),
        "coresetRows": len(train), "coresetDigest": coreset_digest, "heldOutDigest": held_digest,
        "distill": {"method": "bounded-offline-kl-distillation", "stepsToTarget": distill_steps,
                    "curve": distill_log, "finalScore": distill_log[-1]["heldOutScore"] if distill_log else start_score},
        "qat": {"method": "straight-through-qat-ce", "stepsToTarget": qat_steps, "curve": qat_log,
                "finalScore": qat_log[-1]["heldOutScore"] if qat_log else start_score},
        "stepSchedules": schedules,
        "withinTolerance": distill_steps is not None,
        "fewerStepsThanQat": distill_steps is not None and (qat_steps is None or distill_steps < qat_steps),
    }
    if config.get("exportDir"):
        report["export"] = export_4bit(student, config["exportDir"], bits, group, tokenizer)
    signed = sign_report(report, str(config.get("signingSecret", "")))
    with open(config["out"], "w", encoding="utf-8") as handle:
        json.dump(signed, handle, indent=2)
    print(json.dumps({k: signed[k] for k in ("teacherScore", "quantizedStartScore", "target", "withinTolerance", "fewerStepsThanQat", "signature")}))
    return signed


def main(argv):
    command, config_path = argv[1], argv[2]
    with open(config_path, encoding="utf-8") as handle:
        config = json.load(handle)
    if command == "recover":
        recover(config)
    else:
        raise SystemExit("unknown command %r (expected recover)" % command)


if __name__ == "__main__":
    install_offline_guard()
    main(sys.argv)
