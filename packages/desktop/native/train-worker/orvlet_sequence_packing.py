# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Independent, block-causal sequence packing for the local SFT worker."""

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
import json
import math
from pathlib import Path
import sys

import numpy as np


@dataclass(frozen=True)
class PackedSequence:
    # Keep references to mlx-lm's tokenized cache rows instead of duplicating token ids or labels.
    samples: tuple[tuple[int, object, int], ...]

    @property
    def length(self):
        return sum(len(tokens) for _, tokens, _ in self.samples)

    @property
    def example_indices(self):
        return tuple(index for index, _, _ in self.samples)


_ACTIVE_ATTENTION_MASK = ContextVar("orvlet_packed_attention_mask", default=None)
PACKED_ATTENTION_MASK_MAX_BYTES = 256 * 1024 * 1024


def pack_examples(examples, max_sequence_length, minimum_packs=0):
    """Best-fit-decreasing pack of `(tokens, prompt_offset)` samples without joining labels."""
    if not isinstance(max_sequence_length, int) or max_sequence_length < 2:
        raise ValueError("Packed sequence length must be at least two tokens.")
    if not isinstance(minimum_packs, int) or minimum_packs < 0:
        raise ValueError("Minimum packed batch count must be a non-negative integer.")

    prepared = []
    for index, item in enumerate(examples):
        if not isinstance(item, (tuple, list)) or len(item) != 2:
            raise ValueError(f"Training example {index + 1} has an invalid token and prompt-offset pair.")
        tokens, prompt_offset = item
        if not isinstance(prompt_offset, int) or isinstance(prompt_offset, bool) or prompt_offset < 0:
            raise ValueError(f"Training example {index + 1} has an invalid prompt-loss offset.")
        sample = tokens[:max_sequence_length] if len(tokens) > max_sequence_length else tokens
        if len(sample) < 2:
            raise ValueError(f"Training example {index + 1} has fewer than two tokens after truncation.")
        offset = min(prompt_offset, len(sample))
        if max(1, offset) >= len(sample):
            raise ValueError(f"Training example {index + 1} has no trainable target tokens after prompt masking.")
        prepared.append((index, sample, offset))

    if minimum_packs > len(prepared):
        raise ValueError(
            f"Dataset has {len(prepared)} examples, fewer than the packed batch size {minimum_packs}."
        )

    # Preserve enough rows for the requested batch size even when many short samples fit together.
    ordered = sorted(prepared, key=lambda item: (-len(item[1]), item[0]))
    bins = []
    used = []
    for index, tokens, offset in ordered:
        if len(bins) < minimum_packs:
            bins.append([(index, tokens, offset)])
            used.append(len(tokens))
            continue

        choices = [
            (max_sequence_length - used[bin_index] - len(tokens), bin_index)
            for bin_index in range(len(bins))
            if used[bin_index] + len(tokens) <= max_sequence_length
        ]
        if choices:
            _, selected = min(choices)
            bins[selected].append((index, tokens, offset))
            used[selected] += len(tokens)
        else:
            bins.append([(index, tokens, offset)])
            used.append(len(tokens))

    packed = []
    for rows in bins:
        packed.append(PackedSequence(tuple(rows)))
    return packed


def block_causal_attention_mask(segment_ids, window_size=None):
    """Return `[batch, 1, query, key]` bool masks with causal attention isolated by segment."""
    segments = np.asarray(segment_ids)
    if segments.ndim != 2 or segments.shape[1] < 1:
        raise ValueError("Packed attention needs a two-dimensional non-empty segment array.")
    if window_size is not None and (not isinstance(window_size, int) or window_size < 1):
        raise ValueError("Packed attention window must be a positive integer.")
    positions = np.arange(segments.shape[1])
    causal = positions[:, None] >= positions[None, :]
    if window_size is not None:
        causal &= positions[:, None] < positions[None, :] + window_size
    allowed = segments[:, :, None] == segments[:, None, :]
    allowed &= causal[None, :, :]
    return allowed[:, None, :, :]


@contextmanager
def use_packed_attention_mask(mask):
    token = _ACTIVE_ATTENTION_MASK.set(mask)
    try:
        yield
    finally:
        _ACTIVE_ATTENTION_MASK.reset(token)


def _model_modules(model):
    named_modules = getattr(model, "named_modules", None)
    if not callable(named_modules):
        return []
    return list(named_modules())


# mlx-lm implementations whose only token mixer is softmax self-attention reached through
# `create_attention_mask`, verified to give packed losses equal to unpacked examples
# (specs/train-sequence-packing-v153-row-1109.md, "Model support"). Recurrent, state-space,
# convolutional or linear-attention mixers carry state across segment boundaries that an attention
# mask cannot isolate, so any other implementation is refused rather than guessed at.
PACKED_ATTENTION_MODEL_MODULES = frozenset(
    {"mlx_lm.models.llama", "mlx_lm.models.qwen2", "mlx_lm.models.qwen3"}
)
_SHARED_MODEL_MODULES = frozenset({"mlx_lm.models.rope_utils", "mlx_lm.models.activations", "mlx_lm.models.base"})


def _packed_model_error(model, named_modules):
    implementation = type(model).__module__
    component_modules = {type(module).__module__ for _, module in named_modules}
    foreign = sorted(
        name for name in component_modules
        if name.startswith("mlx_lm.models.") and name not in PACKED_ATTENTION_MODEL_MODULES | _SHARED_MODEL_MODULES
    )
    if implementation not in PACKED_ATTENTION_MODEL_MODULES or foreign:
        architecture = getattr(model, "model_type", None) or implementation.rsplit(".", 1)[-1]
        return (
            f"Sequence packing is not supported for the {architecture} architecture. It is verified only for "
            "dense-attention Llama, Mistral, Qwen2 and Qwen3 models, because recurrent or linear-attention "
            "layers would leak state between packed examples. Turn off sequence packing to train this model unpacked."
        )

    names = [(str(name) + "." + type(module).__name__).casefold() for name, module in named_modules]
    if not any("rope" in name or "rotary" in name for name in names):
        return "Sequence packing requires a model with rotary position embeddings."
    absolute_position_names = ("position_embedding", "embed_positions", ".wpe", "learned_position")
    if any(any(term in name for term in absolute_position_names) for name in names):
        return "Sequence packing is unavailable for models with learned absolute position embeddings."

    configs = [getattr(model, "args", None), getattr(getattr(model, "model", None), "args", None)]
    for config in configs:
        scaling = getattr(config, "rope_scaling", None)
        if isinstance(scaling, dict):
            scaling_type = str(scaling.get("type", scaling.get("rope_type", ""))).casefold()
            if scaling_type in {"dynamic", "dynamic_ntk", "longrope"}:
                return "Sequence packing is unavailable for position scaling that changes with sequence length."
    return None


@contextmanager
def packed_attention_support(model):
    """Temporarily route this model's mlx-lm causal-mask calls to the current packed mask."""
    named_modules = _model_modules(model)
    error = _packed_model_error(model, named_modules)
    if error:
        raise ValueError(error)

    patches = []
    visited = set()
    for _, component in named_modules:
        module_name = type(component).__module__
        if not module_name.startswith("mlx_lm.models") or module_name in visited:
            continue
        visited.add(module_name)
        module = sys.modules.get(module_name)
        original = getattr(module, "create_attention_mask", None) if module is not None else None
        if not callable(original):
            continue

        def packed_mask(hidden, *args, _original=original, **kwargs):
            attention_mask = _ACTIVE_ATTENTION_MASK.get()
            if attention_mask is None:
                return _original(hidden, *args, **kwargs)

            cache = args[0] if args else kwargs.get("cache")
            if cache is not None:
                raise ValueError("Packed training cannot use a cached attention state.")
            if len(hidden.shape) < 2 or tuple(attention_mask.shape) != (
                hidden.shape[0], 1, hidden.shape[1], hidden.shape[1]
            ):
                raise ValueError("Packed attention mask does not match the model input shape.")

            window_size = args[1] if len(args) > 1 else kwargs.get("window_size")
            if window_size is not None:
                import mlx.core as mx

                positions = mx.arange(hidden.shape[1])
                window = positions[:, None] < positions[None, :] + window_size
                attention_mask = attention_mask & window[None, None, :, :]
            return attention_mask

        patches.append((module, original))
        module.create_attention_mask = packed_mask

    if not patches:
        raise ValueError("Sequence packing requires the model's mlx-lm causal-attention mask path.")
    try:
        yield
    finally:
        for module, original in reversed(patches):
            module.create_attention_mask = original


def packed_sft_loss(model, tokens, attention_mask, target_mask):
    """The mlx-lm trainer loss with independent-sample attention and prompt-aware labels."""
    import mlx.core as mx
    import mlx.nn as nn

    inputs = tokens[:, :-1]
    targets = tokens[:, 1:]
    with use_packed_attention_mask(attention_mask):
        logits = model(inputs)
    losses = nn.losses.cross_entropy(logits, targets)
    token_count = target_mask.sum()
    loss = (losses * target_mask).astype(mx.float32).sum() / mx.maximum(token_count, 1)
    return loss, token_count


def iterate_packed_batches(
    dataset, batch_size, max_seq_length, loop=False, seed=None, comm_group=None
):
    """Pack cached mlx-lm `(tokens, prompt_offset)` rows and yield trainer-compatible batches."""
    import mlx.core as mx

    if comm_group is not None and comm_group.size() != 1:
        raise ValueError("Orvlet sequence packing runs on one local worker.")
    if len(dataset) < batch_size:
        raise ValueError(
            f"Dataset must have at least batch_size={batch_size} examples but only has {len(dataset)}."
        )
    examples = [dataset[index] for index in range(len(dataset))]
    packed = pack_examples(examples, max_seq_length, minimum_packs=batch_size)

    if seed:
        np.random.seed(seed)
    while True:
        order = np.random.permutation(len(packed))
        for start in range(0, len(order), batch_size):
            rows = [packed[int(index)] for index in order[start : start + batch_size]]
            yield _packed_batch(rows, batch_size, max_seq_length)
        if not loop:
            break


def _packed_batch(rows, batch_size, max_seq_length):
    import mlx.core as mx

    width = min(max_seq_length, 32 * math.ceil(max(row.length for row in rows) / 32))
    # Bound the host mask, the causal/window planes and possible MLX mask copies together.
    mask_bytes = (3 * batch_size + 2) * (width - 1) ** 2 * np.dtype(np.bool_).itemsize
    if mask_bytes > PACKED_ATTENTION_MASK_MAX_BYTES:
        raise ValueError(
            "Packed attention mask and temporary would exceed the 256 MiB memory limit; lower batch size or maximum sequence length."
        )
    tokens = np.zeros((batch_size, width), dtype=np.int32)
    segments = np.zeros((batch_size, width), dtype=np.int32)
    targets = np.zeros((batch_size, width), dtype=np.bool_)
    for row_index, row in enumerate(rows):
        cursor = 0
        for segment, (_, sample, prompt_offset) in enumerate(row.samples):
            length = len(sample)
            tokens[row_index, cursor : cursor + length] = sample
            segments[row_index, cursor : cursor + length] = segment
            target_start = cursor + max(1, prompt_offset)
            targets[row_index, target_start : cursor + length] = True
            cursor += length
        if cursor < width:
            segments[row_index, cursor:] = max(0, len(row.samples) - 1)

    # Keep a fixed batch axis for mlx-lm's compiled step. Empty rows have no loss.
    for row_index in range(len(rows), batch_size):
        tokens[row_index, :2] = 0
        segments[row_index, :2] = 0
    attention = block_causal_attention_mask(segments[:, :-1])
    return mx.array(tokens), mx.array(attention), mx.array(targets[:, 1:])


class PackedBatchOrder:
    """Deterministic, restartable order over packed rows: one seeded shuffle per epoch (exact resume)."""

    def __init__(self, dataset, batch_size, max_seq_length, data_seed):
        if len(dataset) < batch_size:
            raise ValueError(
                f"Dataset must have at least batch_size={batch_size} examples but only has {len(dataset)}."
            )
        self.batch_size = int(batch_size)
        self.max_seq_length = int(max_seq_length)
        self.data_seed = int(data_seed)
        self.packed = pack_examples([dataset[index] for index in range(len(dataset))], max_seq_length, minimum_packs=batch_size)
        self.batches_per_epoch = math.ceil(len(self.packed) / self.batch_size)

    def permutation(self, epoch):
        return np.random.default_rng([self.data_seed & 0xFFFFFFFF, int(epoch)]).permutation(len(self.packed))

    def iterate(self, start_batch=0):
        epoch, position = divmod(int(start_batch), self.batches_per_epoch)
        while True:
            order = self.permutation(epoch)
            for slot in range(position, self.batches_per_epoch):
                start = slot * self.batch_size
                rows = [self.packed[int(index)] for index in order[start : start + self.batch_size]]
                yield _packed_batch(rows, self.batch_size, self.max_seq_length)
            epoch += 1
            position = 0


def train_sft_with_packing(args, model, train_set, valid_set, training_callback=None, training_loop=None, exact_state=None):
    """Use mlx-lm's public trainer with its stock SFT setup, loss and batch extension points."""
    import mlx.core as mx
    from mlx_lm.tuner.datasets import CacheDataset
    from mlx_lm.tuner.trainer import TrainingArgs, train
    from orvlet_training_modes import configure_trainable

    mx.random.seed(args.seed)
    if args.fine_tune_type not in ("lora", "dora"):
        raise ValueError("Packed SFT supports LoRA and DoRA fine-tuning.")
    configure_trainable(args, model, "sft")

    adapter_path = Path(args.adapter_path)
    adapter_path.mkdir(parents=True, exist_ok=True)
    (adapter_path / "adapter_config.json").write_text(
        json.dumps(vars(args), indent=2), encoding="utf-8"
    )
    settings = TrainingArgs(
        batch_size=args.batch_size,
        iters=args.iters,
        val_batches=args.val_batches,
        steps_per_report=args.steps_per_report,
        steps_per_eval=args.steps_per_eval,
        steps_per_save=args.save_every,
        adapter_file=adapter_path / "adapters.safetensors",
        max_seq_length=args.max_seq_length,
        grad_checkpoint=args.grad_checkpoint,
        grad_accumulation_steps=args.grad_accumulation_steps,
        clear_cache_threshold=args.clear_cache_threshold,
    )
    from orvlet_gradient_training import build_optimizer

    trainer = training_loop or train
    optimizer = build_optimizer(args)
    extra = {}
    if exact_state is not None and exact_state.enabled and training_loop is not None:
        exact_state.order_factory = PackedBatchOrder
        if exact_state.resume_request is not None:
            exact_state.apply_resume_request(optimizer, model)
        extra = {"exact_state": exact_state}
    with packed_attention_support(model):
        return trainer(
            model=model,
            optimizer=optimizer,
            **extra,
            train_dataset=CacheDataset(train_set),
            val_dataset=CacheDataset(valid_set),
            args=settings,
            loss=packed_sft_loss,
            iterate_batches=iterate_packed_batches,
            training_callback=training_callback,
        )


# ── Multi-view AST-boundary FIM slicing & Quadruple Hybrid Document Isolation ──

FIM_VIEWS = ("single_line", "statement", "block_body")

_LANGUAGE_ALIASES = {
    "py": "python",
    "python": "python",
    "ts": "typescript",
    "typescript": "typescript",
    "tsx": "tsx",
    "js": "javascript",
    "javascript": "javascript",
    "jsx": "javascript",
    "swift": "swift",
    "rs": "rust",
    "rust": "rust",
    "go": "go",
    "golang": "go",
    "cpp": "cpp",
    "c++": "cpp",
    "cc": "cpp",
    "cxx": "cpp",
    "c": "c",
    "java": "java",
}

_DELIM_OPEN_TO_CLOSE = {"(": ")", "[": "]", "{": "}"}
_DELIM_CLOSE_TO_OPEN = {")": "(", "]": "[", "}": "{"}


@dataclass(frozen=True)
class FimSlice:
    prefix: str
    middle: str
    suffix: str
    view: str
    language: str
    start_byte: int
    end_byte: int
    node_kind: str
    backend: str


@dataclass(frozen=True)
class ChunkDocReset:
    chunk_size: int
    padded_length: int
    intra_chunk_mask: np.ndarray
    inter_chunk_reset: np.ndarray
    chunk_state_survival: np.ndarray
    token_state_reset: np.ndarray


@dataclass(frozen=True)
class HybridIsolationMasks:
    doc_ids: np.ndarray
    reset_conv: np.ndarray
    chunk_doc_reset: ChunkDocReset
    attention_mask: np.ndarray
    position_ids: np.ndarray
    mtp_valid: np.ndarray


def _normalize_language(language):
    key = str(language or "").strip().lower().lstrip(".")
    return _LANGUAGE_ALIASES.get(key, key or "typescript")


def _scan_lexical_structure(text, language="typescript"):
    """Lexes comments, strings (including ``${...}`` / ``\\(...)`` interpolations), and balanced delimiters."""
    lang = _normalize_language(language)
    is_python = lang == "python"
    nested_block_comments = lang in ("swift", "rust")
    n = len(text)
    i = 0
    stack = []
    pairs = []
    protected_spans = []
    top_semicolons = []
    top_newlines = []
    unbalanced = False
    unclosed_string = False
    unclosed_comment = False
    interp_brace_depths = []
    interp_paren_depths = []

    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""

        # Line comments
        if is_python and ch == "#":
            start = i
            newline_pos = text.find("\n", i)
            i = n if newline_pos < 0 else newline_pos
            protected_spans.append((start, i))
            continue
        if not is_python and ch == "/" and nxt == "/":
            start = i
            newline_pos = text.find("\n", i + 2)
            i = n if newline_pos < 0 else newline_pos
            protected_spans.append((start, i))
            continue

        # Block comments
        if not is_python and ch == "/" and nxt == "*":
            start = i
            i += 2
            depth = 1
            while i < n and depth > 0:
                if nested_block_comments and i + 1 < n and text[i] == "/" and text[i + 1] == "*":
                    depth += 1
                    i += 2
                elif i + 1 < n and text[i] == "*" and text[i + 1] == "/":
                    depth -= 1
                    i += 2
                else:
                    i += 1
            if depth > 0:
                unclosed_comment = True
            protected_spans.append((start, i))
            continue

        # Triple-quoted strings (Python & Swift)
        if (is_python and text[i : i + 3] in ('"""', "'''")) or (lang == "swift" and text[i : i + 3] == '"""'):
            quote = text[i : i + 3]
            start = i
            i += 3
            closed = False
            while i < n:
                if text[i] == "\\":
                    i += 2
                    continue
                if lang == "swift" and text[i : i + 2] == "\\(":
                    protected_spans.append((start, i + 2))
                    stack.append(("(", i + 1))
                    interp_paren_depths.append((len(stack), quote))
                    i += 2
                    closed = True
                    break
                if text[i : i + 3] == quote:
                    i += 3
                    protected_spans.append((start, i))
                    closed = True
                    break
                i += 1
            if not closed:
                unclosed_string = True
                protected_spans.append((start, n))
            continue

        # Template literals with ${...} in JS/TS
        if lang in ("typescript", "tsx", "javascript") and ch == "`":
            start = i
            i += 1
            closed = False
            while i < n:
                if text[i] == "\\":
                    i += 2
                    continue
                if text[i : i + 2] == "${":
                    protected_spans.append((start, i + 2))
                    stack.append(("{", i + 1))
                    interp_brace_depths.append(len(stack))
                    i += 2
                    closed = True
                    break
                if text[i] == "`":
                    i += 1
                    protected_spans.append((start, i))
                    closed = True
                    break
                i += 1
            if not closed:
                unclosed_string = True
                protected_spans.append((start, n))
            continue

        # Single / double quoted strings (handling Rust lifetimes `'a`)
        if ch in ('"', "'") or (lang == "go" and ch == "`"):
            if lang == "rust" and ch == "'":
                # Character literal is `'x'` or `'\x'`; `'ident` without closing `'` is a lifetime.
                if i + 2 < n and text[i + 1] != "\\" and text[i + 2] == "'":
                    protected_spans.append((i, i + 3))
                    i += 3
                    continue
                if i + 3 < n and text[i + 1] == "\\":
                    close_q = text.find("'", i + 2)
                    if 0 <= close_q <= i + 8:
                        protected_spans.append((i, close_q + 1))
                        i = close_q + 1
                        continue
                i += 1
                continue

            quote = ch
            start = i
            i += 1
            closed = False
            while i < n:
                if quote != "`" and text[i] == "\\":
                    if lang == "swift" and text[i : i + 2] == "\\(":
                        protected_spans.append((start, i + 2))
                        stack.append(("(", i + 1))
                        interp_paren_depths.append((len(stack), quote))
                        i += 2
                        closed = True
                        break
                    i += 2
                    continue
                if text[i] == quote:
                    i += 1
                    protected_spans.append((start, i))
                    closed = True
                    break
                if quote in ('"', "'") and text[i] == "\n" and not is_python:
                    unclosed_string = True
                    protected_spans.append((start, i))
                    closed = True
                    break
                i += 1
            if not closed:
                unclosed_string = True
                protected_spans.append((start, n))
            continue

        # Delimiters
        if ch in _DELIM_OPEN_TO_CLOSE:
            stack.append((ch, i))
            i += 1
            continue

        if ch in _DELIM_CLOSE_TO_OPEN:
            expected_open = _DELIM_CLOSE_TO_OPEN[ch]
            if not stack or stack[-1][0] != expected_open:
                unbalanced = True
                i += 1
                continue
            # Resume template literal `${...}` or Swift `\(... )` string if matching interpolation delimiter closed.
            if ch == "}" and interp_brace_depths and interp_brace_depths[-1] == len(stack):
                interp_brace_depths.pop()
                _, open_pos = stack.pop()
                pairs.append((open_pos, i, "{", "}", len(stack)))
                start = i
                i += 1
                closed = False
                while i < n:
                    if text[i] == "\\":
                        i += 2
                        continue
                    if text[i : i + 2] == "${":
                        protected_spans.append((start, i + 2))
                        stack.append(("{", i + 1))
                        interp_brace_depths.append(len(stack))
                        i += 2
                        closed = True
                        break
                    if text[i] == "`":
                        i += 1
                        protected_spans.append((start, i))
                        closed = True
                        break
                    i += 1
                if not closed:
                    unclosed_string = True
                    protected_spans.append((start, n))
                continue

            if ch == ")" and interp_paren_depths and interp_paren_depths[-1][0] == len(stack):
                _, quote = interp_paren_depths.pop()
                _, open_pos = stack.pop()
                pairs.append((open_pos, i, "(", ")", len(stack)))
                start = i
                i += 1
                closed = False
                while i < n:
                    if text[i] == "\\":
                        if text[i : i + 2] == "\\(":
                            protected_spans.append((start, i + 2))
                            stack.append(("(", i + 1))
                            interp_paren_depths.append((len(stack), quote))
                            i += 2
                            closed = True
                            break
                        i += 2
                        continue
                    if text[i : i + len(quote)] == quote:
                        i += len(quote)
                        protected_spans.append((start, i))
                        closed = True
                        break
                    i += 1
                if not closed:
                    unclosed_string = True
                    protected_spans.append((start, n))
                continue

            open_ch, open_pos = stack.pop()
            pairs.append((open_pos, i, open_ch, ch, len(stack)))
            i += 1
            continue

        if ch == ";":
            top_semicolons.append((i, len(stack), stack[-1][0] if stack else None, stack[-1][1] if stack else -1))
        elif ch == "\n":
            top_newlines.append((i, len(stack), stack[-1][0] if stack else None, stack[-1][1] if stack else -1))
        i += 1

    if stack:
        unbalanced = True

    return {
        "balanced": (not unbalanced) and (not unclosed_string) and (not unclosed_comment),
        "unbalanced_delimiters": unbalanced,
        "unclosed_string": unclosed_string,
        "unclosed_comment": unclosed_comment,
        "pairs": pairs,
        "protected_spans": protected_spans,
        "semicolons": top_semicolons,
        "newlines": top_newlines,
    }


def verify_brace_balance(snippet, language="typescript"):
    """True iff ``snippet`` has balanced ``()``, ``[]``, ``{}`` and no sheared string or comment literal."""
    scan = _scan_lexical_structure(snippet, language=language)
    return bool(scan["balanced"])


def _cuts_protected_span(protected_spans, cut_index):
    for start, end in protected_spans:
        if start < cut_index < end:
            return True
    return False


def is_clean_fim_slice(prefix, middle, suffix, language="typescript", full_scan=None):
    """Verifies byte-exactness, non-empty middle, balanced delimiters, and no cut inside strings/comments."""
    if not middle or not middle.strip():
        return False
    if not verify_brace_balance(middle, language=language):
        return False
    source = prefix + middle + suffix
    scan = full_scan if full_scan is not None else _scan_lexical_structure(source, language=language)
    cut_start = len(prefix)
    cut_end = cut_start + len(middle)
    if _cuts_protected_span(scan["protected_spans"], cut_start):
        return False
    if _cuts_protected_span(scan["protected_spans"], cut_end):
        return False
    return True


def compute_fim_shear_rate(slices, language=None):
    """Measures delimiter/string shear rate and byte-exact reconstruction across ``FimSlice`` or dicts."""
    items = list(slices)
    if not items:
        return {"total": 0, "sheared": 0, "shearRate": 0.0, "byteExact": 0}
    sheared = 0
    byte_exact = 0
    for item in items:
        prefix = item.prefix if isinstance(item, FimSlice) else item["prefix"]
        middle = item.middle if isinstance(item, FimSlice) else item["middle"]
        suffix = item.suffix if isinstance(item, FimSlice) else item["suffix"]
        lang = language or (item.language if isinstance(item, FimSlice) else item.get("language", "typescript"))
        reconstructed = (prefix + middle + suffix).encode("utf-8")
        expected_len = len(prefix.encode("utf-8")) + len(middle.encode("utf-8")) + len(suffix.encode("utf-8"))
        if len(reconstructed) == expected_len:
            byte_exact += 1
        if not is_clean_fim_slice(prefix, middle, suffix, language=lang):
            sheared += 1
    return {
        "total": len(items),
        "sheared": sheared,
        "shearRate": sheared / len(items),
        "byteExact": byte_exact,
    }


def naive_midpoint_fim_slices(source, language="typescript", num_cuts=5, span_fraction=0.25):
    """Baseline line/character midpoint slicer (negative control illustrating brace shearing on nested code)."""
    lang = _normalize_language(language)
    lines = source.splitlines(keepends=True)
    results = []
    if len(lines) >= 4:
        win = max(1, int(round(len(lines) * span_fraction)))
        step = max(1, (len(lines) - win) // max(1, num_cuts))
        for idx in range(1, len(lines) - win, step):
            prefix = "".join(lines[:idx])
            middle = "".join(lines[idx : idx + win])
            suffix = "".join(lines[idx + win :])
            start_b = len(prefix.encode("utf-8"))
            end_b = start_b + len(middle.encode("utf-8"))
            results.append(
                FimSlice(
                    prefix=prefix,
                    middle=middle,
                    suffix=suffix,
                    view="naive_midpoint",
                    language=lang,
                    start_byte=start_b,
                    end_byte=end_b,
                    node_kind="midpoint_window",
                    backend="naive_midpoint",
                )
            )
            if len(results) >= num_cuts:
                break
    return results


def _get_offline_tree_sitter_parser(lang):
    """Returns a local ``tree_sitter.Parser`` for ``lang`` without ever downloading grammars over the network."""
    try:
        import tree_sitter  # noqa: F401
    except ImportError:
        return None

    try:
        import importlib

        standalone = importlib.import_module(f"tree_sitter_{lang}")
        lang_fn = getattr(standalone, "language", None)
        if callable(lang_fn):
            from tree_sitter import Language, Parser

            language_obj = Language(lang_fn())
            try:
                return Parser(language_obj)
            except TypeError:
                parser = Parser()
                parser.set_language(language_obj)
                return parser
    except Exception:
        pass

    try:
        import tree_sitter_language_pack as tslp

        downloaded = set(tslp.downloaded_languages())
        if lang in downloaded:
            return tslp.get_parser(lang)
    except Exception:
        return None
    return None


_TS_BLOCK_NODE_TYPES = frozenset(
    {
        "block",
        "statement_block",
        "compound_statement",
        "function_body",
        "class_body",
        "interface_body",
        "enum_body",
        "struct_body",
        "declaration_list",
        "match_block",
        "switch_body",
        "closure_body",
    }
)

_TS_STATEMENT_HINTS = (
    "statement",
    "declaration",
    "definition",
    "assignment",
    "let_declaration",
    "const_block",
    "field_definition",
    "property_declaration",
    "function_item",
    "impl_item",
)

_TS_EXPRESSION_HINTS = (
    "call_expression",
    "binary_expression",
    "return_statement",
    "assignment_expression",
    "lexical_declaration",
    "variable_declaration",
    "property_declaration",
    "short_var_declaration",
)


def _slice_from_bytes(source_bytes, start_byte, end_byte, view, lang, node_kind, backend, full_scan):
    if start_byte < 0 or end_byte <= start_byte or end_byte > len(source_bytes):
        return None
    try:
        prefix = source_bytes[:start_byte].decode("utf-8")
        middle = source_bytes[start_byte:end_byte].decode("utf-8")
        suffix = source_bytes[end_byte:].decode("utf-8")
    except UnicodeDecodeError:
        return None
    if not is_clean_fim_slice(prefix, middle, suffix, language=lang, full_scan=full_scan):
        return None
    return FimSlice(
        prefix=prefix,
        middle=middle,
        suffix=suffix,
        view=view,
        language=lang,
        start_byte=start_byte,
        end_byte=end_byte,
        node_kind=node_kind,
        backend=backend,
    )


def _extract_with_tree_sitter(source, lang, parser, requested_views, max_per_view, full_scan):
    source_bytes = source.encode("utf-8")
    tree = parser.parse(source_bytes)
    buckets = {v: [] for v in FIM_VIEWS}
    seen_spans = {v: set() for v in FIM_VIEWS}

    stack = [tree.root_node]
    while stack:
        node = stack.pop()
        children = list(getattr(node, "children", ()))
        for child in reversed(children):
            stack.append(child)
        if getattr(node, "has_error", False) or getattr(node, "is_missing", False):
            continue
        ntype = str(node.type)
        if node == tree.root_node:
            continue

        # 1. Block body view: inner statements inside `{ ... }` or Python indented `block`
        if "block_body" in requested_views and len(buckets["block_body"]) < max_per_view and ntype in _TS_BLOCK_NODE_TYPES:
            named_children = [
                c for c in children if getattr(c, "is_named", False) and c.type not in ("comment", "line_comment", "block_comment")
            ]
            if named_children:
                b_start = named_children[0].start_byte
                b_end = named_children[-1].end_byte
                if (b_start, b_end) not in seen_spans["block_body"]:
                    cand = _slice_from_bytes(source_bytes, b_start, b_end, "block_body", lang, ntype, "tree_sitter", full_scan)
                    if cand is not None:
                        seen_spans["block_body"].add((b_start, b_end))
                        buckets["block_body"].append(cand)

        # 2. Statement & Single-line views
        is_stmt = any(hint in ntype for hint in _TS_STATEMENT_HINTS)
        is_expr = any(hint in ntype for hint in _TS_EXPRESSION_HINTS)
        if is_stmt or is_expr:
            s_byte, e_byte = int(node.start_byte), int(node.end_byte)
            raw_mid = source_bytes[s_byte:e_byte].decode("utf-8", errors="ignore")
            stripped = raw_mid.strip()
            if len(stripped) < 4:
                continue
            is_one_line = "\n" not in stripped
            if is_one_line and "single_line" in requested_views and len(buckets["single_line"]) < max_per_view:
                if (s_byte, e_byte) not in seen_spans["single_line"]:
                    cand = _slice_from_bytes(source_bytes, s_byte, e_byte, "single_line", lang, ntype, "tree_sitter", full_scan)
                    if cand is not None:
                        seen_spans["single_line"].add((s_byte, e_byte))
                        buckets["single_line"].append(cand)
            if is_stmt and "statement" in requested_views and len(buckets["statement"]) < max_per_view:
                if (s_byte, e_byte) not in seen_spans["statement"]:
                    cand = _slice_from_bytes(source_bytes, s_byte, e_byte, "statement", lang, ntype, "tree_sitter", full_scan)
                    if cand is not None:
                        seen_spans["statement"].add((s_byte, e_byte))
                        buckets["statement"].append(cand)

    out = []
    for view in FIM_VIEWS:
        if view in requested_views:
            out.extend(buckets[view])
    return out


def _extract_with_python_ast(source, requested_views, max_per_view, full_scan):
    import ast

    tree = ast.parse(source)
    source_bytes = source.encode("utf-8")
    lines_bytes = source.splitlines(keepends=True)
    line_byte_offsets = [0]
    for line in lines_bytes:
        line_byte_offsets.append(line_byte_offsets[-1] + len(line.encode("utf-8")))

    def _node_byte_span(node):
        lineno = getattr(node, "lineno", None)
        end_lineno = getattr(node, "end_lineno", None)
        col = getattr(node, "col_offset", None)
        end_col = getattr(node, "end_col_offset", None)
        if None in (lineno, end_lineno, col, end_col):
            return None
        return line_byte_offsets[lineno - 1] + col, line_byte_offsets[end_lineno - 1] + end_col

    buckets = {v: [] for v in FIM_VIEWS}
    seen = {v: set() for v in FIM_VIEWS}

    for node in ast.walk(tree):
        body = getattr(node, "body", None)
        if (
            isinstance(body, list)
            and body
            and not isinstance(node, ast.Module)
            and "block_body" in requested_views
            and len(buckets["block_body"]) < max_per_view
        ):
            first_span = _node_byte_span(body[0])
            last_span = _node_byte_span(body[-1])
            if first_span and last_span:
                span = (first_span[0], last_span[1])
                if span not in seen["block_body"]:
                    cand = _slice_from_bytes(
                        source_bytes, span[0], span[1], "block_body", "python", type(node).__name__ + ".body", "stdlib_ast", full_scan
                    )
                    if cand is not None:
                        seen["block_body"].add(span)
                        buckets["block_body"].append(cand)

        if isinstance(node, ast.stmt):
            span = _node_byte_span(node)
            if span is None:
                continue
            cand_text = source_bytes[span[0] : span[1]].decode("utf-8", errors="ignore").strip()
            if len(cand_text) < 4:
                continue
            if "\n" not in cand_text and "single_line" in requested_views and len(buckets["single_line"]) < max_per_view:
                if span not in seen["single_line"]:
                    cand = _slice_from_bytes(
                        source_bytes, span[0], span[1], "single_line", "python", type(node).__name__, "stdlib_ast", full_scan
                    )
                    if cand is not None:
                        seen["single_line"].add(span)
                        buckets["single_line"].append(cand)
            if "statement" in requested_views and len(buckets["statement"]) < max_per_view:
                if span not in seen["statement"]:
                    cand = _slice_from_bytes(
                        source_bytes, span[0], span[1], "statement", "python", type(node).__name__, "stdlib_ast", full_scan
                    )
                    if cand is not None:
                        seen["statement"].add(span)
                        buckets["statement"].append(cand)

    out = []
    for view in FIM_VIEWS:
        if view in requested_views:
            out.extend(buckets[view])
    return out


def _extract_with_balanced_fallback(source, lang, requested_views, max_per_view, full_scan):
    """Syntax-aware balanced-delimiter and block-statement parser fallback for brace languages."""
    if not full_scan["balanced"]:
        return []
    source_bytes = source.encode("utf-8")
    char_to_byte = [0] * (len(source) + 1)
    running = 0
    for idx, ch in enumerate(source):
        running += len(ch.encode("utf-8"))
        char_to_byte[idx + 1] = running

    buckets = {v: [] for v in FIM_VIEWS}
    seen = {v: set() for v in FIM_VIEWS}

    brace_blocks = sorted(
        [(open_pos, close_pos, depth) for open_pos, close_pos, open_ch, _close_ch, depth in full_scan["pairs"] if open_ch == "{"],
        key=lambda item: (item[0], -item[1]),
    )

    # 1. Block bodies: balanced interior of `{ ... }`
    if "block_body" in requested_views:
        for open_pos, close_pos, _depth in brace_blocks:
            if len(buckets["block_body"]) >= max_per_view:
                break
            inner = source[open_pos + 1 : close_pos]
            l_strip = len(inner) - len(inner.lstrip(" \t\r\n"))
            r_strip = len(inner) - len(inner.rstrip(" \t\r\n"))
            c_start = open_pos + 1 + l_strip
            c_end = close_pos - r_strip
            if c_end <= c_start:
                continue
            b_start, b_end = char_to_byte[c_start], char_to_byte[c_end]
            if (b_start, b_end) in seen["block_body"]:
                continue
            cand = _slice_from_bytes(source_bytes, b_start, b_end, "block_body", lang, "brace_block_body", "fallback", full_scan)
            if cand is not None:
                seen["block_body"].add((b_start, b_end))
                buckets["block_body"].append(cand)

    # 2. Statements & single-line statements within each scope (module root + each `{ ... }` block)
    scopes = [(-1, len(source), 0)] + [(o, c, d + 1) for o, c, d in brace_blocks]
    continuation_prefixes = ("else", "catch", "finally", "where", ".", ",", "?", ":", "&&", "||")
    for scope_open, scope_close, target_depth in scopes:
        region_start = scope_open + 1
        region_end = scope_close
        split_points = []
        for pos, depth, top_ch, top_open in full_scan["semicolons"]:
            if region_start <= pos < region_end and depth == target_depth and (target_depth == 0 or top_open == scope_open):
                split_points.append(pos + 1)
        for pos, depth, top_ch, top_open in full_scan["newlines"]:
            if region_start <= pos < region_end and depth == target_depth and (target_depth == 0 or top_open == scope_open):
                tail_preview = source[pos + 1 : region_end].lstrip(" \t")
                prev_trimmed = source[region_start:pos].rstrip(" \t")
                if not prev_trimmed or prev_trimmed[-1] in (",", "+", "-", "*", "/", "=", "(", "[", "{", "\\", "?"):
                    continue
                if any(tail_preview.startswith(tok) for tok in continuation_prefixes):
                    continue
                split_points.append(pos)

        boundaries = sorted({region_start, region_end, *split_points})
        for idx in range(len(boundaries) - 1):
            raw_s, raw_e = boundaries[idx], boundaries[idx + 1]
            sub = source[raw_s:raw_e]
            ls = len(sub) - len(sub.lstrip(" \t\r\n"))
            rs = len(sub) - len(sub.rstrip(" \t\r\n"))
            cs, ce = raw_s + ls, raw_e - rs
            if ce - cs < 4:
                continue
            snippet = source[cs:ce]
            if snippet.startswith("//") or snippet.startswith("/*"):
                continue
            b_start, b_end = char_to_byte[cs], char_to_byte[ce]
            is_one_line = "\n" not in snippet
            if is_one_line and "single_line" in requested_views and len(buckets["single_line"]) < max_per_view:
                if (b_start, b_end) not in seen["single_line"]:
                    cand = _slice_from_bytes(source_bytes, b_start, b_end, "single_line", lang, "balanced_statement", "fallback", full_scan)
                    if cand is not None:
                        seen["single_line"].add((b_start, b_end))
                        buckets["single_line"].append(cand)
            if "statement" in requested_views and len(buckets["statement"]) < max_per_view:
                if (b_start, b_end) not in seen["statement"]:
                    cand = _slice_from_bytes(source_bytes, b_start, b_end, "statement", lang, "balanced_statement", "fallback", full_scan)
                    if cand is not None:
                        seen["statement"].add((b_start, b_end))
                        buckets["statement"].append(cand)

    out = []
    for view in FIM_VIEWS:
        if view in requested_views:
            out.extend(buckets[view])
    return out


def extract_ast_fim_slices(source, language="typescript", views=FIM_VIEWS, max_slices_per_view=16, backend="auto"):
    """Extracts multi-view AST-boundary FIM slices (``single_line``, ``statement``, ``block_body``) with 0% brace shear.

    ``backend`` may be ``"auto"`` (offline ``tree_sitter`` first, then Python ``ast`` for ``.py`` or the
    balanced-delimiter parser fallback), ``"tree_sitter"``, ``"stdlib_ast"``, or ``"fallback"``.
    """
    if not isinstance(source, str) or not source.strip():
        return []
    requested = tuple(views)
    unknown = [v for v in requested if v not in FIM_VIEWS]
    if unknown:
        raise ValueError("Unknown FIM view(s) %r; expected subset of %s." % (unknown, FIM_VIEWS))
    if backend not in ("auto", "tree_sitter", "stdlib_ast", "fallback"):
        raise ValueError("Unknown FIM parser backend %r." % (backend,))

    lang = _normalize_language(language)
    full_scan = _scan_lexical_structure(source, language=lang)

    if backend in ("auto", "tree_sitter"):
        parser = _get_offline_tree_sitter_parser(lang)
        if parser is not None:
            slices = _extract_with_tree_sitter(source, lang, parser, set(requested), int(max_slices_per_view), full_scan)
            if slices or backend == "tree_sitter":
                return slices
        elif backend == "tree_sitter":
            raise RuntimeError("Offline tree_sitter parser is not available for language %r." % lang)

    if backend == "stdlib_ast" or (backend == "auto" and lang == "python"):
        if lang != "python":
            raise ValueError("stdlib_ast backend supports Python sources only; got %r." % lang)
        return _extract_with_python_ast(source, set(requested), int(max_slices_per_view), full_scan)

    return _extract_with_balanced_fallback(source, lang, set(requested), int(max_slices_per_view), full_scan)


# ── Quadruple Hybrid Document Isolation (conv1d, chunked recurrence, attention, RoPE + MTP) ──


def build_hybrid_isolation_masks(doc_ids, chunk_size=64, mtp_heads=1, window_size=None):
    """Builds all four hybrid document isolation masks/positions over ``doc_ids`` ``[batch, seq_len]`` (or ``[seq_len]``).

    Negative ``doc_id`` values mark right-padding positions and are isolated from all active documents.
    """
    docs = np.asarray(doc_ids, dtype=np.int32)
    if docs.ndim == 1:
        docs = docs[None, :]
    if docs.ndim != 2 or docs.shape[1] < 1:
        raise ValueError("doc_ids must be a 1D or 2D non-empty integer array; got shape %r." % (docs.shape,))
    c_size = int(chunk_size)
    if c_size < 1:
        raise ValueError("chunk_size must be a positive integer; got %r." % (chunk_size,))
    k_mtp = int(mtp_heads)
    if k_mtp < 1:
        raise ValueError("mtp_heads must be at least 1; got %r." % (mtp_heads,))

    batch, seq_len = docs.shape

    # (a) Causal short conv1d reset mask: reset_conv[t] = (t == 0) or (doc_id[t] != doc_id[t - 1])
    reset_conv = np.zeros((batch, seq_len), dtype=np.bool_)
    reset_conv[:, 0] = True
    if seq_len > 1:
        reset_conv[:, 1:] = (docs[:, 1:] != docs[:, :-1]) | (docs[:, 1:] < 0)

    # (b) Intra-chunk & inter-chunk recurrent state reset boundaries
    num_chunks = math.ceil(seq_len / c_size)
    padded_len = num_chunks * c_size
    padded_docs = np.full((batch, padded_len), -1, dtype=np.int32)
    padded_docs[:, :seq_len] = docs
    chunk_docs = padded_docs.reshape(batch, num_chunks, c_size)
    c_pos = np.arange(c_size)
    intra_causal = c_pos[:, None] >= c_pos[None, :]
    intra_chunk_mask = (
        (chunk_docs[:, :, :, None] == chunk_docs[:, :, None, :])
        & (chunk_docs[:, :, :, None] >= 0)
        & intra_causal[None, None, :, :]
    )
    inter_chunk_reset = np.zeros((batch, num_chunks), dtype=np.bool_)
    inter_chunk_reset[:, 0] = True
    if num_chunks > 1:
        inter_chunk_reset[:, 1:] = (chunk_docs[:, 1:, 0] != chunk_docs[:, :-1, c_size - 1]) | (chunk_docs[:, 1:, 0] < 0)
    end_doc = chunk_docs[:, :, c_size - 1 : c_size]
    chunk_state_survival = (chunk_docs == end_doc) & (end_doc >= 0)
    chunk_reset = ChunkDocReset(
        chunk_size=c_size,
        padded_length=padded_len,
        intra_chunk_mask=intra_chunk_mask,
        inter_chunk_reset=inter_chunk_reset,
        chunk_state_survival=chunk_state_survival,
        token_state_reset=reset_conv.copy(),
    )

    # (c) Block-diagonal causal attention mask (excluding negative padding doc_ids)
    q_idx = np.arange(seq_len)
    causal = q_idx[:, None] >= q_idx[None, :]
    if window_size is not None:
        if not isinstance(window_size, int) or window_size < 1:
            raise ValueError("Packed attention window must be a positive integer.")
        causal &= q_idx[:, None] < q_idx[None, :] + window_size
    attn_allowed = (docs[:, :, None] == docs[:, None, :]) & (docs[:, :, None] >= 0) & causal[None, :, :]
    attention_mask = attn_allowed[:, None, :, :]

    # (d) Per-document RoPE position IDs (resetting to 0 at every doc boundary) & MTP supervision mask
    global_pos = np.arange(seq_len, dtype=np.int32)[None, :]
    seg_starts = np.maximum.accumulate(np.where(reset_conv, global_pos, 0), axis=1)
    position_ids = np.where(docs >= 0, global_pos - seg_starts, 0).astype(np.int32)

    mtp_valid = np.zeros((batch, seq_len, k_mtp), dtype=np.bool_)
    for k in range(k_mtp):
        shift = k + 1
        if shift < seq_len:
            mtp_valid[:, : seq_len - shift, k] = (docs[:, : seq_len - shift] >= 0) & (
                docs[:, : seq_len - shift] == docs[:, shift:]
            )

    return HybridIsolationMasks(
        doc_ids=docs,
        reset_conv=reset_conv,
        chunk_doc_reset=chunk_reset,
        attention_mask=attention_mask,
        position_ids=position_ids,
        mtp_valid=mtp_valid,
    )


def isolated_causal_conv1d(x, weight, bias=None, doc_ids=None, reset_conv=None):
    """Depthwise causal short ``conv1d`` over ``x`` ``[batch, seq_len, channels]`` with zero cross-doc tap leak.

    ``weight`` has shape ``[channels, kernel_size]`` (or ``[channels, 1, kernel_size]``) where tap ``kernel_size - 1``
    weights ``x[:, t]`` and tap ``kernel_size - 1 - lag`` weights ``x[:, t - lag]`` only when no document reset
    occurred in ``(t - lag, t]``. Supports both NumPy and MLX arrays.
    """
    is_mlx = type(x).__module__.startswith("mlx")
    if reset_conv is None:
        if doc_ids is None:
            raise ValueError("isolated_causal_conv1d requires doc_ids or reset_conv.")
        masks = build_hybrid_isolation_masks(doc_ids)
        reset_np = masks.reset_conv
        active_np = masks.doc_ids >= 0
    else:
        reset_np = np.asarray(reset_conv, dtype=np.bool_)
        if reset_np.ndim == 1:
            reset_np = reset_np[None, :]
        active_np = np.ones_like(reset_np, dtype=np.bool_) if doc_ids is None else (np.asarray(doc_ids) >= 0)
        if active_np.ndim == 1:
            active_np = active_np[None, :]

    seg_ids = np.cumsum(reset_np.astype(np.int32), axis=1)
    seq_len = seg_ids.shape[1]

    if is_mlx:
        import mlx.core as mx

        w = weight.squeeze(1) if len(weight.shape) == 3 else weight
        w = w.astype(x.dtype)
        kernel_size = int(w.shape[-1])
        out = mx.zeros_like(x)
        for lag in range(kernel_size):
            tap_w = w[:, kernel_size - 1 - lag][None, None, :]
            if lag == 0:
                valid = mx.array(active_np[:, :, None])
                out = out + mx.where(valid, x * tap_w, 0.0)
            elif lag < seq_len:
                same_seg = (seg_ids[:, lag:] == seg_ids[:, :-lag]) & active_np[:, lag:]
                padded_same = np.zeros((seg_ids.shape[0], seq_len, 1), dtype=np.bool_)
                padded_same[:, lag:, 0] = same_seg
                shifted_x = mx.pad(x[:, :-lag, :], [(0, 0), (lag, 0), (0, 0)])
                out = out + mx.where(mx.array(padded_same), shifted_x * tap_w, 0.0)
        if bias is not None:
            out = out + mx.where(mx.array(active_np[:, :, None]), bias.astype(x.dtype)[None, None, :], 0.0)
        return out

    x_arr = np.asarray(x)
    work_dtype = np.float64 if x_arr.dtype == np.float64 else np.float32
    x_arr = x_arr.astype(work_dtype, copy=False)
    w_arr = np.asarray(weight, dtype=work_dtype)
    if w_arr.ndim == 3:
        w_arr = np.squeeze(w_arr, axis=1)
    kernel_size = w_arr.shape[-1]
    out = np.zeros_like(x_arr, dtype=work_dtype)
    for lag in range(kernel_size):
        tap_w = w_arr[:, kernel_size - 1 - lag][None, None, :]
        if lag == 0:
            out += np.where(active_np[:, :, None], x_arr * tap_w, 0.0)
        elif lag < seq_len:
            same_seg = (seg_ids[:, lag:] == seg_ids[:, :-lag]) & active_np[:, lag:]
            out[:, lag:, :] += np.where(same_seg[:, :, None], x_arr[:, :-lag, :] * tap_w, 0.0)
    if bias is not None:
        b_arr = np.asarray(bias, dtype=work_dtype)[None, None, :]
        out += np.where(active_np[:, :, None], b_arr, 0.0)
    return out


def isolated_chunked_linear_recurrence(q, k, v, log_decay, masks_or_doc_ids, chunk_size=64):
    """Chunked linear-attention / GDN recurrence using ``ChunkDocReset`` with exact zero cross-doc leak.

    ``q, k, v`` have shape ``[batch, seq_len, heads, dim]`` and ``log_decay <= 0`` has shape
    ``[batch, seq_len, heads]`` (per-step log retention ``log gamma_t``). Returns ``(outputs, final_state)``
    where every sum and decay product is strictly gated by ``intra_chunk_mask``, ``inter_chunk_reset``,
    and ``chunk_state_survival`` so earlier documents never touch later documents' floating-point accumulators.
    """
    masks = (
        masks_or_doc_ids
        if isinstance(masks_or_doc_ids, HybridIsolationMasks)
        else build_hybrid_isolation_masks(masks_or_doc_ids, chunk_size=chunk_size)
    )
    c_reset = masks.chunk_doc_reset
    c_size = c_reset.chunk_size
    padded_len = c_reset.padded_length
    num_chunks = padded_len // c_size

    q_arr = np.asarray(q)
    work_dtype = np.float64 if q_arr.dtype == np.float64 else np.float32
    q_arr = np.asarray(q, dtype=work_dtype)
    k_arr = np.asarray(k, dtype=work_dtype)
    v_arr = np.asarray(v, dtype=work_dtype)
    ld_arr = np.asarray(log_decay, dtype=work_dtype)

    batch, seq_len, heads, dim = q_arr.shape
    pad_t = padded_len - seq_len
    if pad_t > 0:
        q_arr = np.pad(q_arr, [(0, 0), (0, pad_t), (0, 0), (0, 0)])
        k_arr = np.pad(k_arr, [(0, 0), (0, pad_t), (0, 0), (0, 0)])
        v_arr = np.pad(v_arr, [(0, 0), (0, pad_t), (0, 0), (0, 0)])
        ld_arr = np.pad(ld_arr, [(0, 0), (0, pad_t), (0, 0)])

    q_c = q_arr.reshape(batch, num_chunks, c_size, heads, dim)
    k_c = k_arr.reshape(batch, num_chunks, c_size, heads, dim)
    v_c = v_arr.reshape(batch, num_chunks, c_size, heads, dim)
    ld_c = ld_arr.reshape(batch, num_chunks, c_size, heads)

    outputs = np.zeros_like(v_c, dtype=work_dtype)
    state = np.zeros((batch, heads, dim, dim), dtype=work_dtype)

    for chunk_idx in range(num_chunks):
        # Reset incoming inter-chunk state if chunk starts a new document or padding.
        reset_in = c_reset.inter_chunk_reset[:, chunk_idx][:, None, None, None]
        state = np.where(reset_in, 0.0, state)

        intra_mask = c_reset.intra_chunk_mask[:, chunk_idx]  # [B, C, C]
        # Positions in chunk `chunk_idx` that continue the chunk's first position's document:
        continues_start_doc = intra_mask[:, :, 0] & (~c_reset.inter_chunk_reset[:, chunk_idx][:, None])  # [B, C]

        # Inter-chunk contribution to outputs[:, chunk_idx, i]:
        # Cumulative log-decay from chunk start using ONLY tokens of the continuing start doc.
        start_ld = np.where(continues_start_doc[:, :, None], ld_c[:, chunk_idx], 0.0)
        cum_start_ld = np.cumsum(start_ld, axis=1)  # [B, C, H]
        inter_scale = np.where(continues_start_doc[:, :, None], np.exp(cum_start_ld), 0.0)
        inter_out = np.einsum("bchd,bhde->bche", q_c[:, chunk_idx] * inter_scale[..., None], state)

        # Intra-chunk parallel WY / block-triangular contribution:
        # For each valid pair (i >= j) in the SAME document, decay is exp(sum_{m=j+1}^i ld[m]),
        # computed strictly over tokens m in the same document so prior docs never enter the sum!
        pair_decay = np.zeros((batch, heads, c_size, c_size), dtype=work_dtype)
        for i in range(c_size):
            pair_decay[:, :, i, i] = np.where(intra_mask[:, i, i][:, None], 1.0, 0.0)
            running_ld = np.zeros((batch, heads), dtype=work_dtype)
            for j in range(i - 1, -1, -1):
                same_ij = intra_mask[:, i, j][:, None]
                running_ld = np.where(same_ij, running_ld + ld_c[:, chunk_idx, j + 1], 0.0)
                pair_decay[:, :, i, j] = np.where(same_ij, np.exp(running_ld), 0.0)

        qk = np.einsum("bihd,bjhd->bhij", q_c[:, chunk_idx], k_c[:, chunk_idx])
        weighted = qk * pair_decay
        intra_out = np.einsum("bhij,bjhe->bihe", weighted, v_c[:, chunk_idx])
        outputs[:, chunk_idx] = inter_out + intra_out

        # Outgoing chunk state accumulates ONLY `chunk_state_survival` positions (the end-of-chunk active doc).
        survive = c_reset.chunk_state_survival[:, chunk_idx]  # [B, C]
        entire_chunk_same_doc = continues_start_doc[:, c_size - 1] & survive[:, 0]  # [B]
        survive_ld = np.where(survive[:, :, None], ld_c[:, chunk_idx], 0.0)
        total_chunk_decay = np.where(entire_chunk_same_doc[:, None], np.exp(np.sum(survive_ld, axis=1)), 0.0)
        next_state = state * total_chunk_decay[:, :, None, None]

        # Tail decay from position j to C - 1 over surviving end-of-chunk doc tokens only:
        tail_ld = np.zeros((batch, c_size, heads), dtype=work_dtype)
        acc_tail = np.zeros((batch, heads), dtype=work_dtype)
        for j in range(c_size - 1, -1, -1):
            is_surv = survive[:, j][:, None]
            tail_scale = np.where(is_surv, np.exp(acc_tail), 0.0)
            kv_j = np.einsum("bhd,bhe->bhde", k_c[:, chunk_idx, j] * tail_scale[..., None], v_c[:, chunk_idx, j])
            next_state = next_state + kv_j
            acc_tail = np.where(is_surv, acc_tail + ld_c[:, chunk_idx, j], 0.0)
        state = next_state

    flat_out = outputs.reshape(batch, padded_len, heads, dim)[:, :seq_len]
    return flat_out, state


def apply_per_doc_rope(x, position_ids, theta=10000.0):
    """Applies rotary position embeddings using per-document ``position_ids`` ``[batch, seq_len]``."""
    x_arr = np.asarray(x)
    work_dtype = np.float64 if x_arr.dtype == np.float64 else np.float32
    x_arr = x_arr.astype(work_dtype, copy=False)
    dim = x_arr.shape[-1]
    if dim % 2 != 0:
        raise ValueError("RoPE head dimension must be even; got %d." % dim)
    pos = np.asarray(position_ids, dtype=work_dtype)
    if pos.ndim == 1:
        pos = pos[None, :]
    half = dim // 2
    inv_freq = 1.0 / (work_dtype(theta) ** (np.arange(0, dim, 2, dtype=work_dtype) / work_dtype(dim)))
    angles = pos[:, :, None, None] * inv_freq[None, None, None, :]  # [B, L, 1, D/2]
    cos = np.cos(angles)
    sin = np.sin(angles)
    x_even = x_arr[..., :half]
    x_odd = x_arr[..., half:]
    rotated_even = x_even * cos - x_odd * sin
    rotated_odd = x_even * sin + x_odd * cos
    return np.concatenate([rotated_even, rotated_odd], axis=-1)


def isolated_scaled_dot_product_attention(q, k, v, masks_or_doc_ids, rope_theta=10000.0):
    """Per-document RoPE + block-diagonal causal attention with exact zero cross-document leakage."""
    masks = (
        masks_or_doc_ids
        if isinstance(masks_or_doc_ids, HybridIsolationMasks)
        else build_hybrid_isolation_masks(masks_or_doc_ids)
    )
    q_arr = np.asarray(q)
    work_dtype = np.float64 if q_arr.dtype == np.float64 else np.float32
    q_rot = apply_per_doc_rope(np.asarray(q, dtype=work_dtype), masks.position_ids, theta=rope_theta)
    k_rot = apply_per_doc_rope(np.asarray(k, dtype=work_dtype), masks.position_ids, theta=rope_theta)
    v_arr = np.asarray(v, dtype=work_dtype)

    scale = 1.0 / math.sqrt(q_rot.shape[-1])
    scores = np.einsum("bihd,bjhd->bhij", q_rot, k_rot) * work_dtype(scale)
    allowed = masks.attention_mask  # [B, 1, L, L]
    row_has_valid = np.any(allowed, axis=-1, keepdims=True)
    neg_inf = np.finfo(work_dtype).min
    masked_scores = np.where(allowed, scores, neg_inf)
    row_max = np.where(row_has_valid, np.max(masked_scores, axis=-1, keepdims=True), 0.0)
    exp_scores = np.where(allowed, np.exp(np.where(allowed, scores - row_max, 0.0)), 0.0)
    denom = np.maximum(np.sum(exp_scores, axis=-1, keepdims=True), np.finfo(work_dtype).tiny)
    probs = np.where(allowed, exp_scores / denom, 0.0)
    # Zero out v on non-allowed pairs via per-row gather/matmul restricted to `allowed` so NaN/huge v in other docs never leaks!
    out = np.zeros_like(v_arr, dtype=work_dtype)
    batch, _one, seq_len, _ = allowed.shape
    for b in range(batch):
        for qi in range(seq_len):
            valid_keys = np.flatnonzero(allowed[b, 0, qi])
            if valid_keys.size:
                out[b, qi] = np.einsum("hk,khd->hd", probs[b, :, qi][:, valid_keys], v_arr[b, valid_keys])
    return out


def pack_hybrid_batch(rows, batch_size, max_seq_length, chunk_size=64, mtp_heads=1, window_size=None):
    """Packs ``PackedSequence`` rows into token, target, and quadruple ``HybridIsolationMasks`` tensors."""
    width = min(max_seq_length, 32 * math.ceil(max(row.length for row in rows) / 32))
    mask_bytes = (3 * batch_size + 2) * (width - 1) ** 2 * np.dtype(np.bool_).itemsize
    if mask_bytes > PACKED_ATTENTION_MASK_MAX_BYTES:
        raise ValueError(
            "Packed attention mask and temporary would exceed the 256 MiB memory limit; lower batch size or maximum sequence length."
        )
    tokens = np.zeros((batch_size, width), dtype=np.int32)
    doc_ids = np.full((batch_size, width), -1, dtype=np.int32)
    targets = np.zeros((batch_size, width), dtype=np.bool_)
    for row_index, row in enumerate(rows):
        cursor = 0
        for segment, (_, sample, prompt_offset) in enumerate(row.samples):
            length = len(sample)
            tokens[row_index, cursor : cursor + length] = sample
            doc_ids[row_index, cursor : cursor + length] = segment
            target_start = cursor + max(1, prompt_offset)
            targets[row_index, target_start : cursor + length] = True
            cursor += length

    isolation = build_hybrid_isolation_masks(
        doc_ids[:, :-1],
        chunk_size=chunk_size,
        mtp_heads=mtp_heads,
        window_size=window_size,
    )
    return tokens, targets[:, 1:], doc_ids, isolation


# ── Deterministic Hopcroft-Karp Bipartite Matching for (source, view, mode) FIM Eval Cells ──


@dataclass(frozen=True)
class FimEvalCandidateRow:
    id: str
    source: str
    views: tuple[str, ...]
    modes: tuple[str, ...] | None = None


@dataclass(frozen=True)
class FimEvalCellAssignment:
    source: str
    view: str
    mode: str
    slot_index: int
    row_id: str


@dataclass(frozen=True)
class FimEvalUnfilledCell:
    source: str
    view: str
    mode: str
    required: int
    matched: int
    deficit: int


@dataclass(frozen=True)
class FimEvalCellMatchResult:
    assignments: tuple[FimEvalCellAssignment, ...]
    total_slots: int
    matched_slots: int
    coverage: float
    complete: bool
    unfilled_cells: tuple[FimEvalUnfilledCell, ...]


def match_fim_eval_cells(rows, sources, views, modes, *, per_cell=1, fail_closed=True):
    """Deterministic Hopcroft-Karp maximum bipartite matching from distinct rows to ``(source, view, mode)`` cells.

    Avoids global cross-source modulus aliasing and sequential greedy view-starvation fallback. Raises
    ``ValueError`` (fails closed) whenever any required cell is unfilled unless ``fail_closed=False``.
    """
    from collections import deque

    if not isinstance(per_cell, int) or isinstance(per_cell, bool) or per_cell < 1:
        raise ValueError("per_cell must be a positive integer; got %r." % (per_cell,))
    norm_sources = sorted({str(s).strip() for s in sources if str(s).strip()})
    norm_views = sorted({str(v).strip() for v in views if str(v).strip()})
    norm_modes = sorted({str(m).strip() for m in modes if str(m).strip()})
    if not norm_sources or not norm_views or not norm_modes:
        raise ValueError("sources, views, and modes must each contain at least one non-empty entry.")

    seen_ids = set()
    prepared_rows = []
    for raw in rows:
        if isinstance(raw, FimEvalCandidateRow):
            row_id = raw.id.strip()
            row_source = raw.source.strip()
            row_views = frozenset(str(v).strip() for v in raw.views if str(v).strip())
            row_modes = None if raw.modes is None else frozenset(str(m).strip() for m in raw.modes if str(m).strip())
        elif isinstance(raw, dict):
            row_id = str(raw.get("id", "")).strip()
            row_source = str(raw.get("source", "")).strip()
            row_views = frozenset(str(v).strip() for v in raw.get("views", ()) if str(v).strip())
            raw_modes = raw.get("modes")
            row_modes = None if raw_modes is None else frozenset(str(m).strip() for m in raw_modes if str(m).strip())
        else:
            raise ValueError("Unsupported FIM candidate row type: %r." % (type(raw),))
        if not row_id:
            raise ValueError("Every FIM evaluation row must have a non-empty id.")
        if row_id in seen_ids:
            raise ValueError("Duplicate FIM evaluation row id: %r." % (row_id,))
        seen_ids.add(row_id)
        prepared_rows.append((row_source, row_id, row_views, row_modes))
    prepared_rows.sort(key=lambda item: (item[0], item[1]))

    slots = [
        (src, vw, md, slot_idx)
        for src in norm_sources
        for vw in norm_views
        for md in norm_modes
        for slot_idx in range(per_cell)
    ]

    n_left = len(prepared_rows)
    n_right = len(slots)
    adj = [[] for _ in range(n_left)]
    for u, (row_source, _row_id, row_views, row_modes) in enumerate(prepared_rows):
        for v, (src, vw, md, _slot_idx) in enumerate(slots):
            if row_source == src and vw in row_views and (row_modes is None or md in row_modes):
                adj[u].append(v)

    inf = n_left + n_right + 1
    pair_u = [-1] * n_left
    pair_v = [-1] * n_right
    dist = [0] * n_left

    def bfs():
        queue = deque()
        found = False
        for u in range(n_left):
            if pair_u[u] == -1:
                dist[u] = 0
                queue.append(u)
            else:
                dist[u] = inf
        while queue:
            u = queue.popleft()
            next_d = dist[u] + 1
            for v in adj[u]:
                matched_u = pair_v[v]
                if matched_u == -1:
                    found = True
                elif dist[matched_u] == inf:
                    dist[matched_u] = next_d
                    queue.append(matched_u)
        return found

    def dfs(u):
        for v in adj[u]:
            matched_u = pair_v[v]
            if matched_u == -1 or (dist[matched_u] == dist[u] + 1 and dfs(matched_u)):
                pair_u[u] = v
                pair_v[v] = u
                return True
        dist[u] = inf
        return False

    while bfs():
        for u in range(n_left):
            if pair_u[u] == -1:
                dfs(u)

    assignments = []
    counts = {}
    for v, (src, vw, md, slot_idx) in enumerate(slots):
        u = pair_v[v]
        if u == -1:
            continue
        assignments.append(
            FimEvalCellAssignment(
                source=src,
                view=vw,
                mode=md,
                slot_index=slot_idx,
                row_id=prepared_rows[u][1],
            )
        )
        key = (src, vw, md)
        counts[key] = counts.get(key, 0) + 1

    unfilled = []
    for src in norm_sources:
        for vw in norm_views:
            for md in norm_modes:
                matched = counts.get((src, vw, md), 0)
                if matched < per_cell:
                    unfilled.append(
                        FimEvalUnfilledCell(
                            source=src,
                            view=vw,
                            mode=md,
                            required=per_cell,
                            matched=matched,
                            deficit=per_cell - matched,
                        )
                    )

    matched_slots = len(assignments)
    total_slots = n_right
    result = FimEvalCellMatchResult(
        assignments=tuple(assignments),
        total_slots=total_slots,
        matched_slots=matched_slots,
        coverage=(matched_slots / total_slots) if total_slots else 1.0,
        complete=(len(unfilled) == 0),
        unfilled_cells=tuple(unfilled),
    )
    if fail_closed and unfilled:
        detail = ", ".join(
            "(%s, %s, %s): %d/%d" % (c.source, c.view, c.mode, c.matched, c.required) for c in unfilled[:6]
        )
        raise ValueError(
            "FIM evaluation cell matching failed closed (%d/%d filled): missing %s."
            % (matched_slots, total_slots, detail)
        )
    return result
