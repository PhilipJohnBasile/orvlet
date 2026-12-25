# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Dependency-free tests for the Qwen3.5 MTP checkpoint admission contract."""

import hashlib
import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from orvlet_mtp_adapter import (  # noqa: E402
    MTPCompatibilityError,
    expected_qwen35_mtp_shapes,
    inspect_qwen35_mtp_checkpoint,
    read_safetensors_header,
    run_mtp_training,
    validate_resume_contract,
)


class Qwen35MTPCheckpointTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.directory = Path(self.temporary.name)
        self.config = {
            "model_type": "qwen3_5",
            "hidden_size": 8,
            "intermediate_size": 12,
            "num_hidden_layers": 2,
            "num_attention_heads": 2,
            "num_key_value_heads": 1,
            "head_dim": 4,
            "vocab_size": 20,
            "mtp_num_hidden_layers": 1,
            "mtp_use_dedicated_embeddings": False,
            "num_experts": 0,
        }
        self._write(self.directory / "config.json", self.config)
        self._write(self.directory / "tokenizer_config.json", {"chat_template": "{{ messages }}"})
        self._write(self.directory / "tokenizer.json", {"version": "1.0"})
        (self.directory / "model.safetensors").write_bytes(b"target-weights")
        self.write_sidecar()

    def tearDown(self):
        self.temporary.cleanup()

    @staticmethod
    def _write(path: Path, value: dict) -> None:
        path.write_text(json.dumps(value), encoding="utf-8")

    def write_sidecar(self, *, shapes=None, extra=None):
        entries = dict(shapes or expected_qwen35_mtp_shapes(self.config))
        if extra:
            entries.update(extra)
        header = {}
        body = bytearray()
        for name, shape in entries.items():
            start = len(body)
            byte_count = 2
            for dimension in shape:
                byte_count *= dimension
            body.extend(b"\0" * byte_count)
            header[name] = {"dtype": "F16", "shape": list(shape), "data_offsets": [start, len(body)]}
        encoded = json.dumps(header, separators=(",", ":")).encode("utf-8")
        (self.directory / "mtp.safetensors").write_bytes(struct.pack("<Q", len(encoded)) + encoded + body)

    def test_resume_offset_needs_a_checkpoint_before_the_last_iteration(self):
        # Row 523: Main's Resume passes startIteration with resumeAdapterFile; both or neither,
        # and the offset must leave iterations to train. Refused before any model is loaded.
        for job in (
            {"iterations": 10, "startIteration": 4},
            {"iterations": 10, "resumeAdapterFile": "/x/0000004_mtp-adapters.safetensors"},
            {"iterations": 10, "startIteration": 10, "resumeAdapterFile": "/x/0000010_mtp-adapters.safetensors"},
            {"iterations": 10, "startIteration": -1, "resumeAdapterFile": "/x/a"},
        ):
            with self.assertRaises(MTPCompatibilityError):
                run_mtp_training(job, lambda *args, **kwargs: None, None)

    def test_admits_complete_dense_qwen35_mtp1_sidecar(self):
        contract = inspect_qwen35_mtp_checkpoint(self.directory)
        self.assertEqual(contract.model_type, "qwen3_5")
        self.assertEqual(contract.mtp_depth, 1)
        self.assertFalse(contract.dedicated_embeddings)
        self.assertEqual(set(contract.tensor_shapes), set(expected_qwen35_mtp_shapes(self.config)))
        self.assertEqual(len(contract.checkpoint_sha256), 64)
        self.assertEqual(len(contract.tokenizer_sha256), 64)

    def test_checkpoint_identity_matches_native_artifact_digest(self):
        self._write(self.directory / "generation_config.json", {"eos_token_id": 2})
        contract = inspect_qwen35_mtp_checkpoint(self.directory)
        artifacts = sorted(
            path for path in self.directory.iterdir()
            if path.suffix in {".safetensors", ".json", ".jinja"}
        )
        native = hashlib.sha256()
        tokenizer = hashlib.sha256()
        tokenizer_names = {
            "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json",
            "added_tokens.json", "vocab.json", "merges.txt", "vocab.txt",
            "spiece.model", "sentencepiece.bpe.model", "chat_template.jinja",
        }
        for path in artifacts:
            contents = path.read_bytes()
            header = path.name.encode("utf-8") + b"\0" + str(len(contents)).encode("ascii") + b"\0"
            native.update(header)
            native.update(contents)
            if path.name in tokenizer_names:
                tokenizer.update(header)
                tokenizer.update(contents)
        self.assertEqual(contract.checkpoint_sha256, native.hexdigest())
        self.assertEqual(contract.tokenizer_sha256, tokenizer.hexdigest())
        self.assertIn("generation_config.json", {entry["path"] for entry in contract.manifest})

    def test_rejects_regular_language_model_without_mtp_sidecar(self):
        (self.directory / "mtp.safetensors").unlink()
        with self.assertRaisesRegex(MTPCompatibilityError, "sidecar"):
            inspect_qwen35_mtp_checkpoint(self.directory)

    def test_refuses_symlinked_checkpoint_metadata_and_mtp_sidecar(self):
        config = self.directory / "config.json"
        real_config = self.directory / "config.real.json"
        config.rename(real_config)
        config.symlink_to(real_config.name)
        with self.assertRaisesRegex(MTPCompatibilityError, "regular file"):
            inspect_qwen35_mtp_checkpoint(self.directory)
        config.unlink()
        real_config.rename(config)

        sidecar = self.directory / "mtp.safetensors"
        real_sidecar = self.directory / "mtp.real.safetensors"
        sidecar.rename(real_sidecar)
        sidecar.symlink_to(real_sidecar.name)
        with self.assertRaisesRegex(MTPCompatibilityError, "regular file"):
            inspect_qwen35_mtp_checkpoint(self.directory)

    def test_rejects_wrong_architecture_depth_and_moe(self):
        self.config["model_type"] = "llama"
        self._write(self.directory / "config.json", self.config)
        with self.assertRaisesRegex(MTPCompatibilityError, "qwen3_5"):
            inspect_qwen35_mtp_checkpoint(self.directory)

        self.config["model_type"] = "qwen3_5"
        self.config["mtp_num_hidden_layers"] = 2
        self._write(self.directory / "config.json", self.config)
        with self.assertRaisesRegex(MTPCompatibilityError, "one Qwen MTP layer"):
            inspect_qwen35_mtp_checkpoint(self.directory)

        self.config["mtp_num_hidden_layers"] = 1
        self.config["num_experts"] = 8
        self._write(self.directory / "config.json", self.config)
        with self.assertRaisesRegex(MTPCompatibilityError, "MoE"):
            inspect_qwen35_mtp_checkpoint(self.directory)

    def test_rejects_missing_extra_or_wrong_shaped_sidecar_tensor(self):
        expected = expected_qwen35_mtp_shapes(self.config)
        missing = dict(expected)
        missing.pop("mtp.fc.weight")
        self.write_sidecar(shapes=missing)
        with self.assertRaisesRegex(MTPCompatibilityError, "incomplete"):
            inspect_qwen35_mtp_checkpoint(self.directory)

        unexpected = dict(expected)
        unexpected["mtp.layers.1.self_attn.q_proj.weight"] = (8, 8)
        self.write_sidecar(shapes=unexpected)
        with self.assertRaisesRegex(MTPCompatibilityError, "incomplete"):
            inspect_qwen35_mtp_checkpoint(self.directory)

        wrong_shape = dict(expected)
        wrong_shape["mtp.fc.weight"] = (8, 8)
        self.write_sidecar(shapes=wrong_shape)
        with self.assertRaisesRegex(MTPCompatibilityError, "wrong shape"):
            inspect_qwen35_mtp_checkpoint(self.directory)

    def _quantized_entries(self, bits=4, group=4):
        """Dense layout with the attention and MLP linears stored as affine U32/scales/biases triples."""
        entries = {}
        for name, shape in expected_qwen35_mtp_shapes(self.config).items():
            prefix = name.removesuffix(".weight")
            if name.endswith(".weight") and len(shape) == 2 and prefix != "mtp.fc":
                out_features, in_features = shape
                entries[name] = ("U32", (out_features, in_features * bits // 32))
                entries[prefix + ".scales"] = ("BF16", (out_features, in_features // group))
                entries[prefix + ".biases"] = ("BF16", (out_features, in_features // group))
            else:
                entries[name] = ("BF16", shape)
        return entries

    def write_typed_sidecar(self, entries):
        header, body = {}, bytearray()
        for name, (dtype, shape) in entries.items():
            start = len(body)
            count = {"U32": 4, "BF16": 2}[dtype]
            for dimension in shape:
                count *= dimension
            body.extend(b"\0" * count)
            header[name] = {"dtype": dtype, "shape": list(shape), "data_offsets": [start, len(body)]}
        encoded = json.dumps(header, separators=(",", ":")).encode("utf-8")
        (self.directory / "mtp.safetensors").write_bytes(struct.pack("<Q", len(encoded)) + encoded + body)

    def test_admits_converted_sidecar_with_quantized_linears_and_adapts_only_dense_ones(self):
        # Hidden 8 and intermediate 12 are multiples of group 4 and pack 4-bit values into U32 words.
        root = {"model_type": "qwen3_5", "quantization": {"bits": 4, "group_size": 32, "mode": "affine"},
                "text_config": dict(self.config, model_type="qwen3_5_text")}
        self._write(self.directory / "config.json", root)
        self.write_typed_sidecar(self._quantized_entries(group=4))
        with self.assertRaisesRegex(MTPCompatibilityError, "does not fit"):
            inspect_qwen35_mtp_checkpoint(self.directory)

        self.config.update({"hidden_size": 64, "intermediate_size": 128, "head_dim": 32})
        root["text_config"] = dict(self.config, model_type="qwen3_5_text")
        self._write(self.directory / "config.json", root)
        self.write_typed_sidecar(self._quantized_entries(group=32))
        contract = inspect_qwen35_mtp_checkpoint(self.directory)
        self.assertEqual(contract.lora_targets, frozenset({"fc"}))
        self.assertEqual(len(contract.quantized_linears), 7)
        self.assertEqual(contract.quantization, {"bits": 4, "group_size": 32, "mode": "affine"})
        self.assertEqual(contract.tensor_shapes["mtp.layers.0.mlp.down_proj.weight"], (64, 16))

        root.pop("quantization")
        self._write(self.directory / "config.json", root)
        with self.assertRaisesRegex(MTPCompatibilityError, "without a declared quantization"):
            inspect_qwen35_mtp_checkpoint(self.directory)

    def test_refuses_vision_checkpoints_and_unrelated_nested_types(self):
        root = {"model_type": "qwen3_5", "text_config": dict(self.config, model_type="qwen3_5_text"),
                "vision_config": {"depth": 2}}
        self._write(self.directory / "config.json", root)
        with self.assertRaisesRegex(MTPCompatibilityError, "vision"):
            inspect_qwen35_mtp_checkpoint(self.directory)
        root = {"model_type": "llama", "text_config": dict(self.config, model_type="qwen3_5_text")}
        self._write(self.directory / "config.json", root)
        with self.assertRaisesRegex(MTPCompatibilityError, "qwen3_5"):
            inspect_qwen35_mtp_checkpoint(self.directory)

    def test_rejects_corrupt_offsets_and_unsupported_dtype(self):
        self.write_sidecar()
        sidecar = self.directory / "mtp.safetensors"
        header = read_safetensors_header(sidecar)
        self.assertEqual(len(header), len(expected_qwen35_mtp_shapes(self.config)))
        raw = sidecar.read_bytes()
        header_len = struct.unpack("<Q", raw[:8])[0]
        parsed = json.loads(raw[8:8 + header_len])
        first = next(iter(parsed))
        parsed[first]["dtype"] = "I8"
        encoded = json.dumps(parsed, separators=(",", ":")).encode("utf-8")
        sidecar.write_bytes(struct.pack("<Q", len(encoded)) + encoded + raw[8 + header_len:])
        with self.assertRaisesRegex(MTPCompatibilityError, "unsupported dtype"):
            inspect_qwen35_mtp_checkpoint(self.directory)

    def test_binds_resume_to_full_checkpoint_tokenizer_and_dataset(self):
        contract = inspect_qwen35_mtp_checkpoint(self.directory)
        manifest = {
            "format": "orvlet.mtp-adapter",
            "version": 1,
            "modelType": contract.model_type,
            "mtpDepth": contract.mtp_depth,
            "baseCheckpointSHA256": contract.checkpoint_sha256,
            "tokenizerSHA256": contract.tokenizer_sha256,
            "datasetSHA256": "a" * 64,
        }
        validate_resume_contract(manifest, contract, "a" * 64)
        with self.assertRaisesRegex(MTPCompatibilityError, "different model"):
            validate_resume_contract(manifest, contract, "b" * 64)

        (self.directory / "model.safetensors").write_bytes(b"updated-target-weights")
        changed_model = inspect_qwen35_mtp_checkpoint(self.directory)
        with self.assertRaisesRegex(MTPCompatibilityError, "different model"):
            validate_resume_contract(manifest, changed_model, "a" * 64)

    def test_hash_changes_when_tokenizer_template_changes(self):
        contract = inspect_qwen35_mtp_checkpoint(self.directory)
        self._write(self.directory / "tokenizer_config.json", {"chat_template": "changed"})
        changed = inspect_qwen35_mtp_checkpoint(self.directory)
        self.assertNotEqual(contract.checkpoint_sha256, changed.checkpoint_sha256)
        self.assertNotEqual(contract.tokenizer_sha256, changed.tokenizer_sha256)


if __name__ == "__main__":
    unittest.main()
