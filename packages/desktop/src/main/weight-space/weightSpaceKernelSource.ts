// The Python kernel that runs only when a person presses Run kernel in IMPROVE mode (ledger row
// 3016). It is written to a temporary directory and run with the local python3: no training, no
// gradients, no network. Every forward pass spends one unit of the visible budget.
/* oxlint-disable max-lines -- one self-contained Python kernel; splitting the string would hide its order. */
export const WEIGHT_SPACE_KERNEL_SOURCE = `#!/usr/bin/env python3
"""Bounded Weight-Space Programming kernel for the Orvlet desktop workspace (ledger row 3016).

No training, no gradients, no network. The kernel reads a local .safetensors file, lets the user
inspect and edit weight tensors, and counts every forward pass against a fixed budget. The desktop
Main writes this file to a temporary directory and runs it with the user's Python 3 + numpy.
"""
from __future__ import annotations

import io
import json
import math
import mmap
import re
import struct
import sys
import traceback

import numpy as np


DTYPE_SIZE = {"F32": 4, "F16": 2, "BF16": 2, "F64": 8, "I64": 8, "I32": 4, "I16": 2, "U8": 1}
NP_DTYPE = {"F32": "<f4", "F16": "<f2", "F64": "<f8", "I64": "<i8", "I32": "<i4", "I16": "<i2", "U8": "u1"}


class BudgetExceeded(RuntimeError):
    pass


class WeightFile:
    def __init__(self, path: str):
        self.path = path
        self.handle = open(path, "rb")
        header_bytes = self.handle.read(8)
        if len(header_bytes) != 8:
            raise ValueError("The safetensors header is missing.")
        length = struct.unpack("<Q", header_bytes)[0]
        self.raw = json.loads(self.handle.read(length))
        self.data_start = 8 + length
        self.metadata = self.raw.pop("__metadata__", None) or {}
        self.tensors = self.raw
        self.handle.close()
        self._memory = None
        self._cache: dict[str, np.ndarray] = {}
        self._edits: list[dict] = []

    def _map(self):
        if self._memory is None:
            handle = open(self.path, "rb")
            self._memory = mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ)
            handle.close()
        return self._memory

    def names(self):
        return list(self.tensors.keys())

    def entry(self, name: str):
        if name not in self.tensors:
            raise KeyError(f"{name} is not a tensor in this file.")
        return self.tensors[name]

    def read(self, name: str):
        if name in self._cache:
            return self._cache[name]
        entry = self.entry(name)
        dtype = entry["dtype"]
        start, end = entry["data_offsets"]
        raw = self._map()[self.data_start + start : self.data_start + end]
        if dtype == "BF16":
            bits = np.frombuffer(raw, dtype="<u2").astype(np.uint32) << 16
            values = bits.view(np.float32).astype(np.float32)
        else:
            values = np.frombuffer(raw, dtype=NP_DTYPE[dtype]).astype(np.float32)
        values = values.reshape([int(size) for size in entry["shape"]])
        self._cache[name] = values
        return values

    def _axis(self, entry, axis):
        shape = [int(size) for size in entry["shape"]]
        if len(shape) == 1:
            if axis == "rows":
                raise ValueError("A one-dimensional tensor has columns only.")
            return shape[0]
        return shape[0] if axis == "rows" else shape[-1]

    def edit(self, name, op, axis, first, last, factor):
        entry = self.entry(name)
        length = self._axis(entry, axis)
        if not (0 <= first < last <= length):
            raise ValueError(f"Choose a range inside 0 to {length} for {name}.")
        values = self.read(name)
        if axis == "rows" or values.ndim == 1:
            target = values[first:last] if values.ndim == 1 else values[first:last, :]
            if values.ndim == 1:
                target = values[first:last]
        else:
            target = values[:, first:last]
        if op == "zero":
            target[...] = 0
        else:
            target *= np.float32(factor)
        self._cache[name] = values
        edit = {"tensor": name, "op": op, "axis": axis, "from": int(first), "to": int(last), "factor": float(factor)}
        self._edits.append(edit)
        return edit

    def scale_columns(self, name, first, last, factor=0.0):
        return self.edit(name, "scale", "columns", first, last, factor)

    def zero_columns(self, name, first, last):
        return self.edit(name, "zero", "columns", first, last, 1.0)

    def scale_rows(self, name, first, last, factor=0.0):
        return self.edit(name, "scale", "rows", first, last, factor)

    def zero_rows(self, name, first, last):
        return self.edit(name, "zero", "rows", first, last, 1.0)

    def edits(self):
        return list(self._edits)


class Llama:
    def __init__(self, weights: WeightFile, config: dict, counter):
        self.w = weights
        self.counter = counter
        self.hidden = int(config["hidden_size"])
        self.layers = int(config["num_hidden_layers"])
        self.heads = int(config["num_attention_heads"])
        self.kv_heads = int(config.get("num_key_value_heads", self.heads))
        self.head_dim = int(config.get("head_dim", self.hidden // self.heads))
        self.intermediate = int(config["intermediate_size"])
        self.eps = float(config.get("rms_norm_eps", 1e-5))
        self.theta = float(config.get("rope_theta", 10000.0))
        self.vocab = int(config["vocab_size"])
        self.embed = weights.read("model.embed_tokens.weight")
        self.lm_head = weights.read("lm_head.weight") if "lm_head.weight" in weights.tensors else None
        self.norm = weights.read("model.norm.weight")
        self.inv_freq = 1.0 / (self.theta ** (np.arange(0, self.head_dim, 2, dtype=np.float64) / self.head_dim))

    def _norm(self, x, weight):
        return (x / np.sqrt(np.mean(x * x, axis=-1, keepdims=True) + self.eps)) * weight

    def _rope(self, x, positions):
        half = self.head_dim // 2
        freqs = np.outer(positions, self.inv_freq[:half])
        emb = np.concatenate([freqs, freqs], axis=-1)
        cos = np.cos(emb)[:, None, :]
        sin = np.sin(emb)[:, None, :]
        rotated = np.concatenate([-x[..., half:], x[..., :half]], axis=-1)
        return x * cos + rotated * sin

    def forward(self, ids):
        tokens = [int(token) for token in ids]
        if not tokens:
            raise ValueError("Give the forward pass at least one token id.")
        if len(tokens) > 2048:
            raise ValueError("Keep the prompt at 2,048 tokens or fewer.")
        self.counter.spend()
        x = self.embed[np.asarray(tokens, dtype=np.int64)].astype(np.float32)
        positions = np.arange(len(tokens), dtype=np.float64)
        mask = np.triu(np.ones((len(tokens), len(tokens)), dtype=bool), k=1)
        for layer in range(self.layers):
            prefix = f"model.layers.{layer}."
            h = self._norm(x, self.w.read(prefix + "input_layernorm.weight"))
            q = h @ self.w.read(prefix + "self_attn.q_proj.weight").T
            k = h @ self.w.read(prefix + "self_attn.k_proj.weight").T
            v = h @ self.w.read(prefix + "self_attn.v_proj.weight").T
            q = q.reshape(len(tokens), self.heads, self.head_dim)
            k = k.reshape(len(tokens), self.kv_heads, self.head_dim)
            v = v.reshape(len(tokens), self.kv_heads, self.head_dim)
            q = self._rope(q, positions)
            k = self._rope(k, positions)
            group = self.heads // self.kv_heads
            if group > 1:
                k = np.repeat(k, group, axis=1)
                v = np.repeat(v, group, axis=1)
            scores = np.einsum("thd,shd->hts", q, k) / math.sqrt(self.head_dim)
            scores = np.where(mask[None, :, :], -np.inf, scores)
            scores = scores - np.max(scores, axis=-1, keepdims=True)
            weights = np.exp(scores)
            weights = weights / np.sum(weights, axis=-1, keepdims=True)
            attention = np.einsum("hts,shd->thd", weights, v).reshape(len(tokens), self.heads * self.head_dim)
            x = x + attention @ self.w.read(prefix + "self_attn.o_proj.weight").T
            h = self._norm(x, self.w.read(prefix + "post_attention_layernorm.weight"))
            gate = h @ self.w.read(prefix + "mlp.gate_proj.weight").T
            up = h @ self.w.read(prefix + "mlp.up_proj.weight").T
            gate = gate / (1.0 + np.exp(-gate))
            x = x + (gate * up) @ self.w.read(prefix + "mlp.down_proj.weight").T
        x = self._norm(x, self.norm)
        head = self.lm_head if self.lm_head is not None else self.embed
        return (x[-1] @ head.T).astype(np.float32)


class Counter:
    def __init__(self, maximum):
        self.maximum = int(maximum)
        self.used = 0

    def spend(self):
        if self.used >= self.maximum:
            raise BudgetExceeded(f"The forward-pass budget of {self.maximum} is used up.")
        self.used += 1


def softmax_rows(logits):
    values = np.asarray(logits, dtype=np.float64)
    values = values - np.max(values)
    exp = np.exp(values)
    return exp / np.sum(exp)


def top_tokens(logits, k=5):
    probabilities = softmax_rows(logits)
    order = np.argsort(probabilities)[-int(k):][::-1]
    return [{"id": int(index), "probability": float(probabilities[index])} for index in order]


BYTES_TO_UNICODE = None


def _bytes_to_unicode():
    global BYTES_TO_UNICODE
    if BYTES_TO_UNICODE is not None:
        return BYTES_TO_UNICODE
    bs = list(range(ord("!"), ord("~") + 1)) + list(range(ord("¡"), ord("¬") + 1)) + list(range(ord("®"), ord("ÿ") + 1))
    cs = bs[:]
    n = 0
    for byte in range(256):
        if byte not in bs:
            bs.append(byte)
            cs.append(256 + n)
            n += 1
    BYTES_TO_UNICODE = {byte: chr(code) for byte, code in zip(bs, cs)}
    return BYTES_TO_UNICODE


class Tokenizer:
    PATTERN = re.compile(
        r"<\\|[a-z_]+\\|>|'s|'t|'re|'ve|'m|'ll|'d| ?[^\\W\\d_]+| ?\\d+| ?[^\\s\\w]+|\\s+(?!\\S)|\\s+",
        re.UNICODE,
    )

    def __init__(self, path):
        data = json.load(open(path, encoding="utf-8"))
        self.vocab = data["model"]["vocab"]
        self.ids = {token: int(index) for token, index in self.vocab.items()}
        self.ranks = {}
        for rank, merge in enumerate(data["model"]["merges"]):
            pair = merge.split(" ") if isinstance(merge, str) else merge
            self.ranks[tuple(pair)] = rank
        self.added = {item["content"]: int(item["id"]) for item in data.get("added_tokens", [])}
        self.specials = sorted(self.added, key=len, reverse=True)
        self.byte_encoder = _bytes_to_unicode()

    def _bpe(self, token):
        word = list(token)
        if len(word) <= 1:
            return word
        while True:
            best = None
            best_rank = None
            for at in range(len(word) - 1):
                rank = self.ranks.get((word[at], word[at + 1]))
                if rank is not None and (best_rank is None or rank < best_rank):
                    best, best_rank = at, rank
            if best is None:
                return word
            word[best : best + 2] = [word[best] + word[best + 1]]

    def _piece(self, text):
        ids = []
        for token in self._split_digits(text):
            encoded = "".join(self.byte_encoder[byte] for byte in token.encode("utf-8"))
            for part in self._bpe(encoded):
                if part in self.ids:
                    ids.append(self.ids[part])
                else:
                    ids.extend(self.ids[char] for char in part if char in self.ids)
        return ids

    def _split_digits(self, text):
        pieces = []
        current = ""
        for char in text:
            if char.isdigit():
                if current:
                    pieces.append(current)
                    current = ""
                pieces.append(char)
            else:
                current += char
        if current:
            pieces.append(current)
        return pieces

    def encode(self, text):
        ids = []
        rest = text
        while rest:
            found = None
            for special in self.specials:
                at = rest.find(special)
                if at >= 0 and (found is None or at < found[0]):
                    found = (at, special)
            if found is None:
                for piece in self.PATTERN.findall(rest):
                    ids.extend(self._piece(piece))
                break
            at, special = found
            for piece in self.PATTERN.findall(rest[:at]):
                ids.extend(self._piece(piece))
            ids.append(self.added[special])
            rest = rest[at + len(special) :]
        return ids

    def decode(self, ids):
        reverse = {int(index): token for token, index in self.ids.items()}
        text = "".join(reverse.get(int(token), "") for token in ids)
        output = bytearray()
        inverse = {char: byte for byte, char in _bytes_to_unicode().items()}
        for char in text:
            byte = inverse.get(char)
            if byte is None:
                continue
            output.append(byte)
        return output.decode("utf-8", errors="replace")


class Session:
    def __init__(self, request):
        self.request = request
        self.weights = WeightFile(request["source"])
        self.counter = Counter(request["maxForwardPasses"])
        self.model = None
        self.tokenizer = None
        config_path = request.get("config")
        if config_path:
            config = json.load(open(config_path, encoding="utf-8"))
            if config.get("model_type") == "llama" and "model.embed_tokens.weight" in self.weights.tensors:
                self.model = Llama(self.weights, config, self.counter)
            tokenizer_path = request.get("tokenizer")
            if tokenizer_path:
                self.tokenizer = Tokenizer(tokenizer_path)

    def forward(self, ids):
        if self.model is None:
            raise ValueError("This file has no Llama forward pass; it is a weight-only inspection.")
        return self.model.forward(ids)

    def top(self, logits, k=5):
        rows = top_tokens(logits, k)
        for row in rows:
            row["token"] = self.tokenizer.decode([row["id"]]) if self.tokenizer else str(row["id"])
        return rows

    def encode(self, text):
        if self.tokenizer is None:
            raise ValueError("This model folder has no tokenizer.json.")
        return self.tokenizer.encode(text)

    def decode(self, ids):
        if self.tokenizer is None:
            raise ValueError("This model folder has no tokenizer.json.")
        return self.tokenizer.decode(ids)

    def names(self):
        return self.weights.names()

    def tensor(self, name):
        return self.weights.read(name)

    def edits(self):
        return self.weights.edits()

    def scale_columns(self, name, first, last, factor=0.0):
        return self.weights.scale_columns(name, first, last, factor)

    def zero_columns(self, name, first, last):
        return self.weights.zero_columns(name, first, last)

    def scale_rows(self, name, first, last, factor=0.0):
        return self.weights.scale_rows(name, first, last, factor)

    def zero_rows(self, name, first, last):
        return self.weights.zero_rows(name, first, last)


def run_kernel(request):
    session = Session(request)
    buffer = io.StringIO()
    real_stdout = sys.stdout
    sys.stdout = buffer
    error = None
    try:
        namespace = {"ws": session, "np": np}
        exec(compile(request["code"], "<weight-space-kernel>", "exec"), namespace)
    except BudgetExceeded as failure:
        error = str(failure)
    except Exception:  # a kernel error is reported, never hidden
        error = traceback.format_exc(limit=6)
    finally:
        sys.stdout = real_stdout
    return {
        "ok": error is None,
        "output": buffer.getvalue()[-20_000:],
        "error": error,
        "forwardPasses": session.counter.used,
        "maxForwardPasses": session.counter.maximum,
        "edits": session.weights.edits(),
    }


def run_probe(request):
    base = Session({**request, "source": request["source"], "maxForwardPasses": 2})
    edited = Session({**request, "source": request["edited"], "maxForwardPasses": 2})
    counter = Counter(4)
    base.counter = counter
    edited.counter = counter
    if base.model is not None:
        base.model.counter = counter
    if edited.model is not None:
        edited.model.counter = counter
    ids = base.encode(request["prompt"])
    base_logits = base.forward(ids)
    edited_logits = edited.forward(ids)
    return {
        "ok": True,
        "tokens": len(ids),
        "forwardPasses": counter.used,
        "base": base.top(base_logits, 8),
        "edited": edited.top(edited_logits, 8),
    }


def main():
    request = json.load(open(sys.argv[2], encoding="utf-8"))
    try:
        result = run_probe(request) if sys.argv[1] == "probe" else run_kernel(request)
    except Exception as failure:
        result = {"ok": False, "error": traceback.format_exc(limit=8), "forwardPasses": 0, "edits": []}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
`;
