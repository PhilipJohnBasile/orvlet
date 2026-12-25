# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""One rank of a coordinated distributed gradient job (parity row 1563).

The rank speaks JSON lines on stdio with the Orvlet distributed training coordinator
(specs/train-distributed-orchestration-row-1563.md). It computes real MLX gradients for its
data shard, never applies an update on its own, and applies only the reduced gradient the
coordinator sends. It does not call mx.distributed: synchronization, leases and checkpoints are
owned by the coordinator, so any transport that can run this script over stdio can host a rank.

`--describe` prints the model and data revisions this host computes; `--reference` runs the equivalent single-rank, full-batch job without a coordinator and prints
its per-step gradients and final parameters as JSON for comparison.
"""

import base64
import hashlib
import json
import os
import sys
import time

import numpy as np
import mlx.core as mx

PROTOCOL_STDOUT = sys.stdout
# Library output (mlx-lm progress, warnings) must never mix with the JSON event stream.
sys.stdout = sys.stderr
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

mx.set_default_device(mx.cpu)

FEATURES = 4
HIDDEN = 16
SAMPLES = 64
PARAM_COUNT = FEATURES * HIDDEN + HIDDEN + HIDDEN + 1
PROTOCOL = 1


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def make_dataset(seed: int):
    rs = np.random.RandomState(seed)
    x = rs.randn(SAMPLES, FEATURES).astype(np.float32)
    w = rs.randn(FEATURES).astype(np.float32)
    y = (np.tanh(x @ w) + 0.05 * rs.randn(SAMPLES)).astype(np.float32)
    return x, y


def init_params(seed: int) -> np.ndarray:
    rs = np.random.RandomState(seed + 1)
    return (0.3 * rs.randn(PARAM_COUNT)).astype(np.float32)


def dataset_revision(seed: int) -> str:
    x, y = make_dataset(seed)
    return sha256(x.tobytes() + y.tobytes())


def model_revision(seed: int) -> str:
    return sha256(b"orvlet-tiny-mlp-v1" + init_params(seed).tobytes())


def shard_indices(rank: int, world: int):
    return np.arange(SAMPLES)[rank::world]


def loss_fn(flat, x, y):
    i = 0
    w1 = flat[i : i + FEATURES * HIDDEN].reshape(FEATURES, HIDDEN)
    i += FEATURES * HIDDEN
    b1 = flat[i : i + HIDDEN]
    i += HIDDEN
    w2 = flat[i : i + HIDDEN]
    i += HIDDEN
    b2 = flat[i]
    h = mx.tanh(x @ w1 + b1)
    pred = h @ w2 + b2
    return mx.mean((pred - y) ** 2)


_value_and_grad = mx.value_and_grad(loss_fn)


def gradient(params: np.ndarray, x: np.ndarray, y: np.ndarray):
    loss, grad = _value_and_grad(mx.array(params), mx.array(x), mx.array(y))
    mx.eval(loss, grad)
    return float(loss.item()), np.array(grad, dtype=np.float32)


def b64(array: np.ndarray) -> str:
    return base64.b64encode(np.ascontiguousarray(array, dtype="<f4").tobytes()).decode("ascii")


def unb64(text: str) -> np.ndarray:
    return np.frombuffer(base64.b64decode(text), dtype="<f4").astype(np.float32)


def params_digest(params: np.ndarray) -> str:
    return sha256(np.ascontiguousarray(params, dtype="<f4").tobytes())


def reference(seed: int, steps: int, lr: float) -> dict:
    x, y = make_dataset(seed)
    params = init_params(seed)
    grads = []
    losses = []
    for _ in range(steps):
        loss, grad = gradient(params, x, y)
        grads.append(b64(grad))
        losses.append(loss)
        params = (params - np.float32(lr) * grad).astype(np.float32)
    return {
        "modelRevision": model_revision(seed),
        "dataRevision": dataset_revision(seed),
        "initialParamsDigest": params_digest(init_params(seed)),
        "gradients": grads,
        "losses": losses,
        "finalParams": b64(params),
        "finalParamsDigest": params_digest(params),
    }


class SelfCheckBackend:
    """The in-repo synthetic regression MLP (`workload.kind == "selfcheck"`)."""

    def setup(self, seed: int, rank: int, world: int, workload: dict) -> dict:
        mx.set_default_device(mx.cpu)
        x, y = make_dataset(seed)
        idx = shard_indices(rank, world)
        self.x, self.y = x[idx], y[idx]
        self.params = init_params(seed)
        return {
            "modelRevision": model_revision(seed),
            "dataRevision": dataset_revision(seed),
            "shardSamples": int(len(idx)),
            "params": self.params,
        }

    def gradient(self, params: np.ndarray):
        loss, grad = gradient(params, self.x, self.y)
        return loss, grad, int(len(self.y))


def make_backend(workload: dict):
    kind = (workload or {}).get("kind", "selfcheck")
    if kind == "selfcheck":
        return SelfCheckBackend()
    if kind == "sft-lora":
        from orvlet_distributed_sft_row1563 import SftLoraBackend

        return SftLoraBackend()
    raise ValueError("unknown workload " + str(kind))


class Rank:
    def __init__(self):
        self.epoch = -1
        self.token = None
        self.rank = None
        self.world = None
        self.seed = None
        self.lr = None
        self.params = None
        self.step = 0
        self.backend = None
        self.applied = {}
        self.fault = {}
        try:
            self.fault = json.loads(os.environ.get("ORVLET_RANK_TEST_FAULT", "{}"))
        except ValueError:
            self.fault = {}

    def emit(self, payload: dict):
        payload.setdefault("token", self.token)
        payload.setdefault("rank", self.rank)
        PROTOCOL_STDOUT.write(json.dumps(payload, separators=(",", ":")) + "\n")
        PROTOCOL_STDOUT.flush()

    def reject(self, op: str, reason: str):
        self.emit({"event": "rejected", "op": op, "reason": reason, "epoch": self.epoch})

    def handle(self, msg: dict):
        op = msg.get("op")
        if op == "init":
            epoch = int(msg["epoch"])
            if epoch < self.epoch:
                return self.reject(op, "stale_epoch")
            self.epoch = epoch
            self.token = msg["token"]
            self.rank = int(msg["rank"])
            self.world = int(msg["worldSize"])
            self.lr = float(msg["learningRate"])
            self.seed = int(msg["seed"]) + int(self.fault.get("seedOffset", 0))
            try:
                self.backend = make_backend(msg.get("workload") or {"kind": "selfcheck"})
                info = self.backend.setup(self.seed, self.rank, self.world, msg.get("workload") or {"kind": "selfcheck"})
            except Exception as error:  # reported as a rejection; the coordinator fails the job
                self.reject(op, ("setup_failed:%s: %s" % (type(error).__name__, error))[:240])
                self.token = None
                return
            self.params = info["params"]
            self.step = 0
            return self.emit(
                {
                    "event": "ready",
                    "protocol": PROTOCOL,
                    "epoch": self.epoch,
                    "modelRevision": info["modelRevision"],
                    "dataRevision": info["dataRevision"],
                    "shardSamples": info["shardSamples"],
                    "paramsDigest": params_digest(self.params),
                    "step": self.step,
                }
            )
        if self.token is None:
            return self.reject(op, "not_initialized")
        if msg.get("token") != self.token or int(msg.get("epoch", -1)) != self.epoch:
            return self.reject(op, "stale_lease")
        if op == "ping":
            return self.emit({"event": "pong", "epoch": self.epoch})
        if op == "compute":
            step = int(msg["step"])
            if step != self.step:
                return self.reject(op, f"step_mismatch:{self.step}")
            loss, grad, count = self.backend.gradient(self.params)
            if self.fault.get("exitAtStep") == step and self.epoch == 1:
                os._exit(17)
            delay = self.fault.get("holdGradientMs")
            if delay and self.fault.get("holdAtStep") == step and self.epoch == 1:
                time.sleep(float(delay) / 1000.0)
            if self.fault.get("corruptGradientAtStep") == step and self.epoch == 1:
                grad = grad + np.float32(1.0)
            return self.emit(
                {
                    "event": "gradient",
                    "epoch": self.epoch,
                    "step": step,
                    "sampleCount": int(count),
                    "loss": loss,
                    "gradient": b64(grad),
                    "gradientDigest": params_digest(grad),
                }
            )
        if op == "apply":
            step = int(msg["step"])
            grad = unb64(msg["gradient"])
            if params_digest(grad) != msg.get("gradientDigest"):
                return self.reject(op, "gradient_digest_mismatch")
            if step in self.applied:
                # An update is applied at most once; a repeat only repeats the acknowledgement.
                return self.emit({"event": "applied", "epoch": self.epoch, "step": step, "paramsDigest": self.applied[step], "duplicate": True})
            if step != self.step:
                return self.reject(op, f"step_mismatch:{self.step}")
            self.params = (self.params - np.float32(self.lr) * grad).astype(np.float32)
            self.step = step + 1
            self.applied[step] = params_digest(self.params)
            return self.emit({"event": "applied", "epoch": self.epoch, "step": step, "paramsDigest": self.applied[step], "duplicate": False})
        if op == "checkpoint":
            path = msg["path"]
            tmp = path + ".tmp"
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(tmp, "wb") as handle:
                np.savez(handle, params=self.params, step=np.int64(self.step))
            os.replace(tmp, path)
            with open(path, "rb") as handle:
                file_digest = sha256(handle.read())
            return self.emit(
                {
                    "event": "checkpoint",
                    "epoch": self.epoch,
                    "step": self.step,
                    "paramsDigest": params_digest(self.params),
                    "fileDigest": file_digest,
                    "path": path,
                }
            )
        if op == "load":
            path = msg["path"]
            with open(path, "rb") as handle:
                raw = handle.read()
            if sha256(raw) != msg.get("fileDigest"):
                return self.reject(op, "checkpoint_digest_mismatch")
            loaded = np.load(path)
            self.params = loaded["params"].astype(np.float32)
            self.step = int(loaded["step"])
            self.applied = {}
            return self.emit({"event": "loaded", "epoch": self.epoch, "step": self.step, "paramsDigest": params_digest(self.params)})
        if op == "final":
            return self.emit({"event": "final", "epoch": self.epoch, "step": self.step, "params": b64(self.params), "paramsDigest": params_digest(self.params)})
        if op == "stop":
            raise SystemExit(0)
        return self.reject(str(op), "unknown_op")


def describe(args: dict) -> dict:
    """The model and data revisions this host computes for a workload, without loading a model."""
    workload = args.get("workload") or {"kind": "selfcheck"}
    if workload.get("kind") == "sft-lora":
        from orvlet_distributed_sft_row1563 import data_revision as sft_data_revision
        from orvlet_distributed_sft_row1563 import model_revision as sft_model_revision

        return {"modelRevision": sft_model_revision(workload["modelPath"]), "dataRevision": sft_data_revision(workload["dataPath"])}
    seed = int(args["seed"])
    return {"modelRevision": model_revision(seed), "dataRevision": dataset_revision(seed)}


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--describe":
        PROTOCOL_STDOUT.write(json.dumps(describe(json.loads(sys.argv[2])), separators=(",", ":")) + "\n")
        return
    if len(sys.argv) > 1 and sys.argv[1] == "--reference":
        args = json.loads(sys.argv[2])
        if (args.get("workload") or {}).get("kind") == "sft-lora":
            from orvlet_distributed_sft_row1563 import reference as sft_reference

            PROTOCOL_STDOUT.write(json.dumps(sft_reference(args), separators=(",", ":")) + "\n")
            return
        PROTOCOL_STDOUT.write(json.dumps(reference(int(args["seed"]), int(args["steps"]), float(args["learningRate"])), separators=(",", ":")) + "\n")
        return
    rank = Rank()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            sys.stderr.write("invalid json line ignored\n")
            continue
        rank.handle(msg)


if __name__ == "__main__":
    main()
