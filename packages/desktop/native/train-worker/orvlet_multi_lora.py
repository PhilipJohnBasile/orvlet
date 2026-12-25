# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Several compatible LoRA jobs on one base model trained in one batch (specs/model-studio-multi-lora-row2812.md).

The base weights are loaded once and every step runs ONE forward pass over the concatenated batches of all active
jobs. Each wrapped linear layer adds, for the rows of job j only, ``scale * (x_j @ a_j) @ b_j`` with that job's own
factors. The base is frozen, so the jobs' gradients are disjoint and each job's update equals what it would get
training alone: every job has its own data order (own seeded generator), its own Adam state and learning rate, its own
LoRA initialisation (seeded from the job seed and the module index, independent of how many jobs share the batch), and
its own adapter files in the standard mlx-lm layout. A job is cancelled by name without disturbing the others (its
adapter is saved at that step). Jobs must share rank, scale, layers, batch size and sequence length; iterations, data,
learning rate and seed may differ.
"""
import json
import math
import sys
import threading
import time
import types
from pathlib import Path

import numpy as np

COMPATIBLE = ("rank", "scale", "numLayers", "batchSize", "maxSequenceLength")


def compatibility_problem(jobs):
    first = jobs[0]["hyperparameters"]
    for job in jobs[1:]:
        for key in COMPATIBLE:
            if job["hyperparameters"][key] != first[key]:
                return "Jobs %s and %s differ in %s (%s vs %s); only jobs with the same %s can train together." % (jobs[0]["id"], job["id"], key, first[key], job["hyperparameters"][key], ", ".join(COMPATIBLE))
    return None


def _make_module_class():
    import mlx.core as mx
    import mlx.nn as nn

    class MultiLoRALinear(nn.Module):
        def __init__(self, linear, count, in_dims, out_dims, rank, scale, seeds, module_index):
            super().__init__()
            self.linear = linear
            self.scale = scale
            self.count = count
            self.slots = list(range(count))
            bound = 1.0 / math.sqrt(in_dims)
            for j in range(count):
                key = mx.random.key(int(seeds[j]) * 100003 + module_index)
                setattr(self, "a%d" % j, mx.random.uniform(low=-bound, high=bound, shape=(in_dims, rank), key=key))
                setattr(self, "b%d" % j, mx.zeros((rank, out_dims)))

        def __call__(self, x):
            y = self.linear(x)
            rows = x.shape[0] // len(self.slots)
            parts = []
            for position, j in enumerate(self.slots):
                xj = x[position * rows : (position + 1) * rows]
                parts.append((xj @ getattr(self, "a%d" % j)) @ getattr(self, "b%d" % j))
            return y + (self.scale * mx.concatenate(parts, axis=0)).astype(y.dtype)

    return MultiLoRALinear


def _batches(dataset, batch_size, max_length, rng):
    """mlx-lm's batching (sorted by length, shuffled batch order) with this job's own random generator."""
    order = sorted(range(len(dataset)), key=lambda index: dataset.itemlen(index))
    groups = [order[i : i + batch_size] for i in range(0, len(order) - batch_size + 1, batch_size)]
    while True:
        for position in rng.permutation(len(groups)):
            items = [dataset[index] for index in groups[position]]
            tokens, offsets = zip(*items)
            yield [list(t[:max_length]) for t in tokens], list(offsets)


def _pad(batches, offsets_list, width):
    arr = np.zeros((sum(len(b) for b in batches), width), np.int32)
    meta = []
    row = 0
    for tokens, offsets in zip(batches, offsets_list):
        for t, o in zip(tokens, offsets):
            arr[row, : len(t)] = t
            meta.append((o, len(t)))
            row += 1
    return arr, meta


class Multi:
    def __init__(self, model, tokenizer, jobs, modules, names, num_layers):
        self.model, self.tokenizer, self.jobs, self.modules, self.names, self.num_layers = model, tokenizer, jobs, modules, names, num_layers

    def set_slots(self, slots):
        for module in self.modules:
            module.slots = list(slots)

    def loss(self, arr, meta, rows_per_job, slots):
        import mlx.core as mx
        import mlx.nn as nn

        inputs, targets = mx.array(arr[:, :-1]), mx.array(arr[:, 1:])
        logits = self.model(inputs)
        steps = mx.arange(1, targets.shape[1] + 1)
        offsets = mx.array([m[0] for m in meta])[:, None]
        lengths = mx.array([m[1] for m in meta])[:, None]
        mask = mx.logical_and(steps >= offsets, steps <= lengths)
        ce = (nn.losses.cross_entropy(logits, targets) * mask).astype(mx.float32)
        per_job = []
        for position in range(len(slots)):
            lo, hi = position * rows_per_job, (position + 1) * rows_per_job
            per_job.append(ce[lo:hi].sum() / mx.maximum(mask[lo:hi].sum(), 1))
        return mx.stack(per_job).sum(), mx.stack(per_job)


def train_jobs(config, jobs, emit, control, quiet=False):
    import mlx.core as mx
    import mlx.nn as nn
    from mlx.utils import tree_flatten
    from mlx_lm.lora import CONFIG_DEFAULTS
    from mlx_lm.tuner.datasets import CacheDataset, load_local_dataset
    from mlx_lm.tuner.utils import linear_to_lora_layers
    from mlx_lm.utils import load

    started = time.monotonic()
    model, tokenizer = load(config["modelPath"])
    model.freeze()
    h0 = jobs[0]["hyperparameters"]
    linear_to_lora_layers(model, int(h0["numLayers"]), {"rank": int(h0["rank"]), "scale": float(h0["scale"]), "dropout": 0.0})
    cls = _make_module_class()
    count = len(jobs)
    swaps, names = [], []
    for index, (name, module) in enumerate(model.named_modules()):
        if hasattr(module, "lora_a") and hasattr(module, "lora_b") and hasattr(module, "linear"):
            swaps.append((name, module))
    modules = []
    updates = []
    for index, (name, module) in enumerate(swaps):
        multi = cls(module.linear, count, module.lora_a.shape[0], module.lora_b.shape[1], int(h0["rank"]), float(h0["scale"]), [job["hyperparameters"]["seed"] for job in jobs], index)
        updates.append((name, multi))
        modules.append(multi)
        names.append(name)
    from mlx.utils import tree_unflatten

    model.update_modules(tree_unflatten(updates))
    model.freeze()
    for multi in modules:
        multi.unfreeze(keys=["a%d" % j for j in range(count)] + ["b%d" % j for j in range(count)], recurse=False)
    mx.eval(model.parameters())
    multi_state = Multi(model, tokenizer, jobs, modules, names, int(h0["numLayers"]))
    args = dict(CONFIG_DEFAULTS)

    data = []
    for job in jobs:
        a = dict(args)
        a["mask_prompt"] = bool(job["hyperparameters"].get("maskPrompt", False))
        train, valid, _ = load_local_dataset(Path(job["dataDirectory"]), tokenizer, types.SimpleNamespace(**a))
        data.append({"train": CacheDataset(train), "valid": CacheDataset(valid) if len(valid) else None})
    batch_size = int(h0["batchSize"])
    max_length = int(h0["maxSequenceLength"])
    generators = [_batches(data[j]["train"], batch_size, max_length, np.random.RandomState(int(jobs[j]["hyperparameters"]["seed"]))) for j in range(count)]

    state = [{"m": {}, "v": {}, "t": 0, "iteration": 0, "state": "running", "loss": None, "lr": float(job["hyperparameters"]["learningRate"])} for job in jobs]
    value_and_grad = nn.value_and_grad(model, lambda arr, meta, rows, slots: multi_state.loss(arr, meta, rows, slots))
    if not quiet:
        emit("multiStarted", jobs=[job["id"] for job in jobs], loadSeconds=round(time.monotonic() - started, 2), sharedModules=len(modules))

    def stopped(j):
        return control.is_stopped(jobs[j]["id"])

    def save(j):
        directory = Path(jobs[j]["adapterDirectory"])
        directory.mkdir(parents=True, exist_ok=True)
        weights = {}
        for name, module in zip(names, modules):
            weights[name + ".lora_a"] = getattr(module, "a%d" % j)
            weights[name + ".lora_b"] = getattr(module, "b%d" % j)
        temporary = directory / ".partial-adapters.safetensors"
        mx.save_safetensors(str(temporary), weights)
        temporary.replace(directory / "adapters.safetensors")
        (directory / "adapter_config.json").write_text(json.dumps({"fine_tune_type": "lora", "num_layers": multi_state.num_layers, "lora_parameters": {"rank": int(h0["rank"]), "scale": float(h0["scale"]), "dropout": 0.0}}))

    def adam(j, grads_flat):
        s = state[j]
        s["t"] += 1
        lr = s["lr"]
        for key, g in grads_flat.items():
            m = s["m"].get(key)
            v = s["v"].get(key)
            m = g * 0.1 if m is None else 0.9 * m + 0.1 * g
            v = (g * g) * 0.001 if v is None else 0.999 * v + 0.001 * (g * g)
            s["m"][key], s["v"][key] = m, v
            yield key, lr * m / (mx.sqrt(v) + 1e-8)

    active = list(range(count))
    while active:
        for j in list(active):
            if stopped(j):
                state[j]["state"] = "stopped"
                save(j)
                active.remove(j)
            elif state[j]["iteration"] >= int(jobs[j]["hyperparameters"]["iterations"]):
                state[j]["state"] = "completed"
                save(j)
                active.remove(j)
        if not active:
            break
        pulled = [next(generators[j]) for j in active]
        width = max(max(len(t) for t in tokens) for tokens, _ in pulled)
        width = min(max_length, 1 + 32 * ((width + 31) // 32))
        arr, meta = _pad([p[0] for p in pulled], [p[1] for p in pulled], width)
        multi_state.set_slots(active)
        (total, per_job), grads = value_and_grad(arr, meta, batch_size, list(active))
        flat = dict(tree_flatten(grads))
        new_params = {}
        for position, j in enumerate(active):
            mine = {key: g for key, g in flat.items() if key.endswith(".a%d" % j) or key.endswith(".b%d" % j)}
            for key, delta in adam(j, mine):
                new_params[key] = delta
        current = dict(tree_flatten(model.trainable_parameters()))
        model.update(tree_unflatten([(key, current[key] - delta) for key, delta in new_params.items()]))
        mx.eval(model.parameters(), per_job)
        for position, j in enumerate(active):
            state[j]["iteration"] += 1
            state[j]["loss"] = float(per_job[position].item())
            if not quiet:
                # Row 2434: every job's own loss curve. At most ~200 points per job, so a long run
                # keeps a readable curve without flooding the control channel.
                stride = max(1, int(jobs[j]["hyperparameters"]["iterations"]) // 200)
                if state[j]["iteration"] % stride == 0 or state[j]["iteration"] >= int(jobs[j]["hyperparameters"]["iterations"]):
                    emit("multiProgress", job=jobs[j]["id"], iteration=state[j]["iteration"], trainLoss=state[j]["loss"])

    # Held-out loss per job: one slot at a time.
    results = []
    for j, job in enumerate(jobs):
        valid_loss = None
        valid = data[j]["valid"]
        if valid is not None and len(valid) >= batch_size:
            multi_state.set_slots([j])
            total_loss, total_tokens = 0.0, 0
            order = sorted(range(len(valid)), key=lambda index: valid.itemlen(index))
            for i in range(0, len(order) - batch_size + 1, batch_size):
                items = [valid[index] for index in order[i : i + batch_size]]
                tokens, offsets = zip(*items)
                width = min(max_length, 1 + 32 * ((max(len(t) for t in tokens) + 31) // 32))
                arr, meta = _pad([[list(t[:max_length]) for t in tokens]], [list(offsets)], width)
                _, per = multi_state.loss(arr, meta, batch_size, [j])
                tokens_in = sum(max(0, m[1] - m[0] + 1) for m in meta)
                total_loss += float(per[0].item()) * tokens_in
                total_tokens += tokens_in
            valid_loss = total_loss / max(1, total_tokens)
        results.append({"id": job["id"], "state": state[j]["state"], "iterations": state[j]["iteration"], "finalTrainLoss": state[j]["loss"], "finalValidLoss": valid_loss, "adapterDirectory": job["adapterDirectory"]})
    return {"jobs": results, "seconds": round(time.monotonic() - started, 2), "sharedModules": len(modules)}


def _solo_check(config, jobs, together, emit, control):
    """Runs every job alone through the same trainer and compares its adapter and held-out loss with the batch's."""
    import tempfile

    import mlx.core as mx

    checks = []
    for job, batch_result in zip(jobs, together["jobs"]):
        if batch_result["state"] != "completed":
            continue
        with tempfile.TemporaryDirectory(prefix="solo-") as scratch:
            alone = train_jobs(config, [{**job, "adapterDirectory": scratch}], emit, control, quiet=True)["jobs"][0]
            a = mx.load(str(Path(job["adapterDirectory"]) / "adapters.safetensors"))
            b = mx.load(str(Path(scratch) / "adapters.safetensors"))
            worst = max(float(mx.abs(a[k] - b[k]).max()) for k in a)
            largest = max(float(mx.abs(b[k]).max()) for k in b)
        loss_batch, loss_alone = batch_result["finalValidLoss"], alone["finalValidLoss"]
        checks.append({"id": job["id"], "maxRelativeWeightDifference": worst / max(largest, 1e-12), "validLossBatch": loss_batch, "validLossSolo": loss_alone,
                       "relativeValidLossDifference": (abs(loss_batch - loss_alone) / abs(loss_alone)) if loss_batch is not None and loss_alone else None})
    return checks


WEIGHT_TOLERANCE = 1e-3
LOSS_TOLERANCE = 0.01


def run(config_path, emit, control):
    config = json.loads(Path(config_path).read_text(encoding="utf-8"))
    jobs = config["jobs"]
    problem = compatibility_problem(jobs)
    if problem:
        emit("error", message=problem)
        return 3
    result = train_jobs(config, jobs, emit, control)
    if config.get("soloCheck"):
        checks = _solo_check(config, jobs, result, emit, control)
        result["solo"] = {"checks": checks, "weightTolerance": WEIGHT_TOLERANCE, "lossTolerance": LOSS_TOLERANCE,
                          "ok": bool(checks) and all(c["maxRelativeWeightDifference"] <= WEIGHT_TOLERANCE and (c["relativeValidLossDifference"] is None or c["relativeValidLossDifference"] <= LOSS_TOLERANCE) for c in checks)}
    emit("multiResult", result=result)
    return 0


class Control:
    """stdin lines: `stop <job id>` cancels one job; `stop` cancels all."""

    def __init__(self):
        self.all = False
        self.ids = set()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in sys.stdin:
            word = line.strip().split(None, 1)
            if not word:
                continue
            if word[0].lower() == "stop":
                if len(word) == 2:
                    self.ids.add(word[1])
                else:
                    self.all = True
        # End of input: the caller is gone; stop everything and save.
        self.all = True

    def is_stopped(self, job_id):
        return self.all or job_id in self.ids
