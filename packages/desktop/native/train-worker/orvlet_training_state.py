# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Exact full-state training checkpoints (specs/train-and-export.md, "Exact resume").

An adapter file alone cannot continue a run: the optimizer's moments, its step counter (which drives
the learning-rate schedule), the random stream and the position in the data order are lost. This module
writes those next to the adapter at the same global iteration and restores them, so an interrupted run
continues with the state an uninterrupted run would have had.

Files, all named by the global iteration and written atomically (the manifest last):

- ``NNNNNNN_adapters.safetensors``     the trainable parameters (written by ``orvlet_train``);
- ``NNNNNNN_trainstate.safetensors``   every optimizer array (moments, ``step``, ``learning_rate``);
- ``NNNNNNN_trainstate.json``          the manifest: counters, data cursor, scheduler, random key,
  identity fingerprints (base model, tokenizer, data, objective) and SHA-256 of the files above.

A checkpoint is *exact* only when the manifest exists, every named file matches its digest, the
identity matches the new run and the optimizer layout matches. Anything else resumes from the adapter
alone with a fresh optimizer and says so (``resume`` event, ``mode: "optimizerRestart"``). Nothing here
imports MLX at module level, so the pure helpers are testable without it.
"""

import hashlib
import json
import os

FORMAT = "orvlet-train-state/1"
STATE_SUFFIX = "_trainstate"
IDENTITY_FIELDS = ("baseModel", "tokenizer", "data", "objective")
REQUIRED_MANIFEST_KEYS = (
    "format",
    "method",
    "iteration",
    "trainedTokens",
    "accumulationSteps",
    "dataCursor",
    "scheduler",
    "rng",
    "optimizer",
    "identity",
    "files",
)
REQUIRED_NESTED_MANIFEST_KEYS = {
    "dataCursor": ("batchesConsumed", "epoch", "batchInEpoch", "batchesPerEpoch", "dataSeed"),
    "scheduler": ("step",),
    "rng": ("scheme", "jobSeed", "nextStepSeed", "nextStepKey"),
    "optimizer": ("arrays", "layout"),
    "identity": IDENTITY_FIELDS,
    "files": ("adapter", "optimizer"),
}
# Hyperparameters that do not change what the optimizer is asked to minimise, so changing them is
# not drift: the planned total, how often checkpoints and validation run, and the memory trade-off.
NON_OBJECTIVE_HYPERPARAMETERS = frozenset(
    {"iterations", "saveEvery", "stepsPerEval", "validationBatches", "gradientCheckpointing"}
)
TOKENIZER_FILES = (
    "tokenizer.json",
    "tokenizer_config.json",
    "tokenizer.model",
    "special_tokens_map.json",
    "vocab.json",
    "merges.txt",
    "added_tokens.json",
    "chat_template.jinja",
    "chat_template.json",
)
DATA_FILES = ("train.jsonl", "valid.jsonl", "test.jsonl")
FULL_WEIGHT_HASH_LIMIT = 512 * 1024 * 1024


class ExactResumeRejected(Exception):
    """The checkpoint cannot be restored exactly; ``reasons`` name why."""

    def __init__(self, reasons, detail=None):
        super().__init__(detail or ", ".join(reasons))
        self.reasons = list(reasons)
        self.detail = detail or ", ".join(reasons)


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _digest_files(directory, names):
    digest = hashlib.sha256()
    found = False
    for name in names:
        path = os.path.join(directory, name)
        if os.path.isfile(path):
            found = True
            digest.update(name.encode("utf-8") + b"\0" + sha256_file(path).encode("ascii") + b"\0")
    return digest.hexdigest() if found else None


def base_model_fingerprint(model_path):
    """config.json content plus the weight files: names and sizes, and content when small enough."""
    digest = hashlib.sha256()
    config = os.path.join(model_path, "config.json")
    if os.path.isfile(config):
        digest.update(b"config\0" + sha256_file(config).encode("ascii") + b"\0")
    weights = sorted(
        name for name in os.listdir(model_path) if name.endswith((".safetensors", ".gguf", ".npz"))
    ) if os.path.isdir(model_path) else []
    sizes = {name: os.path.getsize(os.path.join(model_path, name)) for name in weights}
    for name in weights:
        digest.update(("%s\0%d\0" % (name, sizes[name])).encode("utf-8"))
    if sum(sizes.values()) <= FULL_WEIGHT_HASH_LIMIT:
        for name in weights:
            digest.update(sha256_file(os.path.join(model_path, name)).encode("ascii"))
    return digest.hexdigest()


def tokenizer_fingerprint(model_path):
    return _digest_files(model_path, TOKENIZER_FILES) or "none"


def data_fingerprint(data_directory):
    return _digest_files(data_directory, DATA_FILES) or "none"


def objective_fingerprint(hyperparameters):
    objective = {key: value for key, value in sorted(hyperparameters.items()) if key not in NON_OBJECTIVE_HYPERPARAMETERS}
    return hashlib.sha256(json.dumps(objective, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def run_identity(model_path, data_directory, hyperparameters):
    return {
        "baseModel": base_model_fingerprint(model_path),
        "tokenizer": tokenizer_fingerprint(model_path),
        "data": data_fingerprint(data_directory),
        "objective": objective_fingerprint(hyperparameters),
    }


def identity_drift(saved, current):
    return [field for field in IDENTITY_FIELDS if saved.get(field) != current.get(field)]


def state_names(iteration):
    stem = "%07d%s" % (iteration, STATE_SUFFIX)
    return stem + ".json", stem + ".safetensors"


def manifest_path_for_adapter_file(adapter_file):
    """``…/0000010_adapters.safetensors`` → ``…/0000010_trainstate.json``."""
    directory, name = os.path.split(adapter_file)
    if not name.endswith("_adapters.safetensors"):
        return None
    return os.path.join(directory, name[: -len("_adapters.safetensors")] + STATE_SUFFIX + ".json")


def data_cursor(iteration, batches_per_epoch, data_seed):
    """Position of the deterministic data order after ``iteration`` consumed batches."""
    consumed = int(iteration)
    return {
        "batchesConsumed": consumed,
        "epoch": consumed // batches_per_epoch if batches_per_epoch else 0,
        "batchInEpoch": consumed % batches_per_epoch if batches_per_epoch else 0,
        "batchesPerEpoch": int(batches_per_epoch),
        "dataSeed": int(data_seed),
    }


def step_seed(job_seed, iteration):
    """The random seed of one optimizer step: a pure function of the job seed and global iteration."""
    return (int(job_seed) * 1_000_003 + int(iteration) * 7919 + 17) & 0x7FFFFFFF


def grpo_seed(job_seed, iteration):
    """GRPO derives its sampling stream and prompt order from ``seed + iteration`` (orvlet_grpo)."""
    return (int(job_seed) + int(iteration)) & 0xFFFFFFFF


RNG_SCHEMES = {"stepSeed": step_seed, "grpoSeedPlusIteration": grpo_seed}
METHOD_KINDS = ("sft", "packedSft", "dpo", "grpo")


class _BatchView:
    """One batch worth of dataset items, shaped like a dataset so mlx-lm's padding code builds it."""

    def __init__(self, items):
        self._items = items

    def __len__(self):
        return len(self._items)

    def __getitem__(self, index):
        return self._items[index]


class BatchOrder:
    """Deterministic, restartable batch order: length-sorted batches, a seeded shuffle per epoch."""

    def __init__(self, dataset, batch_size, max_seq_length, data_seed):
        self.dataset = dataset
        self.batch_size = int(batch_size)
        self.max_seq_length = int(max_seq_length)
        self.data_seed = int(data_seed)
        if len(dataset) < self.batch_size:
            raise ValueError(
                "Dataset must have at least batch_size=%d examples but only has %d." % (self.batch_size, len(dataset))
            )
        length = (lambda i: dataset.itemlen(i)) if hasattr(dataset, "itemlen") else (lambda i: len(dataset[i][0]))
        order = sorted(range(len(dataset)), key=length)
        self.batches = [order[i : i + self.batch_size] for i in range(0, len(order) - self.batch_size + 1, self.batch_size)]

    @property
    def batches_per_epoch(self):
        return len(self.batches)

    def permutation(self, epoch):
        import numpy as np

        return np.random.default_rng([self.data_seed & 0xFFFFFFFF, int(epoch)]).permutation(len(self.batches))

    def index_for(self, consumed):
        per_epoch = len(self.batches)
        return int(self.permutation(consumed // per_epoch)[consumed % per_epoch])

    def iterate(self, start_batch=0):
        """Yield ``(batch, lengths)`` forever, beginning at the ``start_batch``-th consumed batch."""
        from mlx_lm.tuner.trainer import iterate_batches

        consumed = int(start_batch)
        per_epoch = len(self.batches)
        epoch = consumed // per_epoch
        position = consumed % per_epoch
        while True:
            permutation = self.permutation(epoch)
            for slot in range(position, per_epoch):
                items = [self.dataset[j] for j in self.batches[int(permutation[slot])]]
                yield next(
                    iterate_batches(
                        dataset=_BatchView(items),
                        batch_size=self.batch_size,
                        max_seq_length=self.max_seq_length,
                        loop=False,
                    )
                )
            epoch += 1
            position = 0


def _write_json_atomic(path, value):
    temporary = os.path.join(os.path.dirname(path), ".partial-" + os.path.basename(path))
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(value, handle, indent=2, sort_keys=True)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)


def optimizer_layout(flat):
    return {name: [list(value.shape), str(value.dtype)] for name, value in flat.items()}


def validate_strict_manifest(manifest, *, required_keys=None):
    """Fail loudly naming any missing required top-level or nested manifest key (failure mode #45)."""
    if not isinstance(manifest, dict):
        raise ExactResumeRejected(["incompleteCheckpoint"], "Strict checkpoint load failed: manifest is not an object.")
    top_keys = tuple(REQUIRED_MANIFEST_KEYS if required_keys is None else required_keys)
    missing = [key for key in top_keys if key not in manifest or manifest[key] is None]
    for parent, children in REQUIRED_NESTED_MANIFEST_KEYS.items():
        if parent not in top_keys or parent not in manifest or manifest[parent] is None:
            continue
        section = manifest[parent]
        if not isinstance(section, dict):
            missing.append(parent)
            continue
        for child in children:
            if child not in section or section[child] is None:
                missing.append("%s.%s" % (parent, child))
    if missing:
        reasons = ["missingRequiredKey:" + key for key in missing] + ["incompleteCheckpoint"]
        raise ExactResumeRejected(
            reasons,
            "Strict checkpoint load failed: missing required key(s): %s." % ", ".join(missing),
        )
    return manifest


def validate_strict_state_keys(saved_state, required_keys, *, reject_unexpected=True):
    """Fail loudly naming any missing required or unexpected tensor/state key instead of falling back."""
    if not isinstance(saved_state, dict):
        raise ExactResumeRejected(["optimizerLayout"], "Strict checkpoint load failed: saved state is not a mapping.")
    expected_set = set(required_keys)
    found_set = set(saved_state.keys())
    missing = sorted(expected_set - found_set)
    if missing:
        reasons = ["missingRequiredKey:" + key for key in missing] + ["optimizerLayout"]
        raise ExactResumeRejected(
            reasons,
            "Strict checkpoint load failed: missing required state key(s): %s." % ", ".join(missing),
        )
    unexpected = sorted(found_set - expected_set)
    if reject_unexpected and unexpected:
        reasons = ["unexpectedKey:" + key for key in unexpected] + ["optimizerLayout"]
        raise ExactResumeRejected(
            reasons,
            "Strict checkpoint load failed: unexpected state key(s): %s." % ", ".join(unexpected),
        )
    return True


def verify_checkpoint_roundtrip_boundary(
    manifest_path,
    *,
    expected_iteration=None,
    required_manifest_keys=None,
    required_state_keys=None,
    loaded_state=None,
    reject_unexpected_state_keys=True,
):
    """Strict loader-boundary verifier: digest, required manifest keys by name, and state key parity."""
    manifest = ExactState.read_manifest(manifest_path, expected_iteration=expected_iteration, strict=True)
    if required_manifest_keys is not None:
        validate_strict_manifest(manifest, required_keys=required_manifest_keys)
    if required_state_keys is not None:
        state_map = loaded_state if loaded_state is not None else manifest["optimizer"]["layout"]
        validate_strict_state_keys(state_map, required_state_keys, reject_unexpected=reject_unexpected_state_keys)
    return manifest


def verify_payload_byte_flip_roundtrip(directory, adapter_bytes, optimizer_bytes, *, iteration=1, flip_index=0):
    """Disposable-fixture boundary check: proves round-trip digest stability and 1-byte flip rejection."""
    if not optimizer_bytes:
        raise ValueError("optimizer_bytes must be non-empty to verify payload byte-flip detection.")
    if not adapter_bytes:
        raise ValueError("adapter_bytes must be non-empty to verify payload byte-flip detection.")
    os.makedirs(directory, exist_ok=True)
    manifest_name, optimizer_name = state_names(iteration)
    adapter_name = "%07d_adapters.safetensors" % int(iteration)
    adapter_path = os.path.join(directory, adapter_name)
    optimizer_path = os.path.join(directory, optimizer_name)
    manifest_path = os.path.join(directory, manifest_name)
    with open(adapter_path, "wb") as handle:
        handle.write(adapter_bytes)
    with open(optimizer_path, "wb") as handle:
        handle.write(optimizer_bytes)
    expected_adapter_sha = sha256_file(adapter_path)
    expected_optimizer_sha = sha256_file(optimizer_path)
    manifest = {
        "format": FORMAT,
        "method": "sft",
        "iteration": int(iteration),
        "trainedTokens": 128,
        "accumulationSteps": 1,
        "dataCursor": data_cursor(iteration, 4, 7),
        "scheduler": {"step": int(iteration)},
        "rng": {"scheme": "stepSeed", "jobSeed": 7, "nextStepSeed": step_seed(7, iteration + 1), "nextStepKey": [1, 2]},
        "extra": {},
        "optimizer": {"arrays": 1, "layout": {"step": [[], "uint64"]}},
        "identity": {field: "digest-" + field for field in IDENTITY_FIELDS},
        "backend": {},
        "files": {
            "adapter": {"name": adapter_name, "bytes": len(adapter_bytes), "sha256": expected_adapter_sha},
            "optimizer": {"name": optimizer_name, "bytes": len(optimizer_bytes), "sha256": expected_optimizer_sha},
        },
    }
    _write_json_atomic(manifest_path, manifest)
    loaded = verify_checkpoint_roundtrip_boundary(
        manifest_path,
        expected_iteration=iteration,
        required_state_keys=("step",),
    )
    with open(optimizer_path, "rb") as handle:
        reloaded_bytes = handle.read()
    assert reloaded_bytes == optimizer_bytes
    assert sha256_file(optimizer_path) == expected_optimizer_sha

    mutated = bytearray(optimizer_bytes)
    idx = flip_index % len(mutated)
    mutated[idx] ^= 0x01
    with open(optimizer_path, "wb") as handle:
        handle.write(mutated)
    flipped_sha = sha256_file(optimizer_path)
    rejected_reasons = None
    try:
        verify_checkpoint_roundtrip_boundary(manifest_path, expected_iteration=iteration, required_state_keys=("step",))
    except ExactResumeRejected as error:
        rejected_reasons = list(error.reasons)
    if rejected_reasons is None or "payloadDigestMismatch" not in rejected_reasons:
        raise AssertionError("Expected strict checkpoint load to reject 1-byte payload flip with payloadDigestMismatch.")
    return {
        "manifestPath": manifest_path,
        "expectedOptimizerSha256": expected_optimizer_sha,
        "flippedOptimizerSha256": flipped_sha,
        "flipIndex": idx,
        "roundtripIteration": loaded["iteration"],
        "rejectedReasons": rejected_reasons,
    }


class ExactState:
    """Saves and restores the full optimizer/scheduler/RNG/data state of one training run.

    ``kind`` names the loop: ``sft``, ``packedSft``, ``dpo`` or ``grpo``. Each carries a restartable data
    order (or, for GRPO, a prompt order and sampling stream that are pure functions of ``seed +
    iteration``) and its own loop counters (``extra``). ``enabled`` is False only for a loop that cannot
    carry that state; such a job keeps adapter-only checkpoints and says so.
    """

    def __init__(self, *, directory, identity, job_seed, accumulation_steps, start_iteration=0, announce=None,
                 enabled=True, backend_versions=None, kind="sft", rng_scheme="stepSeed"):
        if kind not in METHOD_KINDS:
            raise ValueError("Unknown exact-state kind: %s" % kind)
        self.kind = kind
        self.rng_scheme = rng_scheme
        self.seed_for = lambda iteration: RNG_SCHEMES[rng_scheme](job_seed, iteration)
        # Loop counters the manifest carries (GRPO: updates, skipped batches, ...); set by the loop.
        self.extra_provider = None
        self.restored_extra = {}
        self.order_factory = None
        self.model = None
        self.batches_per_epoch = 1
        self.directory = directory
        self.identity = identity
        self.job_seed = int(job_seed)
        self.accumulation_steps = max(1, int(accumulation_steps))
        self.announce = announce or (lambda **_: None)
        self.enabled = bool(enabled)
        self.backend_versions = dict(backend_versions or {})
        self.optimizer = None
        self.order = None
        # Global iteration this run starts after. Iteration numbers (seeds, accumulation boundaries,
        # validation cadence, checkpoint names) are global; the data order position is separate because
        # a fresh-optimizer continuation starts its data order again.
        self.start_iteration = int(start_iteration)
        self.cursor_base = 0
        self.data_seed = int(job_seed)
        self.trained_tokens = 0
        self.restored = False
        self.resume_request = None
        self.rejection = None

    # -- loop attachment ------------------------------------------------------------------------
    def make_order(self, dataset, batch_size, max_seq_length):
        """Build this loop's restartable batch order and remember the optimizer-side data layout."""
        factory = self.order_factory or BatchOrder
        self.order = factory(dataset, batch_size, max_seq_length, self.data_seed)
        self.batches_per_epoch = self.order.batches_per_epoch
        return self.order

    # -- boundary rules -------------------------------------------------------------------------
    def at_boundary(self, iteration):
        """Exact state exists only between optimizer updates (no half-accumulated gradients)."""
        return self.enabled and int(iteration) % self.accumulation_steps == 0

    # -- saving ---------------------------------------------------------------------------------
    def save(self, iteration, adapter_file_name, trained_tokens, learning_rate=None):
        import mlx.core as mx
        from mlx.utils import tree_flatten

        iteration = int(iteration)
        if not self.enabled or self.optimizer is None:
            return None
        if self.model is not None:
            # An optimizer that has not updated yet (GRPO skips reward-uniform batches) still saves the
            # layout the restore will build.
            self.optimizer.init(self.model.trainable_parameters())
        flat = {}
        for name, value in tree_flatten(self.optimizer.state):
            if not isinstance(value, mx.array):
                return None
            flat[name] = value
        manifest_name, arrays_name = state_names(iteration)
        mx.eval(list(flat.values()))
        arrays_final = os.path.join(self.directory, arrays_name)
        arrays_temporary = os.path.join(self.directory, ".partial-" + arrays_name)
        mx.save_safetensors(arrays_temporary, flat)
        os.replace(arrays_temporary, arrays_final)
        adapter_path = os.path.join(self.directory, adapter_file_name)
        next_seed = self.seed_for(iteration + 1)
        key = [int(v) for v in mx.random.key(next_seed).tolist()]
        step_value = int(self.optimizer.state["step"].item())
        manifest = {
            "format": FORMAT,
            "method": self.kind,
            "iteration": iteration,
            "trainedTokens": int(trained_tokens),
            "accumulationSteps": self.accumulation_steps,
            "dataCursor": data_cursor(self.cursor_base + iteration - self.start_iteration, self.batches_per_epoch, self.data_seed),
            "scheduler": {
                "step": step_value,
                **({"learningRate": float(learning_rate)} if learning_rate is not None else {}),
            },
            "rng": {"scheme": self.rng_scheme, "jobSeed": self.job_seed, "nextStepSeed": next_seed, "nextStepKey": key},
            "extra": self.extra_provider() if self.extra_provider else {},
            "optimizer": {"arrays": len(flat), "layout": optimizer_layout(flat)},
            "identity": self.identity,
            "backend": self.backend_versions,
            "files": {
                "adapter": {"name": adapter_file_name, "bytes": os.path.getsize(adapter_path), "sha256": sha256_file(adapter_path)},
                "optimizer": {"name": arrays_name, "bytes": os.path.getsize(arrays_final), "sha256": sha256_file(arrays_final)},
            },
        }
        _write_json_atomic(os.path.join(self.directory, manifest_name), manifest)
        return manifest_name

    # -- loading --------------------------------------------------------------------------------
    @staticmethod
    def read_manifest(manifest_path, expected_iteration=None, strict=False):
        """Parse and verify a manifest and its files; raises ``ExactResumeRejected``."""
        if manifest_path is None or not os.path.isfile(manifest_path):
            raise ExactResumeRejected(["noTrainingState"], "This checkpoint has no saved optimizer state (adapter-only).")
        try:
            with open(manifest_path, "r", encoding="utf-8") as handle:
                manifest = json.load(handle)
        except (OSError, ValueError) as error:
            raise ExactResumeRejected(["incompleteCheckpoint"], "The training-state manifest is unreadable: %s" % error)
        if not isinstance(manifest, dict) or manifest.get("format") != FORMAT:
            raise ExactResumeRejected(["incompleteCheckpoint"], "The training-state manifest has an unknown format.")
        if strict:
            validate_strict_manifest(manifest)
        files = manifest.get("files")
        if not isinstance(files, dict) or not all(isinstance(files.get(key), dict) for key in ("adapter", "optimizer")):
            raise ExactResumeRejected(["incompleteCheckpoint"], "The training-state manifest does not list its files.")
        directory = os.path.dirname(manifest_path)
        for key in ("adapter", "optimizer"):
            entry = files[key]
            name = entry.get("name")
            if not isinstance(name, str) or os.path.basename(name) != name:
                raise ExactResumeRejected(["incompleteCheckpoint"], "The training-state manifest names an invalid file.")
            path = os.path.join(directory, name)
            if not os.path.isfile(path):
                raise ExactResumeRejected(["incompleteCheckpoint"], "The %s file %s is missing." % (key, name))
            actual_bytes = os.path.getsize(path)
            actual_sha = sha256_file(path)
            if actual_bytes != entry.get("bytes") or actual_sha != entry.get("sha256"):
                reasons = ["payloadDigestMismatch", "incompleteCheckpoint"] if strict else ["incompleteCheckpoint"]
                raise ExactResumeRejected(
                    reasons,
                    "The %s file %s does not match its recorded digest (expected %r bytes/%s, found %d bytes/%s)."
                    % (key, name, entry.get("bytes"), entry.get("sha256"), actual_bytes, actual_sha),
                )
        if expected_iteration is not None and manifest.get("iteration") != expected_iteration:
            raise ExactResumeRejected(["incompleteCheckpoint"], "The training state belongs to a different iteration.")
        return manifest

    def prepare_resume(self, manifest_path, expected_iteration):
        """Verify before any weights are touched. Returns the manifest or raises."""
        manifest = self.read_manifest(manifest_path, expected_iteration, strict=True)
        if manifest["method"] != self.kind:
            raise ExactResumeRejected(["drift:objective"], "The training method changed since the checkpoint.")
        if manifest["rng"]["scheme"] != self.rng_scheme:
            raise ExactResumeRejected(["rngMismatch"], "The random-stream scheme changed since the checkpoint.")
        drift = identity_drift(manifest["identity"], self.identity)
        if drift:
            raise ExactResumeRejected(["drift:" + field for field in drift], "The run changed since the checkpoint: " + ", ".join(drift) + ".")
        if int(manifest["accumulationSteps"]) != self.accumulation_steps:
            raise ExactResumeRejected(["drift:objective"], "The gradient accumulation steps changed.")
        cursor = manifest["dataCursor"]
        if int(cursor["dataSeed"]) != self.job_seed:
            raise ExactResumeRejected(["drift:data"], "The data seed changed.")
        return manifest

    def restore_optimizer(self, manifest, optimizer, trainable_parameters):
        """Replace a freshly initialised optimizer's arrays with the saved ones (layout-checked)."""
        import mlx.core as mx
        from mlx.utils import tree_flatten, tree_unflatten

        validate_strict_manifest(manifest)
        optimizer.init(trainable_parameters)
        fresh = {name: value for name, value in tree_flatten(optimizer.state) if isinstance(value, mx.array)}
        path = os.path.join(self.directory, manifest["files"]["optimizer"]["name"])
        loaded = mx.load(path)
        expected = optimizer_layout(fresh)
        found = optimizer_layout(loaded)
        validate_strict_state_keys(found, expected.keys(), reject_unexpected=True)
        mismatched_shapes = [name for name in sorted(expected) if expected[name] != found[name]]
        if mismatched_shapes:
            raise ExactResumeRejected(
                ["optimizerLayout"],
                "The saved optimizer state shape/dtype does not match for key(s): %s." % ", ".join(mismatched_shapes),
            )
        optimizer.state = tree_unflatten(list(loaded.items()))
        optimizer.init(trainable_parameters)
        mx.eval(list(loaded.values()))
        saved_step = int(manifest["scheduler"]["step"])
        if int(optimizer.state["step"].item()) != saved_step:
            raise ExactResumeRejected(["optimizerLayout"], "The restored scheduler step does not match the manifest.")
        # The random stream is a pure function of the job seed and the global iteration (the loop seeds each
        # step with ``step_seed``); the saved key proves the derivation reproduces on this MLX build.
        expected_key = manifest["rng"]["nextStepKey"]
        derived = [int(v) for v in mx.random.key(self.seed_for(int(manifest["iteration"]) + 1)).tolist()]
        if expected_key is None or derived != list(expected_key):
            raise ExactResumeRejected(["rngMismatch"], "The random key does not reproduce on this MLX build.")
        self.trained_tokens = int(manifest["trainedTokens"])
        extra = manifest.get("extra")
        self.restored_extra = dict(extra) if isinstance(extra, dict) else {}
        self.cursor_base = int(manifest["dataCursor"]["batchesConsumed"])
        self.restored = True
        return manifest

    def apply_resume_request(self, optimizer, model):
        """Restore exactly, or record why this run is a fresh-optimizer continuation, and announce it."""
        request = self.resume_request
        try:
            if not self.enabled:
                raise ExactResumeRejected(["unsupportedMethod"], request.get("unsupportedDetail"))
            manifest = self.prepare_resume(request.get("manifest"), request.get("iteration"))
            self.restore_optimizer(manifest, optimizer, model.trainable_parameters())
        except ExactResumeRejected as rejection:
            self.rejection = rejection
            self.restored = False
            self.cursor_base = 0
            self.announce(mode="optimizerRestart", iteration=self.start_iteration, reasons=rejection.reasons, detail=rejection.detail)
            return
        self.announce(
            mode="exact",
            iteration=self.start_iteration,
            reasons=[],
            detail="Optimizer moments, scheduler step, random stream and data cursor restored from iteration %d." % self.start_iteration,
        )
