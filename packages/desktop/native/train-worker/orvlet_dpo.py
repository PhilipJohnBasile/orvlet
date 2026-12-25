# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Preference loss and batches for the existing local Train and export worker."""
import json
from pathlib import Path

import mlx.core as mx
import mlx.nn as nn
import mlx.optimizers as optim
import numpy as np


def answer_logps(model, tokens, offsets, lengths, fused_head=False):
    """Sum answer log probabilities, excluding prompt tokens and padding."""
    if fused_head:
        # Row 2700: tile the head projection so the full logits tensor is never built. A quantized or
        # LoRA-wrapped head has no dense matrix to pass through autograd; those models keep the
        # full-logits path (full fine-tuning already refuses quantized weights).
        from orvlet_fused_head import fused_answer_logps
        tiled = fused_answer_logps(model, tokens, offsets, lengths)
        if tiled is not None:
            return tiled
    logits = model(tokens[:, :-1]).astype(mx.float32)
    losses = nn.losses.cross_entropy(logits, tokens[:, 1:])
    positions = mx.arange(1, tokens.shape[1])
    mask = (positions >= offsets[:, None]) & (positions < lengths[:, None])
    return -(losses * mask).sum(axis=1), mask.sum()


def preference_loss(model, tokens, metadata, beta=0.1, objective="dpo", fused_head=False):
    offsets, lengths, reference = metadata
    scores, count = answer_logps(model, tokens, offsets, lengths, fused_head)
    if objective != "dpo":
        # Row 2794: the other objectives share the pair layout and differ only in the loss.
        from orvlet_preference_objectives import objective_loss
        answer_tokens = (lengths - offsets).astype(mx.float32)
        return objective_loss(objective, scores[0::2], scores[1::2], reference[0::2], reference[1::2],
                              answer_tokens[0::2], answer_tokens[1::2], beta), count
    # Alternating chosen/rejected rows; reference scores have the same ordering.
    ratios = scores - reference
    margin = beta * (ratios[0::2] - ratios[1::2])
    return mx.logaddexp(mx.zeros_like(margin), -margin).mean(), count


def prepare_dataset(directory, tokenizer, model, max_length):
    """Evaluate the immutable base reference before adapters are attached or resumed."""
    model.eval()
    datasets, lengths = [], []
    eos = tokenizer.eos_token_id
    if eos is None:
        raise ValueError("DPO requires a tokenizer with an end-of-sequence token.")
    for name in ("train", "valid"):
        rows, original_lengths = [], []
        path = Path(directory) / (name + ".jsonl")
        lines = path.read_text(encoding="utf-8").splitlines() if path.exists() else []
        for line_number, line in enumerate(lines, 1):
            value = json.loads(line)
            if any(not isinstance(value.get(key), str) or not value[key].strip() for key in ("prompt", "chosen", "rejected")):
                raise ValueError(f"{name} line {line_number}: DPO needs prompt, chosen and rejected strings.")
            if value["chosen"] == value["rejected"]:
                raise ValueError(f"{name} line {line_number}: chosen and rejected must differ.")
            prompt = tokenizer.apply_chat_template([{"role": "user", "content": value["prompt"]}], tokenize=True, add_generation_prompt=True)
            if not prompt or len(prompt) >= max_length - 1:
                raise ValueError(f"{name} line {line_number}: prompt leaves no answer tokens within the sequence limit.")
            pair, reference = [], []
            for key in ("chosen", "rejected"):
                sequence = list(prompt) + tokenizer.encode(value[key], add_special_tokens=False) + [eos]
                original_lengths.append(len(sequence))
                sequence = sequence[:max_length]
                scores, _ = answer_logps(model, mx.array([sequence]), mx.array([len(prompt)]), mx.array([len(sequence)]))
                reference.append(float(scores.item()))
                pair.append(sequence)
            if pair[0] == pair[1]:
                raise ValueError(f"{name} line {line_number}: chosen and rejected become identical after tokenization/truncation.")
            rows.append((pair, len(prompt), reference))
        datasets.append(rows)
        lengths.append(original_lengths)
    return datasets[0], datasets[1], lengths[0], lengths[1]


def _pair_batch(rows):
    sequences = [sequence for pair, _, _ in rows for sequence in pair]
    lengths = [len(sequence) for sequence in sequences]
    tokens = np.zeros((len(sequences), max(lengths)), dtype=np.int32)
    for index, sequence in enumerate(sequences):
        tokens[index, :len(sequence)] = sequence
    offsets = [offset for _, offset, _ in rows for _ in range(2)]
    reference = [score for _, _, scores in rows for score in scores]
    return mx.array(tokens), (mx.array(offsets), mx.array(lengths), mx.array(reference))


def iterate_pairs(dataset, batch_size, max_seq_length, loop=False, seed=None, comm_group=None):
    if comm_group is not None and comm_group.size() != 1:
        raise ValueError("Orvlet DPO runs on one local worker.")
    if len(dataset) < batch_size:
        raise ValueError("DPO needs at least one full batch of preference pairs.")
    if seed is not None:
        np.random.seed(seed)
    while True:
        order = np.random.permutation(len(dataset))
        for start in range(0, len(order) - batch_size + 1, batch_size):
            yield _pair_batch([dataset[index] for index in order[start:start + batch_size]])
        if not loop:
            break


class PairBatchOrder:
    """Deterministic, restartable preference-pair order: one seeded shuffle per epoch (exact resume)."""

    def __init__(self, dataset, batch_size, max_seq_length, data_seed):
        if len(dataset) < batch_size:
            raise ValueError("DPO needs at least one full batch of preference pairs.")
        self.dataset = dataset
        self.batch_size = int(batch_size)
        self.data_seed = int(data_seed)
        self.batches_per_epoch = len(dataset) // self.batch_size

    def permutation(self, epoch):
        return np.random.default_rng([self.data_seed & 0xFFFFFFFF, int(epoch)]).permutation(len(self.dataset))

    def iterate(self, start_batch=0):
        epoch, position = divmod(int(start_batch), self.batches_per_epoch)
        while True:
            order = self.permutation(epoch)
            for slot in range(position, self.batches_per_epoch):
                start = slot * self.batch_size
                yield _pair_batch([self.dataset[int(index)] for index in order[start:start + self.batch_size]])
            epoch += 1
            position = 0


def train_dpo(args, model, train_set, valid_set, callback, beta, train_loop=None, exact_state=None, objective="dpo"):
    from mlx_lm.tuner.trainer import TrainingArgs, train
    from orvlet_gradient_training import build_optimizer
    from orvlet_training_modes import configure_trainable

    mx.random.seed(args.seed)
    configure_trainable(args, model, "dpo")
    directory = Path(args.adapter_path)
    (directory / "adapter_config.json").write_text(json.dumps(vars(args), indent=2), encoding="utf-8")
    settings = TrainingArgs(batch_size=args.batch_size, iters=args.iters, val_batches=args.val_batches,
        steps_per_report=args.steps_per_report, steps_per_eval=args.steps_per_eval,
        steps_per_save=args.save_every, adapter_file=directory / "adapters.safetensors",
        max_seq_length=args.max_seq_length, grad_checkpoint=args.grad_checkpoint,
        grad_accumulation_steps=args.grad_accumulation_steps)
    trainer = train_loop or train
    optimizer = build_optimizer(args)
    extra = {}
    if exact_state is not None and exact_state.enabled and train_loop is not None:
        exact_state.order_factory = PairBatchOrder
        if exact_state.resume_request is not None:
            exact_state.apply_resume_request(optimizer, model)
        extra = {"exact_state": exact_state}
    trainer(model=model, optimizer=optimizer, train_dataset=train_set,
        val_dataset=valid_set, args=settings, loss=lambda m, t, meta: preference_loss(m, t, meta, beta, objective, bool(getattr(args, "fused_head", False))),
        iterate_batches=iterate_pairs, training_callback=callback, **extra)
