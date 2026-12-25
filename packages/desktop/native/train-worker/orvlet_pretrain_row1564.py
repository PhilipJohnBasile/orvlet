# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Bounded small-model and tokenizer pretraining experiments (parity row 1564).

One experiment trains a byte-level BPE tokenizer and a tiny decoder-only transformer from scratch
on a licensed text corpus (ABC music notation by default), with frozen train/validation/test
splits, hash-bound checkpoints and a held-out report. Main owns the experiment directory, its
persistence and the authoritative hashes; this module only returns measurements and files.

All MLX imports stay inside the functions that need them, so splitting, leakage detection,
tokenizer training and the pure checks run without the training add-on.

This is a measurement harness for small experiments. A passing report never establishes general
model quality, waveform quality, singing or music-video generation.
"""

import errno
import hashlib
import json
import math
import os
import re
import stat
import sys
import time
import zlib
from collections import Counter, defaultdict
from pathlib import Path

import orvlet_abc_row1564 as abc

REPORT_FORMAT = "orvlet.pretraining-report"
MANIFEST_FORMAT = "orvlet.pretraining-manifest"
TOKENIZER_FORMAT = "orvlet.pretraining-tokenizer"
VERSION = 1

ALLOWED_LICENSES = (
    "CC0-1.0",
    "CC-BY-4.0",
    "CC-BY-SA-4.0",
    "MIT",
    "Apache-2.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "Unlicense",
    "LicenseRef-PublicDomain",
)

MAX_CORPUS_BYTES = 32 * 1024 * 1024
MAX_DOCUMENT_BYTES = 64 * 1024
LEAK_JACCARD = 0.8
SHINGLE = 6
DRIFT_MIN_RATIO = 0.7
LOSS_RELOAD_TOLERANCE = 1e-4

DEFAULT_FLOORS = {
    "minTrainDocuments": 50,
    "minValidationDocuments": 10,
    "minTrainTokens": 20000,
    "minValidationTokens": 2000,
    "maxParametersPerTrainToken": 4.0,
}

NOT_ESTABLISHED = [
    "Valid or playable ABC notation does not establish waveform quality, singing, instrument realism or music-video generation.",
    "Held-out loss on this corpus does not establish general language or music quality.",
    "Sine-wave playback checks notated timing and pitch only; it is not a performance or audio-quality measurement.",
]


class Rejection(Exception):
    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


# ---------------------------------------------------------------- hashing and files

def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def canonical_json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def write_json(path, value):
    data = json.dumps(value, indent=2, sort_keys=True, ensure_ascii=False).encode("utf-8") + b"\n"
    temporary = f"{path}.tmp-{os.getpid()}"
    with open(temporary, "wb") as handle:
        handle.write(data)
    os.replace(temporary, path)
    return sha256_bytes(data)


def read_regular_file(path, limit=MAX_CORPUS_BYTES, code="corpus_invalid", label="corpus"):
    """Reads a regular file without following symlinks. Every I/O failure is a classified Rejection
    that names only the file's base name, never an absolute path or a raw OS message."""
    name = os.path.basename(str(path)) or "the selected path"
    try:
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    except FileNotFoundError as error:
        raise Rejection(code, f"The {label} file {name} was not found.") from error
    except PermissionError as error:
        raise Rejection(code, f"The {label} file {name} cannot be read (permission denied).") from error
    except OSError as error:
        if error.errno == errno.ELOOP:
            raise Rejection(code, f"The {label} {name} is a symbolic link; select the real file.") from error
        raise Rejection(code, f"The {label} file {name} cannot be opened.") from error
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode):
            raise Rejection(code, f"The selected {label} {name} is not a regular file.")
        if info.st_size > limit:
            raise Rejection(code, f"The selected {label} {name} is larger than the {limit // (1024 * 1024)} MB limit.")
        try:
            with os.fdopen(descriptor, "rb", closefd=False) as handle:
                return handle.read()
        except OSError as error:
            raise Rejection(code, f"The {label} file {name} could not be read.") from error
    finally:
        os.close(descriptor)


# ---------------------------------------------------------------- corpus and splits

def normalize_signature(text):
    """What identifies a document apart from its numbering and title (X: and T: lines)."""
    kept = []
    for line in text.replace("\r\n", "\n").split("\n"):
        stripped = line.strip()
        if re.match(r"^[XT]:", stripped):
            continue
        stripped = re.sub(r"\s+", " ", stripped.split("%", 1)[0]).strip()
        if stripped:
            kept.append(stripped)
    return "\n".join(kept)


def read_documents(path):
    """Returns (documents, source_sha256, bytes). A document is {"id", "text"}."""
    data = read_regular_file(path)
    digest = sha256_bytes(data)
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise Rejection("corpus_invalid", "The corpus is not UTF-8 text.") from error
    suffix = Path(path).suffix.lower()
    documents = []
    if suffix == ".jsonl":
        for number, line in enumerate(text.splitlines(), 1):
            if not line.strip():
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError as error:
                raise Rejection("corpus_invalid", f"Corpus row {number} is not valid JSON.") from error
            if not isinstance(row, dict) or not isinstance(row.get("text"), str) or not row["text"].strip():
                raise Rejection("corpus_invalid", f"Corpus row {number} needs a non-empty text field.")
            documents.append({"text": row["text"].replace("\r\n", "\n").strip("\n")})
    else:
        documents = [{"text": tune} for tune in abc.split_abc_collection(text)]
    if not documents:
        raise Rejection("corpus_invalid", "The corpus contains no documents.")
    for document in documents:
        if len(document["text"].encode("utf-8")) > MAX_DOCUMENT_BYTES:
            raise Rejection("corpus_invalid", "A document is larger than 64 KB.")
        document["id"] = sha256_bytes(normalize_signature(document["text"]).encode("utf-8"))[:16]
    return documents, digest, len(data)


def _shingles(text):
    signature = normalize_signature(text)
    if len(signature) < SHINGLE:
        return {zlib.crc32(signature.encode("utf-8"))}
    return {zlib.crc32(signature[i:i + SHINGLE].encode("utf-8")) for i in range(len(signature) - SHINGLE + 1)}


def _jaccard(a, b, shared):
    union = len(a) + len(b) - shared
    return shared / union if union else 1.0


def find_leaks(reference_docs, held_docs, threshold=LEAK_JACCARD):
    """Exact and near-duplicate matches between two document lists: [{heldId, referenceId, similarity, kind}]."""
    reference_sets = [_shingles(d["text"]) for d in reference_docs]
    exact = {}
    for document in reference_docs:
        exact.setdefault(normalize_signature(document["text"]), document["id"])
    index = defaultdict(list)
    for position, shingles in enumerate(reference_sets):
        for shingle in shingles:
            index[shingle].append(position)
    leaks = []
    for document in held_docs:
        signature = normalize_signature(document["text"])
        if signature in exact:
            leaks.append({"heldId": document["id"], "referenceId": exact[signature], "similarity": 1.0, "kind": "exact"})
            continue
        shingles = _shingles(document["text"])
        counts = Counter()
        for shingle in shingles:
            for position in index.get(shingle, ()):
                counts[position] += 1
        best = None
        for position, shared in counts.items():
            similarity = _jaccard(shingles, reference_sets[position], shared)
            if similarity >= threshold and (best is None or similarity > best[0]):
                best = (similarity, position)
        if best is not None:
            leaks.append({
                "heldId": document["id"],
                "referenceId": reference_docs[best[1]]["id"],
                "similarity": round(best[0], 4),
                "kind": "near_duplicate",
            })
    return leaks


def _dedupe(documents):
    seen = {}
    kept = []
    removed = 0
    for document in documents:
        signature = normalize_signature(document["text"])
        if signature in seen:
            removed += 1
            continue
        seen[signature] = document["id"]
        kept.append(document)
    return kept, removed


def _clusters(documents, threshold=LEAK_JACCARD):
    """Union-find over near-duplicates so a cluster is never split across partitions."""
    parent = list(range(len(documents)))

    def find(item):
        while parent[item] != item:
            parent[item] = parent[parent[item]]
            item = parent[item]
        return item

    sets = [_shingles(d["text"]) for d in documents]
    index = defaultdict(list)
    for position, shingles in enumerate(sets):
        counts = Counter()
        for shingle in shingles:
            for other in index.get(shingle, ()):
                counts[other] += 1
        for other, shared in counts.items():
            if _jaccard(shingles, sets[other], shared) >= threshold:
                parent[find(position)] = find(other)
        for shingle in shingles:
            index[shingle].append(position)
    groups = defaultdict(list)
    for position in range(len(documents)):
        groups[find(position)].append(position)
    return list(groups.values())


def split_documents(documents, seed, validation_fraction, test_fraction):
    """Deterministic hash split that keeps near-duplicate clusters together."""
    kept, removed = _dedupe(documents)
    groups = _clusters(kept)
    splits = {"train": [], "validation": [], "test": []}
    clustered = 0
    for group in groups:
        members = sorted((kept[i] for i in group), key=lambda d: d["id"])
        if len(members) > 1:
            clustered += len(members)
        key = f"{seed}:{members[0]['id']}".encode("utf-8")
        draw = int(sha256_bytes(key)[:12], 16) / float(16 ** 12)
        if draw < validation_fraction:
            target = "validation"
        elif draw < validation_fraction + test_fraction:
            target = "test"
        else:
            target = "train"
        splits[target].extend(members)
    for name in splits:
        splits[name].sort(key=lambda d: d["id"])
    return splits, {"duplicatesRemoved": removed, "nearDuplicateDocumentsGrouped": clustered}


def write_split(path, documents):
    lines = [json.dumps({"id": d["id"], "text": d["text"]}, sort_keys=True, ensure_ascii=False) for d in documents]
    data = ("\n".join(lines) + ("\n" if lines else "")).encode("utf-8")
    with open(path, "wb") as handle:
        handle.write(data)
    return sha256_bytes(data)


def read_split(path):
    documents = []
    with open(path, "rb") as handle:
        for line in handle.read().decode("utf-8").splitlines():
            if line.strip():
                row = json.loads(line)
                documents.append({"id": row["id"], "text": row["text"]})
    return documents


# ---------------------------------------------------------------- tokenizer

class ByteBPE:
    """Byte-level BPE trained from scratch. Merges never cross a newline, so encoding is lossless."""

    def __init__(self, merges, trained_on_sha256=None):
        self.merges = [tuple(pair) for pair in merges]
        self.ranks = {pair: rank for rank, pair in enumerate(self.merges)}
        self.vocab_size = 256 + len(self.merges) + 3
        self.bos = 256 + len(self.merges)
        self.eos = self.bos + 1
        self.pad = self.bos + 2
        self.trained_on_sha256 = trained_on_sha256
        self._cache = {}
        pieces = {i: bytes([i]) for i in range(256)}
        for rank, (left, right) in enumerate(self.merges):
            pieces[256 + rank] = pieces[left] + pieces[right]
        self._pieces = pieces

    @staticmethod
    def train(texts, vocab_size, trained_on_sha256):
        if vocab_size < 260 or vocab_size > 4096:
            raise ValueError("The tokenizer vocabulary must be between 260 and 4096.")
        lines = Counter()
        for text in texts:
            for line in text.split("\n"):
                if line:
                    lines[tuple(line.encode("utf-8"))] += 1
        words = {word: count for word, count in lines.items()}
        merges = []
        for _ in range(vocab_size - 259):
            pairs = Counter()
            for word, count in words.items():
                for pair in zip(word, word[1:]):
                    pairs[pair] += count
            if not pairs:
                break
            best = max(pairs.items(), key=lambda item: (item[1], -item[0][0], -item[0][1]))
            if best[1] < 2:
                break
            pair = best[0]
            token = 256 + len(merges)
            merges.append(pair)
            updated = {}
            for word, count in words.items():
                if pair[0] in word:
                    merged = []
                    i = 0
                    while i < len(word):
                        if i + 1 < len(word) and word[i] == pair[0] and word[i + 1] == pair[1]:
                            merged.append(token)
                            i += 2
                        else:
                            merged.append(word[i])
                            i += 1
                    word = tuple(merged)
                updated[word] = updated.get(word, 0) + count
            words = updated
        return ByteBPE(merges, trained_on_sha256)

    def _encode_line(self, line):
        cached = self._cache.get(line)
        if cached is not None:
            return cached
        sequence = list(line.encode("utf-8"))
        while len(sequence) > 1:
            best_rank, best_at = None, None
            for i in range(len(sequence) - 1):
                rank = self.ranks.get((sequence[i], sequence[i + 1]))
                if rank is not None and (best_rank is None or rank < best_rank):
                    best_rank, best_at = rank, i
            if best_rank is None:
                break
            pair = self.merges[best_rank]
            token = 256 + best_rank
            merged, i = [], 0
            while i < len(sequence):
                if i + 1 < len(sequence) and sequence[i] == pair[0] and sequence[i + 1] == pair[1]:
                    merged.append(token)
                    i += 2
                else:
                    merged.append(sequence[i])
                    i += 1
            sequence = merged
        self._cache[line] = sequence
        return sequence

    def encode(self, text):
        output = []
        for number, line in enumerate(text.split("\n")):
            if number:
                output.append(10)
            output.extend(self._encode_line(line))
        return output

    def decode(self, ids):
        data = b"".join(self._pieces[i] for i in ids if i < 256 + len(self.merges))
        return data.decode("utf-8", errors="replace")

    def to_json(self):
        return {
            "format": TOKENIZER_FORMAT,
            "version": VERSION,
            "type": "byte-bpe",
            "vocabSize": self.vocab_size,
            "merges": [list(pair) for pair in self.merges],
            "special": {"bos": self.bos, "eos": self.eos, "pad": self.pad},
            "trainedOnSplitSha256": self.trained_on_sha256,
        }

    @staticmethod
    def from_json(value):
        if not isinstance(value, dict) or value.get("format") != TOKENIZER_FORMAT or value.get("version") != VERSION:
            raise ValueError("The tokenizer file is not an Orvlet pretraining tokenizer.")
        merges = value.get("merges")
        if not isinstance(merges, list) or any(not (isinstance(p, list) and len(p) == 2) for p in merges):
            raise ValueError("The tokenizer merge table is invalid.")
        tokenizer = ByteBPE(merges, value.get("trainedOnSplitSha256"))
        if value.get("vocabSize") != tokenizer.vocab_size:
            raise ValueError("The tokenizer vocabulary size does not match its merge table.")
        return tokenizer


# ---------------------------------------------------------------- model

def architecture_defaults(raw):
    raw = raw or {}
    model = {
        "contextLength": int(raw.get("contextLength", 128)),
        "dModel": int(raw.get("dModel", 64)),
        "layers": int(raw.get("layers", 2)),
        "heads": int(raw.get("heads", 4)),
        "feedForward": int(raw.get("feedForward", 256)),
    }
    if not (16 <= model["contextLength"] <= 1024 and 16 <= model["dModel"] <= 512 and 1 <= model["layers"] <= 8):
        raise Rejection("architecture_invalid", "The model architecture is outside the bounded experiment limits.")
    if model["heads"] < 1 or model["dModel"] % model["heads"] != 0 or not 16 <= model["feedForward"] <= 2048:
        raise Rejection("architecture_invalid", "dModel must divide evenly by the head count and feedForward must be 16-2048.")
    return model


def build_model(architecture, vocab_size):
    import mlx.core as mx
    import mlx.nn as nn

    class Block(nn.Module):
        def __init__(self, dims, heads, feed_forward):
            super().__init__()
            self.heads = heads
            self.norm1 = nn.RMSNorm(dims)
            self.qkv = nn.Linear(dims, 3 * dims, bias=False)
            self.proj = nn.Linear(dims, dims, bias=False)
            self.norm2 = nn.RMSNorm(dims)
            self.up = nn.Linear(dims, feed_forward, bias=False)
            self.down = nn.Linear(feed_forward, dims, bias=False)

        def __call__(self, x):
            batch, length, dims = x.shape
            q, k, v = mx.split(self.qkv(self.norm1(x)), 3, axis=-1)

            def shape(t):
                return t.reshape(batch, length, self.heads, dims // self.heads).transpose(0, 2, 1, 3)

            attended = mx.fast.scaled_dot_product_attention(shape(q), shape(k), shape(v), scale=(dims // self.heads) ** -0.5, mask="causal")
            x = x + self.proj(attended.transpose(0, 2, 1, 3).reshape(batch, length, dims))
            return x + self.down(nn.gelu(self.up(self.norm2(x))))

    class TinyGPT(nn.Module):
        def __init__(self):
            super().__init__()
            self.tokens = nn.Embedding(vocab_size, architecture["dModel"])
            self.positions = nn.Embedding(architecture["contextLength"], architecture["dModel"])
            self.blocks = [Block(architecture["dModel"], architecture["heads"], architecture["feedForward"]) for _ in range(architecture["layers"])]
            self.norm = nn.RMSNorm(architecture["dModel"])

        def __call__(self, ids):
            x = self.tokens(ids) + self.positions(mx.arange(ids.shape[1]))
            for block in self.blocks:
                x = block(x)
            return self.tokens.as_linear(self.norm(x))

    return TinyGPT()


def parameter_count(model):
    from mlx.utils import tree_flatten

    return int(sum(value.size for _, value in tree_flatten(model.parameters())))


def encode_stream(tokenizer, documents):
    stream = []
    for document in documents:
        stream.append(tokenizer.bos)
        stream.extend(tokenizer.encode(document["text"]))
        stream.append(tokenizer.eos)
    return stream


def evaluate_loss(model, stream, context, batch_size=16):
    """Mean next-token cross entropy (nats) over non-overlapping windows. Returns (loss, tokens)."""
    import mlx.core as mx
    import mlx.nn as nn
    import numpy as np

    array = np.asarray(stream, dtype=np.int32)
    starts = list(range(0, len(array) - context, context))
    if not starts:
        return None, 0
    total, count = 0.0, 0
    for offset in range(0, len(starts), batch_size):
        chunk = starts[offset:offset + batch_size]
        x = mx.array(np.stack([array[s:s + context] for s in chunk]))
        y = mx.array(np.stack([array[s + 1:s + context + 1] for s in chunk]))
        losses = nn.losses.cross_entropy(model(x).astype(mx.float32), y, reduction="none")
        total += float(mx.sum(losses).item())
        count += int(y.size)
    return total / count, count


def unigram_loss(train_stream, held_stream, vocab_size):
    counts = Counter(train_stream)
    total = len(train_stream) + vocab_size
    return -sum(math.log((counts.get(token, 0) + 1) / total) for token in held_stream) / max(1, len(held_stream))


def save_weights(model, path):
    import mlx.core as mx
    from mlx.utils import tree_flatten

    mx.save_safetensors(str(path), dict(tree_flatten(model.parameters())))


def load_weights(model, path):
    import mlx.core as mx
    from mlx.utils import tree_unflatten

    model.update(tree_unflatten(list(mx.load(str(path)).items())))
    mx.eval(model.parameters())


def _rng_state_to_json(rng):
    state = rng.bit_generator.state
    return json.loads(json.dumps(state, default=int))


def save_checkpoint(directory, step, model, optimizer, rng, context):
    import mlx.core as mx
    from mlx.utils import tree_flatten

    directory.mkdir(parents=True, exist_ok=True)
    weights = directory / "model.safetensors"
    optimizer_file = directory / "optimizer.safetensors"
    save_weights(model, weights)
    mx.save_safetensors(str(optimizer_file), dict(tree_flatten(optimizer.state)))
    state = {
        "format": "orvlet.pretraining-checkpoint",
        "version": VERSION,
        "step": step,
        "rngState": _rng_state_to_json(rng),
        "modelSha256": sha256_file(weights),
        "optimizerSha256": sha256_file(optimizer_file),
        **context,
    }
    write_json(str(directory / "state.json"), state)
    return state


def load_checkpoint(directory, model, optimizer, expected):
    """Restores weights, optimizer and RNG after verifying every recorded hash and identity."""
    import mlx.core as mx
    from mlx.utils import tree_unflatten
    import numpy as np

    state = json.loads((directory / "state.json").read_text("utf-8"))
    for key in ("trainSplitSha256", "tokenizerSha256", "architectureSha256", "seed"):
        if state.get(key) != expected.get(key):
            raise Rejection("checkpoint_mismatch", f"The checkpoint was written for a different {key}.")
    if sha256_file(directory / "model.safetensors") != state["modelSha256"]:
        raise Rejection("checkpoint_mismatch", "The checkpoint weights changed after they were saved.")
    if sha256_file(directory / "optimizer.safetensors") != state["optimizerSha256"]:
        raise Rejection("checkpoint_mismatch", "The checkpoint optimizer state changed after it was saved.")
    load_weights(model, directory / "model.safetensors")
    optimizer.init(model.trainable_parameters())
    optimizer.state = tree_unflatten(list(mx.load(str(directory / "optimizer.safetensors")).items()))
    mx.eval(optimizer.state)
    rng = np.random.Generator(np.random.PCG64())
    rng.bit_generator.state = state["rngState"]
    return state["step"], rng


def learning_rate(step, total, base, warmup):
    if step < warmup:
        return base * (step + 1) / max(1, warmup)
    progress = (step - warmup) / max(1, total - warmup)
    return base * (0.1 + 0.9 * 0.5 * (1 + math.cos(math.pi * progress)))


def train_loop(model, optimizer, rng, stream, tokenizer, architecture, training, start_step, checkpoint_dir, context, emit, eval_stream):
    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim
    import numpy as np

    array = np.asarray(stream, dtype=np.int32)
    block = architecture["contextLength"]
    batch = training["batchSize"]

    def loss_fn(network, x, y):
        return nn.losses.cross_entropy(network(x).astype(mx.float32), y, reduction="mean")

    value_and_grad = nn.value_and_grad(model, loss_fn)
    train_curve, val_curve, checkpoints = [], [], []
    started = time.time()
    for step in range(start_step, training["steps"]):
        optimizer.learning_rate = mx.array(learning_rate(step, training["steps"], training["learningRate"], training["warmupSteps"]), dtype=mx.float32)
        offsets = rng.integers(0, len(array) - block - 1, size=batch)
        x = mx.array(np.stack([array[o:o + block] for o in offsets]))
        y = mx.array(np.stack([array[o + 1:o + block + 1] for o in offsets]))
        loss, grads = value_and_grad(model, x, y)
        grads, _ = optim.clip_grad_norm(grads, training["gradientClip"])
        optimizer.update(model, grads)
        mx.eval(model.parameters(), optimizer.state, loss)
        number = step + 1
        if number % training["evalEvery"] == 0 or number == training["steps"]:
            held, _ = evaluate_loss(model, eval_stream, block)
            train_curve.append({"step": number, "loss": round(float(loss.item()), 6)})
            val_curve.append({"step": number, "loss": round(held, 6)})
            emit({"event": "pretrainProgress", "step": number, "steps": training["steps"], "trainLoss": train_curve[-1]["loss"],
                  "validationLoss": val_curve[-1]["loss"], "elapsedSeconds": round(time.time() - started, 2)})
        if number % training["checkpointEvery"] == 0 and number < training["steps"]:
            directory = checkpoint_dir / f"step-{number:07d}"
            state = save_checkpoint(directory, number, model, optimizer, rng, context)
            checkpoints.append({"step": number, "directory": directory.name, "modelSha256": state["modelSha256"]})
    return train_curve, val_curve, checkpoints


# ---------------------------------------------------------------- generation and domain validity

def generate_batch(model, tokenizer, prompt_text, count, max_new, temperature, rng, context):
    import mlx.core as mx
    import numpy as np

    prompt = [tokenizer.bos] + tokenizer.encode(prompt_text)
    rows = [list(prompt) for _ in range(count)]
    done = [False] * count
    for _ in range(max_new):
        window = np.asarray([row[-context:] for row in rows], dtype=np.int32)
        logits = model(mx.array(window))[:, -1, :].astype(mx.float32)
        scaled = logits / temperature if temperature > 0 else logits
        probabilities = np.asarray(mx.softmax(scaled, axis=-1))
        for i, row in enumerate(rows):
            if done[i]:
                row.append(tokenizer.pad)
                continue
            if temperature <= 0:
                token = int(np.argmax(probabilities[i]))
            else:
                p = probabilities[i].astype(np.float64)
                token = int(rng.choice(len(p), p=p / p.sum()))
            if token == tokenizer.eos or token >= tokenizer.bos:
                done[i] = True
                row.append(tokenizer.pad)
            else:
                row.append(token)
        if all(done):
            break
    return [tokenizer.decode(row[1:]) for row in rows]


def wilson(successes, total, z=1.96):
    if total == 0:
        return None
    p = successes / total
    denominator = 1 + z * z / total
    center = (p + z * z / (2 * total)) / denominator
    margin = z * math.sqrt(p * (1 - p) / total + z * z / (4 * total * total)) / denominator
    return [round(max(0.0, center - margin), 4), round(min(1.0, center + margin), 4)]


def score_abc_texts(texts):
    parsed = [abc.parse_abc(text) for text in texts]
    syntax = sum(1 for p in parsed if p["valid"])
    bars = sum(1 for p in parsed if p["barsComplete"])
    playable = sum(1 for p in parsed if p["playable"])
    total = len(texts)
    return parsed, {
        "samples": total,
        "syntaxValid": syntax,
        "barsComplete": bars,
        "playable": playable,
        "syntaxValidRate": round(syntax / total, 4) if total else None,
        "playableRate": round(playable / total, 4) if total else None,
        "playableInterval95": wilson(playable, total),
    }


def evaluate_domain(model, tokenizer, architecture, domain, train_signatures, val_docs, output_dir, seed, label):
    import numpy as np

    count = domain["samples"]
    rng = np.random.Generator(np.random.PCG64(seed + 7919))
    texts = generate_batch(model, tokenizer, "X:1\n", count, domain["maxNewTokens"], domain["temperature"], rng, architecture["contextLength"])
    parsed, scores = score_abc_texts(texts)
    memorized = sum(1 for t in texts if normalize_signature(t) in train_signatures)
    scores["memorizedFromTrain"] = memorized
    scores["novelPlayable"] = sum(1 for t, p in zip(texts, parsed) if p["playable"] and normalize_signature(t) not in train_signatures)
    playback = []
    if output_dir is not None:
        output_dir.mkdir(parents=True, exist_ok=True)
        rows = []
        for index, (text, tune) in enumerate(zip(texts, parsed)):
            rows.append({"index": index, "text": text, "valid": tune["valid"], "barsComplete": tune["barsComplete"],
                         "playable": tune["playable"], "errors": tune["errors"][:3]})
        samples = output_dir / f"{label}-samples.jsonl"
        samples.write_text("\n".join(json.dumps(row, sort_keys=True) for row in rows) + "\n", "utf-8")
        scores["samplesSha256"] = sha256_file(samples)
        for index, (text, tune) in enumerate(zip(texts, parsed)):
            if len(playback) >= 3 or not tune["playable"] or label != "trained":
                continue
            midi = abc.render_midi(tune)
            midi_path = output_dir / f"{label}-{index:03d}.mid"
            wav_path = output_dir / f"{label}-{index:03d}.wav"
            midi_path.write_bytes(midi)
            rendered = abc.render_wav(tune, wav_path)
            check = abc.check_playback(tune, midi, wav_path)
            playback.append({"index": index, "midi": midi_path.name, "midiSha256": sha256_bytes(midi), "wav": wav_path.name,
                             "wavSha256": sha256_file(wav_path), "seconds": rendered["seconds"], "check": check})
    scores["playback"] = playback
    return scores, texts


# ---------------------------------------------------------------- experiment

def _resolve(job):
    license_info = job.get("license") or {}
    spdx = license_info.get("spdxId")
    if not spdx:
        raise Rejection("license_missing", "The corpus has no declared license. Pretraining needs a licensed corpus.")
    if spdx not in ALLOWED_LICENSES:
        raise Rejection("license_not_allowed", f"{spdx} is not an admitted corpus license.", {"allowed": list(ALLOWED_LICENSES)})
    seed = int(job.get("seed", 1564))
    tokenizer = job.get("tokenizer") or {}
    training = {
        "steps": int((job.get("training") or {}).get("steps", 1200)),
        "batchSize": int((job.get("training") or {}).get("batchSize", 16)),
        "learningRate": float((job.get("training") or {}).get("learningRate", 3e-3)),
        "warmupSteps": int((job.get("training") or {}).get("warmupSteps", 30)),
        "gradientClip": float((job.get("training") or {}).get("gradientClip", 1.0)),
        "weightDecay": float((job.get("training") or {}).get("weightDecay", 0.01)),
        "evalEvery": int((job.get("training") or {}).get("evalEvery", 100)),
        "checkpointEvery": int((job.get("training") or {}).get("checkpointEvery", 200)),
        "device": (job.get("training") or {}).get("device", "gpu"),
    }
    if not (1 <= training["steps"] <= 20000 and 1 <= training["batchSize"] <= 64 and 0 < training["learningRate"] <= 0.1):
        raise Rejection("training_invalid", "The training steps, batch size or learning rate are outside the bounded experiment limits.")
    if training["evalEvery"] < 1 or training["checkpointEvery"] < 1 or training["device"] not in ("cpu", "gpu"):
        raise Rejection("training_invalid", "The evaluation cadence, checkpoint cadence or device is invalid.")
    domain = job.get("domain") or {"kind": "abc"}
    if domain.get("kind") not in ("abc", "none"):
        raise Rejection("domain_invalid", "Only ABC notation or no domain metric is supported.")
    domain = {"kind": domain["kind"], "samples": int(domain.get("samples", 32)), "temperature": float(domain.get("temperature", 0.8)),
              "maxNewTokens": int(domain.get("maxNewTokens", 320))}
    if not (1 <= domain["samples"] <= 256 and 1 <= domain["maxNewTokens"] <= 1024 and 0 <= domain["temperature"] <= 2):
        raise Rejection("domain_invalid", "The sample count, length or temperature is outside the supported range.")
    floors = {**DEFAULT_FLOORS, **(job.get("floors") or {})}
    return {
        "license": {"spdxId": spdx, "attribution": str(license_info.get("attribution", ""))[:500], "source": str(license_info.get("source", ""))[:500]},
        "seed": seed,
        "vocabSize": int(tokenizer.get("vocabSize", 384)),
        "tokenizerPath": tokenizer.get("tokenizerPath"),
        "architecture": architecture_defaults(job.get("model")),
        "training": training,
        "domain": domain,
        "floors": floors,
    }


def _prepare_splits(job, experiment, seed, emit):
    corpus = job.get("corpus") or {}
    splits_dir = experiment / "splits"
    splits_dir.mkdir(parents=True, exist_ok=True)
    provenance = {}
    if corpus.get("mode") == "presplit":
        provided = {"train": corpus.get("trainPath"), "validation": corpus.get("validationPath")}
        if corpus.get("testPath"):
            provided["test"] = corpus["testPath"]
        if not provided["train"] or not provided["validation"]:
            raise Rejection("corpus_invalid", "Pre-split corpora need a train and a validation file.")
        splits = {}
        provenance = {"mode": "presplit", "files": {}}
        for name, path in provided.items():
            documents, digest, size = read_documents(path)
            splits[name] = documents
            provenance["files"][name] = {"sha256": digest, "bytes": size, "documents": len(documents)}
        splits.setdefault("test", [])
        info = {"duplicatesRemoved": 0, "nearDuplicateDocumentsGrouped": 0}
    elif corpus.get("mode") == "auto":
        documents, digest, size = read_documents(corpus.get("path"))
        validation_fraction = float(corpus.get("validationFraction", 0.1))
        test_fraction = float(corpus.get("testFraction", 0.1))
        if not (0 < validation_fraction < 0.5 and 0 <= test_fraction < 0.5):
            raise Rejection("corpus_invalid", "The validation and test fractions are outside 0-0.5.")
        splits, info = split_documents(documents, seed, validation_fraction, test_fraction)
        provenance = {"mode": "auto", "sha256": digest, "bytes": size, "documents": len(documents),
                      "validationFraction": validation_fraction, "testFraction": test_fraction}
    else:
        raise Rejection("corpus_invalid", "The corpus mode must be auto or presplit.")
    emit({"event": "pretrainStage", "stage": "leakage-check"})
    leaks = {"validationVsTrain": find_leaks(splits["train"], splits["validation"])}
    if splits["test"]:
        leaks["testVsTrain"] = find_leaks(splits["train"], splits["test"])
        leaks["testVsValidation"] = find_leaks(splits["validation"], splits["test"])
    counted = sum(len(rows) for rows in leaks.values())
    if counted:
        raise Rejection("split_leakage", f"{counted} held-out document(s) duplicate or nearly duplicate training or validation documents.",
                        {"leaks": {key: rows[:20] for key, rows in leaks.items()}, "leakCount": counted})
    hashes = {name: write_split(str(splits_dir / f"{name}.jsonl"), docs) for name, docs in splits.items()}
    return splits, hashes, provenance, info


def run_experiment(job, emit=lambda event: None):
    """Runs one experiment. Returns the report (status completed or rejected)."""
    experiment = Path(job["experimentDirectory"])
    experiment.mkdir(parents=True, exist_ok=True)
    report = {
        "format": REPORT_FORMAT,
        "version": VERSION,
        "name": str(job.get("name", "experiment"))[:120],
        "status": "rejected",
        "createdAt": job.get("createdAt") or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "rejections": [],
        "warnings": [],
        "notEstablished": list(NOT_ESTABLISHED),
    }
    try:
        resolved = _resolve(job)
        report["seed"] = resolved["seed"]
        report["license"] = resolved["license"]
        emit({"event": "pretrainStage", "stage": "splits"})
        splits, split_hashes, provenance, split_info = _prepare_splits(job, experiment, resolved["seed"], emit)
        report["corpus"] = provenance
        report["splits"] = {
            name: {"documents": len(docs), "sha256": split_hashes[name], "file": f"splits/{name}.jsonl"} for name, docs in splits.items()
        }
        report["splitInfo"] = split_info
        floors = resolved["floors"]
        if len(splits["train"]) < floors["minTrainDocuments"] or len(splits["validation"]) < floors["minValidationDocuments"]:
            raise Rejection("insufficient_data", "There are too few documents for a train/validation experiment.", {
                "trainDocuments": len(splits["train"]), "validationDocuments": len(splits["validation"]),
                "minTrainDocuments": floors["minTrainDocuments"], "minValidationDocuments": floors["minValidationDocuments"]})

        emit({"event": "pretrainStage", "stage": "tokenizer"})
        train_sha = split_hashes["train"]
        if resolved["tokenizerPath"]:
            data = read_regular_file(resolved["tokenizerPath"], 8 * 1024 * 1024, "tokenizer_drift", "tokenizer")
            try:
                tokenizer = ByteBPE.from_json(json.loads(data.decode("utf-8")))
            except (ValueError, UnicodeDecodeError) as error:
                raise Rejection("tokenizer_drift", f"The supplied tokenizer is invalid: {error}") from error
            if tokenizer.trained_on_sha256 != train_sha:
                raise Rejection("tokenizer_drift", "The supplied tokenizer was not trained on this frozen training split.", {
                    "tokenizerTrainedOn": tokenizer.trained_on_sha256, "trainSplit": train_sha})
        else:
            tokenizer = ByteBPE.train([d["text"] for d in splits["train"]], resolved["vocabSize"], train_sha)
        tokenizer_path = experiment / "tokenizer.json"
        tokenizer_sha = write_json(str(tokenizer_path), tokenizer.to_json())

        streams = {name: encode_stream(tokenizer, docs) for name, docs in splits.items()}
        for name, docs in splits.items():
            for document in docs[:200]:
                if tokenizer.decode(tokenizer.encode(document["text"])) != document["text"]:
                    raise Rejection("tokenizer_drift", "The tokenizer does not round-trip a document losslessly.", {"split": name, "id": document["id"]})

        def bytes_per_token(name):
            raw = sum(len(d["text"].encode("utf-8")) for d in splits[name])
            return raw / max(1, len(streams[name]) - 2 * len(splits[name]))

        train_bpt = bytes_per_token("train")
        validation_bpt = bytes_per_token("validation")
        ratio = validation_bpt / train_bpt if train_bpt else 0.0
        report["tokenizer"] = {
            "file": "tokenizer.json", "sha256": tokenizer_sha, "vocabSize": tokenizer.vocab_size, "merges": len(tokenizer.merges),
            "trainedOnSplitSha256": train_sha, "trainBytesPerToken": round(train_bpt, 4), "validationBytesPerToken": round(validation_bpt, 4),
            "validationToTrainCompressionRatio": round(ratio, 4),
        }
        if ratio < DRIFT_MIN_RATIO:
            raise Rejection("tokenizer_drift", "The tokenizer compresses held-out text much worse than its training split, so its losses are not comparable.", {
                "ratio": round(ratio, 4), "minimum": DRIFT_MIN_RATIO})

        architecture = resolved["architecture"]
        token_counts = {name: len(stream) for name, stream in streams.items()}
        report["tokens"] = token_counts
        import mlx.core as mx
        import mlx.optimizers as optim
        import numpy as np

        mx.set_default_device(mx.cpu if resolved["training"]["device"] == "cpu" else mx.gpu)
        mx.random.seed(resolved["seed"])
        model = build_model(architecture, tokenizer.vocab_size)
        mx.eval(model.parameters())
        parameters = parameter_count(model)
        report["architecture"] = {**architecture, "vocabSize": tokenizer.vocab_size, "parameters": parameters, "type": "decoder-only-transformer"}
        problems = {}
        if token_counts["train"] < floors["minTrainTokens"]:
            problems["trainTokens"] = token_counts["train"]
        if token_counts["validation"] < floors["minValidationTokens"] or token_counts["validation"] < architecture["contextLength"] + 2:
            problems["validationTokens"] = token_counts["validation"]
        if parameters > floors["maxParametersPerTrainToken"] * token_counts["train"]:
            problems["parametersPerTrainToken"] = round(parameters / max(1, token_counts["train"]), 3)
        if token_counts["train"] <= architecture["contextLength"] + 2:
            problems["trainShorterThanContext"] = token_counts["train"]
        if problems:
            raise Rejection("insufficient_data", "The corpus is too small for this model and context length.", {"problems": problems, "floors": floors})

        architecture_sha = sha256_bytes(canonical_json(report["architecture"]))
        manifest = {
            "format": MANIFEST_FORMAT, "version": VERSION, "name": report["name"], "license": resolved["license"], "seed": resolved["seed"],
            "corpus": provenance, "splits": report["splits"], "tokenizer": {"sha256": tokenizer_sha, "vocabSize": tokenizer.vocab_size},
            "architecture": report["architecture"], "architectureSha256": architecture_sha, "training": resolved["training"], "domain": resolved["domain"],
            "floors": floors,
        }
        manifest_sha = write_json(str(experiment / "manifest.json"), manifest)
        report["manifest"] = {"file": "manifest.json", "sha256": manifest_sha}
        context = {"trainSplitSha256": train_sha, "tokenizerSha256": tokenizer_sha, "architectureSha256": architecture_sha, "seed": resolved["seed"]}

        training = resolved["training"]
        train_signatures = {normalize_signature(d["text"]) for d in splits["train"]}
        emit({"event": "pretrainStage", "stage": "baselines"})
        initial_loss, _ = evaluate_loss(model, streams["validation"], architecture["contextLength"])
        baselines = {
            "uniformLoss": round(math.log(tokenizer.vocab_size), 6),
            "unigramLoss": round(unigram_loss(streams["train"], streams["validation"], tokenizer.vocab_size), 6),
            "untrainedModelLoss": round(initial_loss, 6),
        }
        untrained_domain = None
        output_samples = experiment / "samples"
        if resolved["domain"]["kind"] == "abc":
            untrained_domain, _ = evaluate_domain(model, tokenizer, architecture, resolved["domain"], train_signatures, splits["validation"], None, resolved["seed"], "untrained")
            untrained_domain.pop("playback", None)

        optimizer = optim.AdamW(learning_rate=training["learningRate"], weight_decay=training["weightDecay"], bias_correction=True)
        rng = np.random.Generator(np.random.PCG64(resolved["seed"]))
        checkpoint_dir = experiment / "checkpoints"
        start_step = 0
        resumed_from = None
        if job.get("resume") and checkpoint_dir.is_dir():
            candidates = sorted(p for p in checkpoint_dir.iterdir() if (p / "state.json").is_file())
            if candidates:
                start_step, rng = load_checkpoint(candidates[-1], model, optimizer, context)
                resumed_from = candidates[-1].name
                emit({"event": "pretrainStage", "stage": f"resumed-{candidates[-1].name}"})
        emit({"event": "pretrainStage", "stage": "train"})
        started = time.time()
        train_curve, val_curve, checkpoints = train_loop(
            model, optimizer, rng, streams["train"], tokenizer, architecture, training, start_step, checkpoint_dir, context, emit, streams["validation"])
        elapsed = time.time() - started

        emit({"event": "pretrainStage", "stage": "save"})
        final_dir = experiment / "model"
        final_dir.mkdir(exist_ok=True)
        save_weights(model, final_dir / "model.safetensors")
        write_json(str(final_dir / "config.json"), {"format": "orvlet.pretraining-model", "version": VERSION, "architecture": report["architecture"],
                                                  "architectureSha256": architecture_sha, "tokenizerSha256": tokenizer_sha, "trainSplitSha256": train_sha,
                                                  "seed": resolved["seed"], "steps": training["steps"]})
        model_sha = sha256_file(final_dir / "model.safetensors")
        in_memory_validation, validation_tokens = evaluate_loss(model, streams["validation"], architecture["contextLength"])
        in_memory_test, test_tokens = evaluate_loss(model, streams["test"], architecture["contextLength"]) if splits["test"] else (None, 0)
        prompt_greedy = generate_batch(model, tokenizer, "X:1\n", 1, 120, 0.0, np.random.Generator(np.random.PCG64(0)), architecture["contextLength"])[0]
        del model, optimizer

        # Reload from disk through the independent loader and re-measure.
        emit({"event": "pretrainStage", "stage": "reload"})
        reloaded = load_experiment_model(experiment)
        reloaded_validation, _ = evaluate_loss(reloaded["model"], streams["validation"], architecture["contextLength"])
        reloaded_greedy = generate_batch(reloaded["model"], reloaded["tokenizer"], "X:1\n", 1, 120, 0.0, np.random.Generator(np.random.PCG64(0)), architecture["contextLength"])[0]
        reload_info = {
            "modelSha256": model_sha, "inMemoryValidationLoss": round(in_memory_validation, 6), "reloadedValidationLoss": round(reloaded_validation, 6),
            "lossDelta": round(abs(in_memory_validation - reloaded_validation), 8), "greedyOutputsMatch": prompt_greedy == reloaded_greedy,
            "tokenizerSha256": sha256_file(experiment / "tokenizer.json"),
        }
        reload_info["ok"] = reload_info["lossDelta"] <= LOSS_RELOAD_TOLERANCE and reload_info["greedyOutputsMatch"]
        loss_bits = in_memory_validation / math.log(2)
        raw_bytes = sum(len(d["text"].encode("utf-8")) for d in splits["validation"])
        measured_tokens = validation_tokens
        report["training"] = {
            **training, "startedFromStep": start_step, "resumedFromCheckpoint": resumed_from, "trainCurve": train_curve, "validationCurve": val_curve,
            "checkpoints": checkpoints, "elapsedSeconds": round(elapsed, 2), "device": training["device"],
        }
        report["heldOut"] = {
            "validationLoss": round(in_memory_validation, 6), "validationTokens": validation_tokens, "validationPerplexity": round(math.exp(in_memory_validation), 4),
            "validationBitsPerToken": round(loss_bits, 4),
            "validationBitsPerByte": round(loss_bits * measured_tokens / max(1, raw_bytes), 4),
            "testLoss": round(in_memory_test, 6) if in_memory_test is not None else None, "testTokens": test_tokens,
            "baselines": baselines,
            "improvementOverUniform": round(baselines["uniformLoss"] - in_memory_validation, 6),
            "improvementOverUnigram": round(baselines["unigramLoss"] - in_memory_validation, 6),
            "improvementOverUntrained": round(baselines["untrainedModelLoss"] - in_memory_validation, 6),
        }
        report["reload"] = reload_info
        if val_curve:
            best = min(val_curve, key=lambda point: point["loss"])
            report["training"]["bestValidationPoint"] = best
            if val_curve[-1]["loss"] > best["loss"] + 0.05:
                report["warnings"].append(
                    f"Validation loss rose from {best['loss']:.3f} at step {best['step']} to {val_curve[-1]['loss']:.3f} at the final step; "
                    "the model is overfitting and the final weights are not the best held-out point."
                )
        if resolved["domain"]["kind"] == "abc":
            emit({"event": "pretrainStage", "stage": "domain"})
            trained_domain, _ = evaluate_domain(reloaded["model"], reloaded["tokenizer"], architecture, resolved["domain"], train_signatures,
                                                splits["validation"], output_samples, resolved["seed"], "trained")
            corpus_parsed, corpus_scores = score_abc_texts([d["text"] for d in splits["validation"]])
            report["domain"] = {
                "kind": "abc", "temperature": resolved["domain"]["temperature"], "maxNewTokens": resolved["domain"]["maxNewTokens"],
                "trained": trained_domain, "untrained": untrained_domain, "validationDocumentsPlayableRate": corpus_scores["playableRate"],
                "claim": "ABC syntax, bar accounting and MIDI/sine playback of notation only; no waveform, singing or music-video claim.",
            }
        else:
            report["domain"] = {"kind": "none"}
        artifacts = {"manifest.json": sha256_file(experiment / "manifest.json"), "tokenizer.json": tokenizer_sha,
                     "model/model.safetensors": model_sha, "model/config.json": sha256_file(final_dir / "config.json")}
        for name in splits:
            artifacts[f"splits/{name}.jsonl"] = split_hashes[name]
        for checkpoint in checkpoints:
            for file in ("model.safetensors", "optimizer.safetensors", "state.json"):
                artifacts[f"checkpoints/{checkpoint['directory']}/{file}"] = sha256_file(checkpoint_dir / checkpoint["directory"] / file)
        if output_samples.is_dir():
            for path in sorted(output_samples.iterdir()):
                artifacts[f"samples/{path.name}"] = sha256_file(path)
        report["artifacts"] = artifacts
        report["environment"] = {"python": sys.version.split()[0], "mlx": getattr(mx, "__version__", None) or _mlx_version()}
        if not reload_info["ok"]:
            raise Rejection("reload_mismatch", "The reloaded model did not reproduce the in-memory measurements.", reload_info)
        if in_memory_validation >= baselines["unigramLoss"]:
            report["warnings"].append("The trained model did not beat the unigram baseline on held-out data.")
        report["status"] = "completed"
    except Rejection as rejection:
        report["status"] = "rejected"
        report["rejections"].append({"code": rejection.code, "message": str(rejection), "details": rejection.details})
    write_json(str(experiment / "report.json"), report)
    return report


def _mlx_version():
    try:
        from importlib.metadata import version

        return version("mlx")
    except Exception:
        return None


# ---------------------------------------------------------------- reload and verification

def load_experiment_model(experiment):
    """Independent loader: verifies hashes and identities, then returns {"model", "tokenizer", "architecture"}."""
    experiment = Path(experiment)
    manifest = json.loads((experiment / "manifest.json").read_text("utf-8"))
    config = json.loads((experiment / "model" / "config.json").read_text("utf-8"))
    tokenizer_sha = sha256_file(experiment / "tokenizer.json")
    if tokenizer_sha != manifest["tokenizer"]["sha256"] or tokenizer_sha != config["tokenizerSha256"]:
        raise Rejection("tokenizer_drift", "The tokenizer file differs from the one the model was trained with.")
    tokenizer = ByteBPE.from_json(json.loads((experiment / "tokenizer.json").read_text("utf-8")))
    if tokenizer.trained_on_sha256 != manifest["splits"]["train"]["sha256"]:
        raise Rejection("tokenizer_drift", "The tokenizer was not trained on the frozen training split.")
    if sha256_file(experiment / "splits" / "train.jsonl") != manifest["splits"]["train"]["sha256"]:
        raise Rejection("split_drift", "The training split changed after it was frozen.")
    architecture = manifest["architecture"]
    if tokenizer.vocab_size != architecture["vocabSize"]:
        raise Rejection("tokenizer_drift", "The tokenizer vocabulary does not match the model.")
    if sha256_bytes(canonical_json(architecture)) != manifest["architectureSha256"] or config["architectureSha256"] != manifest["architectureSha256"]:
        raise Rejection("architecture_drift", "The architecture description changed after training.")
    model = build_model({k: architecture[k] for k in ("contextLength", "dModel", "layers", "heads", "feedForward")}, tokenizer.vocab_size)
    load_weights(model, experiment / "model" / "model.safetensors")
    return {"model": model, "tokenizer": tokenizer, "architecture": architecture, "manifest": manifest}


def verify_experiment(experiment_directory):
    """Re-checks a finished experiment from disk: hashes, leakage, tokenizer drift, reload loss.

    Returns {"ok": bool, "findings": [{"code", "message"}], "measurements": {...}}. Never raises
    for a corrupted experiment; a corrupted artifact is a finding.
    """
    experiment = Path(experiment_directory)
    findings = []
    measurements = {}

    def fail(code, message):
        findings.append({"code": code, "message": message})

    try:
        report = json.loads((experiment / "report.json").read_text("utf-8"))
        manifest = json.loads((experiment / "manifest.json").read_text("utf-8"))
    except (OSError, ValueError) as error:
        return {"ok": False, "findings": [{"code": "report_missing", "message": f"The report or manifest cannot be read: {error}"}], "measurements": {}}
    if report.get("format") != REPORT_FORMAT or report.get("status") != "completed":
        fail("report_not_completed", "The experiment did not complete.")
    if sha256_file(experiment / "manifest.json") != report.get("manifest", {}).get("sha256"):
        fail("manifest_drift", "The frozen manifest changed after the run.")
    for relative, expected in sorted((report.get("artifacts") or {}).items()):
        path = experiment / relative
        if not path.is_file():
            fail("artifact_missing", f"{relative} is missing.")
        elif sha256_file(path) != expected:
            code = "tokenizer_drift" if relative == "tokenizer.json" else "split_drift" if relative.startswith("splits/") else "artifact_changed"
            fail(code, f"{relative} changed after the run.")
    if findings:
        return {"ok": False, "findings": findings, "measurements": measurements}
    try:
        train = read_split(experiment / "splits" / "train.jsonl")
        validation = read_split(experiment / "splits" / "validation.jsonl")
        held = {"validationVsTrain": find_leaks(train, validation)}
        if (experiment / "splits" / "test.jsonl").is_file():
            test = read_split(experiment / "splits" / "test.jsonl")
            if test:
                held["testVsTrain"] = find_leaks(train, test)
                held["testVsValidation"] = find_leaks(validation, test)
        leak_count = sum(len(rows) for rows in held.values())
        measurements["leakCount"] = leak_count
        if leak_count:
            fail("split_leakage", f"{leak_count} held-out document(s) now match training or validation documents.")
        loaded = load_experiment_model(experiment)
        tokenizer = loaded["tokenizer"]
        stream = encode_stream(tokenizer, validation)
        loss, tokens = evaluate_loss(loaded["model"], stream, manifest["architecture"]["contextLength"])
        measurements["reloadedValidationLoss"] = round(loss, 6)
        measurements["validationTokens"] = tokens
        recorded = report["heldOut"]["validationLoss"]
        if abs(loss - recorded) > LOSS_RELOAD_TOLERANCE * 10:
            fail("loss_mismatch", f"The reloaded held-out loss {loss:.6f} differs from the recorded {recorded:.6f}.")
        raw = sum(len(d["text"].encode("utf-8")) for d in train)
        train_stream = encode_stream(tokenizer, train)
        ratio = (sum(len(d["text"].encode("utf-8")) for d in validation) / max(1, len(stream) - 2 * len(validation))) / (raw / max(1, len(train_stream) - 2 * len(train)))
        measurements["validationToTrainCompressionRatio"] = round(ratio, 4)
        if ratio < DRIFT_MIN_RATIO:
            fail("tokenizer_drift", "The tokenizer no longer fits the held-out split.")
    except Rejection as rejection:
        fail(rejection.code, str(rejection))
    except Exception as error:  # noqa: BLE001 - a corrupt artifact is a finding, not a crash
        fail("verification_error", f"{type(error).__name__}: {error}"[:500])
    return {"ok": not findings, "findings": findings, "measurements": measurements}


def main(config_path, emit):
    with open(config_path, "r", encoding="utf-8") as handle:
        job = json.load(handle)
    emit({"event": "started", "pid": os.getpid()})
    report = run_experiment(job, emit)
    return report


def main_verify(config_path, emit):
    with open(config_path, "r", encoding="utf-8") as handle:
        job = json.load(handle)
    emit({"event": "started", "pid": os.getpid()})
    result = verify_experiment(job["experimentDirectory"])
    write_json(str(Path(job["experimentDirectory"]) / "verification.json"), {**result, "verifiedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
    return result
