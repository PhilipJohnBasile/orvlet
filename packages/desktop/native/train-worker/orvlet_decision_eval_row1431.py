# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""One-shot, offline evaluation of a frozen decision adapter on its protected test split."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

from orvlet_decision import PROMPT_REVISION, _candidate_probabilities, _encoded_rows, decision_metrics, parse_record


def _json_unique(data: bytes, source: str):
    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError(f"{source} has duplicate JSON fields.")
            result[key] = value
        return result

    try:
        return json.loads(data, object_pairs_hook=unique_object)
    except json.JSONDecodeError as error:
        raise ValueError(f"{source} is not valid JSON.") from error


def _manifest_digest(manifest: dict) -> str:
    body = {key: value for key, value in manifest.items() if key != "manifestSHA256"}
    encoded = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _read_test_rows(data_directory: Path, expected_manifest_sha256: str, expected_test_sha256: str):
    manifest_paths = [path for path in (data_directory / "manifest.json", data_directory / "dataset-manifest.json") if path.is_file()]
    if len(manifest_paths) != 1:
        raise ValueError("Prepared dataset must contain exactly one recognized manifest file.")
    manifest = _json_unique(manifest_paths[0].read_bytes(), "Prepared dataset manifest")
    if (manifest.get("manifestSHA256") != expected_manifest_sha256
            or _manifest_digest(manifest) != expected_manifest_sha256):
        raise ValueError("Prepared dataset manifest does not match the frozen adapter receipt.")
    if manifest.get("format") != "completions" or manifest.get("splits", {}).get("test", {}).get("sha256") != expected_test_sha256:
        raise ValueError("Prepared protected test split does not match the frozen adapter receipt.")
    content = (data_directory / "test.jsonl").read_bytes()
    actual_hash = hashlib.sha256(content).hexdigest()
    if actual_hash != expected_test_sha256:
        raise ValueError("Protected test split hash does not match its reviewed receipt.")
    expected_rows = manifest["splits"]["test"]["rows"]
    lines = content.decode("utf-8").splitlines()
    if len(lines) != expected_rows:
        raise ValueError("Protected test split row count does not match its reviewed receipt.")
    rows = []
    for line_number, line in enumerate(lines, 1):
        value = _json_unique(line.encode("utf-8"), f"Protected test line {line_number}")
        prompt, answer, labels = parse_record(value, "test", line_number)
        rows.append({"prompt": prompt, "answer": answer, "labels": labels})
    if not rows:
        raise ValueError("Protected test split is empty.")
    return rows, actual_hash


def evaluate_frozen_adapter(base_model_id: str, model_path: str, adapter_directory: str, prepared_dataset: str):
    """Load the frozen base and on-disk adapter in separate model instances, then score one heldout set."""
    adapter_root = Path(adapter_directory)
    record = _json_unique((adapter_root / ".orvlet-adapter.json").read_bytes(), "Adapter record")
    decision = record.get("decision")
    if (not isinstance(decision, dict) or decision.get("objective") != "orvlet-candidate-logloss-brier-v1"
            or decision.get("promptRevision") != PROMPT_REVISION
            or record.get("hyperparameters", {}).get("method") != "decision"):
        raise ValueError("Adapter has no compatible System One decision-training receipt.")
    if (not isinstance(decision.get("preparedManifestSHA256"), str)
            or not re.fullmatch(r"[0-9a-f]{64}", decision["preparedManifestSHA256"])
            or not isinstance(decision.get("protectedTestSHA256"), str)
            or not re.fullmatch(r"[0-9a-f]{64}", decision["protectedTestSHA256"])
            or not isinstance(decision.get("brierCoefficient"), (int, float))
            or isinstance(decision.get("brierCoefficient"), bool)
            or not math.isfinite(decision["brierCoefficient"])
            or not 0 <= decision["brierCoefficient"] <= 2):
        raise ValueError("Adapter decision receipt has invalid hashes or objective settings.")
    base_license = decision.get("baseModelLicense")
    if (not isinstance(base_license, dict) or base_license.get("category") == "unknown"
            or not (base_license.get("id") or base_license.get("name"))):
        raise ValueError("Adapter receipt has no known base-model license metadata.")
    if record.get("baseModel") != base_model_id:
        raise ValueError("Selected base model does not match the frozen adapter receipt.")
    weight_path = adapter_root / "adapters.safetensors"
    adapter_hash = hashlib.sha256(weight_path.read_bytes()).hexdigest()
    if adapter_hash != record.get("adapterSHA256"):
        raise ValueError("Adapter weights changed after the frozen adapter receipt was written.")

    marker = adapter_root / "decision-evaluation-consumed.json"
    started_at = datetime.now(timezone.utc).isoformat()
    marker_data = {"version": 1, "status": "consumed", "startedAt": started_at,
                   "preparedManifestSHA256": decision.get("preparedManifestSHA256"),
                   "protectedTestSHA256": decision.get("protectedTestSHA256")}
    descriptor = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        handle.write(json.dumps(marker_data, separators=(",", ":")) + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    directory_descriptor = os.open(adapter_root, os.O_RDONLY)
    try:
        os.fsync(directory_descriptor)
    finally:
        os.close(directory_descriptor)

    try:
        rows, test_hash = _read_test_rows(
            Path(prepared_dataset), decision["preparedManifestSHA256"], decision["protectedTestSHA256"]
        )
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
        os.environ["HF_DATASETS_OFFLINE"] = "1"
        from mlx_lm.utils import load
        import mlx.core as mx

        base, tokenizer = load(model_path, tokenizer_config={"trust_remote_code": False})
        base_rows = _encoded_rows(rows, tokenizer, 32_768)
        base_probabilities, targets = _candidate_probabilities(base, base_rows, mx)
        base_metrics = decision_metrics(base_probabilities, targets)
        del base
        mx.clear_cache()

        adapted, adapted_tokenizer = load(model_path, adapter_path=str(adapter_root), tokenizer_config={"trust_remote_code": False})
        if type(adapted_tokenizer) is not type(tokenizer):
            raise ValueError("Reloaded adapter tokenizer does not match the selected base model.")
        adapted_rows = _encoded_rows(rows, adapted_tokenizer, 32_768)
        adapted_probabilities, adapted_targets = _candidate_probabilities(adapted, adapted_rows, mx)
        if adapted_targets != targets:
            raise ValueError("Base and adapter evaluation candidate labels are inconsistent.")
        adapted_metrics = decision_metrics(adapted_probabilities, adapted_targets)
        result = {
            "version": 1,
            "objective": decision["objective"],
            "promptRevision": PROMPT_REVISION,
            "baseModel": base_model_id,
            "adapterSHA256": adapter_hash,
            "baseModelLicense": base_license,
            "preparedManifestSHA256": decision["preparedManifestSHA256"],
            "protectedTestSHA256": test_hash,
            "examples": len(rows),
            "loadedAdapterFromDisk": True,
            "base": base_metrics,
            "adapter": adapted_metrics,
            "delta": {key: adapted_metrics[key] - base_metrics[key] for key in ("accuracy", "logLoss", "brier", "expectedCalibrationError")},
            "startedAt": started_at,
            "completedAt": datetime.now(timezone.utc).isoformat(),
        }
        temporary = adapter_root / ".decision-evaluation.partial"
        temporary.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        os.chmod(temporary, 0o600)
        os.replace(temporary, marker)
        return result
    except Exception as error:
        marker_data.update({"status": "consumed_failed", "failureType": type(error).__name__})
        temporary = adapter_root / ".decision-evaluation.partial"
        temporary.write_text(json.dumps(marker_data, separators=(",", ":")) + "\n", encoding="utf-8")
        os.chmod(temporary, 0o600)
        os.replace(temporary, marker)
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--frozen", action="store_true", help="Confirm that the recipe, adapter and scorer are frozen before the one-shot test evaluation.")
    parser.add_argument("--base-model-id", required=True)
    parser.add_argument("--model-path", required=True)
    parser.add_argument("--adapter-directory", required=True)
    parser.add_argument("--prepared-dataset", required=True)
    args = parser.parse_args(argv)
    if not args.frozen:
        parser.error("Pass --frozen only after the model recipe and adapter are fixed.")
    try:
        result = evaluate_frozen_adapter(args.base_model_id, args.model_path, args.adapter_directory, args.prepared_dataset)
        sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
        return 0
    except Exception as error:
        sys.stderr.write(f"Decision evaluation failed ({type(error).__name__}); this protected holdout is consumed.\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
