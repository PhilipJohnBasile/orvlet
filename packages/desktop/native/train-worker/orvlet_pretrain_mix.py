# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Continued pretraining on raw text with replay mixing (row 2801, specs/train-continued-pretraining-row2801.md).

Pure packing and mixing math at the top (no MLX import); ``prepare_pretrain`` and ``evaluate_sets`` wire it to mlx-lm.
"""
import json
import math
import random
from pathlib import Path

TEXT_SUFFIXES = (
    ".txt", ".md", ".py", ".js", ".ts", ".tsx", ".json", ".jsonl", ".rs", ".go", ".c", ".h", ".cpp",
    ".java", ".swift", ".html", ".css", ".csv",
)
MAX_REPLAY_SHARE = 0.5


def validate_pretrain(hp):
    """Refuses a selection this mode has no loop for, before any model is loaded."""
    spec = hp.get("pretrain") or {}
    share = float(spec.get("replayShare", 0.2))
    held = float(spec.get("heldOutShare", 0.1))
    if not math.isfinite(share) or not 0 <= share <= MAX_REPLAY_SHARE:
        raise ValueError("Replay share must be between 0 and 0.5.")
    if not math.isfinite(held) or not 0.05 <= held <= 0.5:
        raise ValueError("Held-out share must be between 0.05 and 0.5.")
    if share > 0 and not spec.get("replayFile"):
        raise ValueError("Choose a replay file or set the replay share to 0.")
    if hp.get("method", "sft") != "sft":
        raise ValueError("Continued pretraining is an SFT-style job; choose SFT.")
    if hp.get("fineTuneType", "lora") == "full":
        raise ValueError("Continued pretraining trains LoRA or DoRA; choose one.")
    if hp.get("sequencePacking") or hp.get("dtLora"):
        raise ValueError("Continued pretraining packs sequences itself and does not combine with DT-LoRA.")
    return share, held


def read_text_file(path):
    """Text of one file; a ``.jsonl`` file contributes each row's ``text`` (one document per row)."""
    raw = Path(path).read_bytes()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ValueError("%s is not valid UTF-8 text." % path) from error
    if str(path).lower().endswith(".jsonl"):
        docs = []
        for number, line in enumerate(text.splitlines(), 1):
            if not line.strip():
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError as error:
                raise ValueError("%s line %d is not JSON." % (path, number)) from error
            value = row.get("text") if isinstance(row, dict) else None
            if isinstance(value, str) and value.strip():
                docs.append(value)
        return docs
    return [text] if text.strip() else []


def collect_documents(location):
    """Documents under a directory (recursive, sorted by path) or from one file."""
    root = Path(location)
    if root.is_file():
        files = [root]
    elif root.is_dir():
        files = sorted(p for p in root.rglob("*") if p.is_file() and p.suffix.lower() in TEXT_SUFFIXES)
    else:
        raise ValueError("%s does not exist." % location)
    docs = []
    for path in files:
        docs.extend(read_text_file(path))
    if not docs:
        raise ValueError("%s holds no text." % location)
    return docs


def pack_blocks(token_documents, length, eos_id):
    """Concatenate documents (each followed by EOS) and cut into disjoint blocks of exactly ``length`` tokens.

    A tail shorter than a block is dropped unless it is the only data (then kept when at least two tokens).
    """
    if not isinstance(length, int) or length < 2:
        raise ValueError("Block length must be at least two tokens.")
    stream = []
    for tokens in token_documents:
        stream.extend(tokens)
        stream.append(eos_id)
    blocks = [stream[i:i + length] for i in range(0, len(stream) - length + 1, length)]
    if not blocks and len(stream) >= 2:
        blocks = [stream]
    if not blocks:
        raise ValueError("The text is too short to make one training sequence.")
    return blocks


def split_blocks(blocks, held_out_share, seed):
    """(train, held_out) by a seeded shuffle of indices; held-out is max(1, round(share*n)) for n >= 2, never all."""
    n = len(blocks)
    if n < 2:
        return list(blocks), []
    count = min(n - 1, max(1, round(n * held_out_share)))
    order = list(range(n))
    random.Random(seed).shuffle(order)
    held = set(order[:count])
    return [b for i, b in enumerate(blocks) if i not in held], [blocks[i] for i in sorted(held)]


def replay_count(domain_blocks, share):
    """Replay blocks to add so replay is ``share`` of the whole training set."""
    if share <= 0:
        return 0
    return int(round(domain_blocks * share / (1.0 - share)))


def mix_replay(domain_train, replay_train, share, seed):
    """Domain blocks plus a seeded sample of replay blocks, shuffled. Returns (mixed, replay_blocks_added)."""
    wanted = replay_count(len(domain_train), share)
    if wanted and not replay_train:
        raise ValueError("The replay file produced no training sequences.")
    rng = random.Random(seed + 1)
    picked = []
    while len(picked) < wanted:
        order = list(range(len(replay_train)))
        rng.shuffle(order)
        picked.extend(replay_train[i] for i in order[:wanted - len(picked)])
    mixed = [(b, False) for b in domain_train] + [(b, True) for b in picked]
    rng.shuffle(mixed)
    return [b for b, _ in mixed], len(picked)


class BlockDataset:
    """mlx-lm dataset of already-tokenized blocks; ``process`` returns (tokens, prompt offset 0)."""

    def __init__(self, blocks):
        self._blocks = blocks

    def __len__(self):
        return len(self._blocks)

    def __getitem__(self, index):
        return self._blocks[index]

    def process(self, item):
        return item, 0


def _encode(tokenizer, text):
    try:
        return list(tokenizer.encode(text, add_special_tokens=False))
    except TypeError:
        return list(tokenizer.encode(text))


class PretrainData:
    """Prepared sets for one job: the mixed training set, held-out domain and replay sets, and counts."""

    def __init__(self, hp, data_directory, tokenizer, length, seed):
        share, held_share = validate_pretrain(hp)
        spec = hp["pretrain"]
        eos = tokenizer.eos_token_id
        if eos is None:
            raise ValueError("The tokenizer has no end-of-sequence token.")
        domain = pack_blocks([_encode(tokenizer, t) for t in collect_documents(data_directory)], length, eos)
        d_train, d_held = split_blocks(domain, held_share, seed)
        r_train, r_held = [], []
        if share > 0:
            replay = pack_blocks([_encode(tokenizer, t) for t in collect_documents(spec["replayFile"])], length, eos)
            r_train, r_held = split_blocks(replay, held_share, seed + 7)
        mixed, added = mix_replay(d_train, r_train, share, seed)
        self.length = length
        self.requested_share = share
        self.domain_train = len(d_train)
        self.replay_added = added
        self.train = BlockDataset(mixed)
        self.domain_held = BlockDataset(d_held)
        self.replay_held = BlockDataset(r_held)
        self.replay_pool = len(r_train)

    @property
    def actual_share(self):
        total = self.domain_train + self.replay_added
        return self.replay_added / total if total else 0.0


def _eval_batch_size(count, wanted):
    """Largest divisor of ``count`` not above ``wanted``, so evaluation covers every block."""
    for size in range(min(count, max(1, wanted)), 0, -1):
        if count % size == 0:
            return size
    return 1


def held_out_loss(model, dataset, batch_size):
    """Mean next-token loss over every block of ``dataset``; None for an empty set."""
    if len(dataset) == 0:
        return None
    from mlx_lm.tuner.datasets import CacheDataset
    from mlx_lm.tuner.trainer import evaluate

    cached = CacheDataset(dataset)
    return float(evaluate(model, cached, _eval_batch_size(len(cached), batch_size), -1, max_seq_length=len(dataset[0])))


def evaluate_sets(model, data, batch_size):
    return {"domain": held_out_loss(model, data.domain_held, batch_size), "replay": held_out_loss(model, data.replay_held, batch_size)}


def build_report(data, before, after):
    def change(key):
        if before[key] is None or after[key] is None:
            return None
        return after[key] - before[key]

    return {
        "blockLength": data.length,
        "domainTrainBlocks": data.domain_train,
        "replayTrainBlocks": data.replay_added,
        "requestedReplayShare": data.requested_share,
        "actualReplayShare": data.actual_share,
        "domainHeldOutBlocks": len(data.domain_held),
        "replayHeldOutBlocks": len(data.replay_held),
        "domainLossBefore": before["domain"],
        "domainLossAfter": after["domain"],
        "replayLossBefore": before["replay"],
        "replayLossAfter": after["replay"],
        "domainLossChange": change("domain"),
        "replayLossChange": change("replay"),
    }


def summary_line(report):
    def fmt(a, b, c):
        return "n/a" if a is None else "%.4f to %.4f (%+.4f)" % (a, b, c)

    return "Held-out loss, new domain: %s. Replay set: %s." % (
        fmt(report["domainLossBefore"], report["domainLossAfter"], report["domainLossChange"]),
        fmt(report["replayLossBefore"], report["replayLossAfter"], report["replayLossChange"]),
    )
