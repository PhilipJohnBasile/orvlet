#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Hermetic unit and subprocess tests for CRANE nullspace merge (AX-6, arXiv:2605.14084)."""

import importlib.util
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[1]
CRANE_WORKER = REPO_ROOT / "packages" / "services" / "src" / "weight-space" / "orvlet_crane_merge.py"


def load_crane_module():
    spec = importlib.util.spec_from_file_location("orvlet_crane_merge", str(CRANE_WORKER))
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _f32_to_bf16_bytes(arr: np.ndarray) -> bytes:
    f32 = np.ascontiguousarray(arr, dtype=np.float32)
    bits = f32.view(np.uint32)
    return (((bits + 0x7FFF + ((bits >> 16) & 1)) >> 16).astype(np.uint16)).tobytes()


def write_safetensors(path: Path, tensors: dict[str, tuple[str, np.ndarray]]) -> None:
    header: dict[str, object] = {"__metadata__": {"format": "pt"}}
    offset = 0
    payloads: list[bytes] = []
    for name, (dtype, arr) in tensors.items():
        if dtype == "BF16":
            raw = _f32_to_bf16_bytes(arr)
        else:
            np_dt = {"F32": np.float32, "F64": np.float64, "F16": np.float16}[dtype]
            raw = np.ascontiguousarray(arr, dtype=np_dt).tobytes()
        header[name] = {
            "dtype": dtype,
            "shape": list(arr.shape),
            "data_offsets": [offset, offset + len(raw)],
        }
        offset += len(raw)
        payloads.append(raw)
    encoded_header = json.dumps(header, separators=(",", ":")).encode("utf-8")
    encoded_header += b" " * ((-len(encoded_header)) % 8)
    with open(path, "wb") as handle:
        handle.write(struct.pack("<Q", len(encoded_header)))
        handle.write(encoded_header)
        for chunk in payloads:
            handle.write(chunk)


def read_safetensors(path: Path) -> dict[str, tuple[str, np.ndarray]]:
    with open(path, "rb") as handle:
        header_len = struct.unpack("<Q", handle.read(8))[0]
        header = json.loads(handle.read(header_len).decode("utf-8"))
        data_start = 8 + header_len
        out: dict[str, tuple[str, np.ndarray]] = {}
        for name, entry in header.items():
            if name == "__metadata__":
                continue
            dtype = entry["dtype"]
            shape = tuple(entry["shape"])
            start, end = entry["data_offsets"]
            handle.seek(data_start + start)
            raw = handle.read(end - start)
            if dtype == "BF16":
                u32 = np.frombuffer(raw, dtype=np.uint16).astype(np.uint32) << 16
                arr = u32.view(np.float32).reshape(shape)
            else:
                np_dt = {"F32": np.float32, "F64": np.float64, "F16": np.float16}[dtype]
                arr = np.frombuffer(raw, dtype=np_dt).reshape(shape).copy()
            out[name] = (dtype, arr)
    return out


class CraneNullspaceMergeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="orvlet-crane-py-"))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_offline_audit_hook_and_proxy_stripping_under_isolated_python(self) -> None:
        probe = f"""
import importlib.util, os, socket
spec = importlib.util.spec_from_file_location("crane", {str(CRANE_WORKER)!r})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NODE_OPTIONS"):
    assert k not in os.environ, f"{{k}} leaked"
assert os.environ.get("HF_HUB_OFFLINE") == "1"
assert os.environ.get("TRANSFORMERS_OFFLINE") == "1"
assert mod._is_loopback_host("127.0.0.1") is True
assert mod._is_loopback_host("::1") is True
assert mod._is_loopback_host("8.8.8.8") is False
for bad in (("8.8.8.8", 443), ("::ffff:8.8.8.8", 443)):
    blocked = False
    try:
        s = socket.socket(socket.AF_INET6 if ":" in bad[0] else socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.connect(bad)
        finally:
            s.close()
    except PermissionError:
        blocked = True
    assert blocked, f"Expected offline block for {{bad}}"
dns_blocked = False
try:
    socket.getaddrinfo("huggingface.co", 443)
except PermissionError:
    dns_blocked = True
assert dns_blocked
print("CRANE_OFFLINE_OK")
"""
        env = dict(os.environ)
        env.update(
            HTTP_PROXY="http://127.0.0.1:9999",
            HTTPS_PROXY="http://127.0.0.1:9999",
            ALL_PROXY="socks5://127.0.0.1:9999",
            NODE_OPTIONS="--inspect",
        )
        proc = subprocess.run([sys.executable, "-I", "-c", probe], env=env, capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertIn("CRANE_OFFLINE_OK", proc.stdout)

    def test_streaming_crane_preserves_format_nullspace_and_transfers_reasoning(self) -> None:
        rng = np.random.default_rng(260514084)
        out_dim, in_dim = 16, 32
        q, _ = np.linalg.qr(rng.normal(size=(in_dim, 8)))
        v_format = q[:, :4]  # [32, 4] orthonormal format-critical directions
        v_reason = q[:, 4:8]  # [32, 4] orthogonal reasoning directions

        w_inst_f32 = rng.normal(0.0, 0.2, size=(out_dim, in_dim)).astype(np.float32)
        coeff_fmt = rng.normal(0.0, 1.5, size=(out_dim, 4))
        coeff_rsn = rng.normal(0.0, 1.2, size=(out_dim, 4))
        delta_fmt = (coeff_fmt @ v_format.T).astype(np.float32)
        delta_rsn = (coeff_rsn @ v_reason.T).astype(np.float32)
        w_think_f32 = w_inst_f32 + delta_fmt + delta_rsn

        w_inst_f64 = rng.normal(0.0, 0.2, size=(out_dim, in_dim)).astype(np.float64)
        w_think_f64 = w_inst_f64 + (coeff_fmt @ v_format.T) + (coeff_rsn @ v_reason.T)

        norm_inst = rng.normal(1.0, 0.05, size=(in_dim,)).astype(np.float32)
        norm_think = (norm_inst + 0.75).astype(np.float32)
        emb_inst = rng.normal(0.0, 0.1, size=(12, in_dim)).astype(np.float32)
        emb_think = (emb_inst + 0.5).astype(np.float32)
        bf16_inst = rng.normal(0.0, 0.1, size=(out_dim, in_dim)).astype(np.float32)
        bf16_think = (bf16_inst + (coeff_fmt @ v_format.T) + (coeff_rsn @ v_reason.T)).astype(np.float32)

        inst_path = self.tmp / "instruct.safetensors"
        think_path = self.tmp / "thinking.safetensors"
        out_path = self.tmp / "merged.safetensors"
        cal_path = self.tmp / "calibration.json"

        write_safetensors(
            inst_path,
            {
                "model.embed_tokens.weight": ("F32", emb_inst),
                "model.layers.0.self_attn.q_proj.weight": ("F32", w_inst_f32),
                "model.layers.0.mlp.down_proj.weight": ("F64", w_inst_f64),
                "model.layers.0.mlp.up_proj.weight": ("BF16", bf16_inst),
                "model.norm.weight": ("F32", norm_inst),
            },
        )
        write_safetensors(
            think_path,
            {
                "model.embed_tokens.weight": ("F32", emb_think),
                "model.layers.0.self_attn.q_proj.weight": ("F32", w_think_f32),
                "model.layers.0.mlp.down_proj.weight": ("F64", w_think_f64),
                "model.layers.0.mlp.up_proj.weight": ("BF16", bf16_think),
                "model.norm.weight": ("F32", norm_think),
            },
        )
        cal_path.write_text(
            json.dumps(
                {
                    "global": {
                        "side": "right",
                        "basisMatrix": v_format.tolist(),
                        "singularValues": [12.0, 10.0, 8.0, 6.0],
                        "topK": 4,
                    }
                }
            ),
            encoding="utf-8",
        )

        proc = subprocess.run(
            [
                sys.executable,
                "-I",
                str(CRANE_WORKER),
                "--instruct", str(inst_path),
                "--thinking", str(think_path),
                "--output", str(out_path),
                "--calibration", str(cal_path),
                "--top-k", "4",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        report = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertTrue(report["ok"])
        self.assertEqual(report["summary"]["mergedTensorCount"], 3)
        self.assertEqual(report["summary"]["preservedTensorCount"], 2)

        merged = read_safetensors(out_path)
        # 1. Exact 1-D norms & embeddings preserved verbatim.
        np.testing.assert_array_equal(merged["model.norm.weight"][1], norm_inst)
        np.testing.assert_array_equal(merged["model.embed_tokens.weight"][1], emb_inst)

        # 2. Exact orthogonality along protected format-critical subspace: ||(W_merged - W_instruct) @ V_format|| ~ 0.
        diff_f32 = merged["model.layers.0.self_attn.q_proj.weight"][1].astype(np.float64) - w_inst_f32.astype(np.float64)
        diff_f64 = merged["model.layers.0.mlp.down_proj.weight"][1] - w_inst_f64
        self.assertLess(np.linalg.norm(diff_f32 @ v_format), 1e-5)
        self.assertLess(np.linalg.norm(diff_f64 @ v_format), 1e-12)

        # 3. Reasoning subspace edit transfers cleanly.
        self.assertLess(np.linalg.norm(diff_f32 @ v_reason - coeff_rsn), 1e-5)
        self.assertLess(np.linalg.norm(diff_f64 @ v_reason - coeff_rsn), 1e-12)

    def test_calibration_svd_basis_and_graduated_sigmoid_and_taylor_gate(self) -> None:
        mod = load_crane_module()
        rng = np.random.default_rng(42)

        # Graduated sigmoidal damping smoothly transitions from near-1 to near-0 across spectrum.
        alpha = mod.compute_sigmoidal_damping(np.array([100.0, 20.0, 1.0, 0.1, 1e-4]), sigmoid_slope=12.0, sigmoid_center=0.01)
        self.assertGreater(alpha[0], 0.999999)
        self.assertGreater(alpha[1], 0.999999)
        self.assertAlmostEqual(float(alpha[2]), 0.5, places=6)
        self.assertLess(alpha[3], 1e-9)
        self.assertTrue(np.all(np.diff(alpha) < 0))

        # Calibration activation snapshot SVD extraction.
        in_dim, out_dim = 24, 12
        q, _ = np.linalg.qr(rng.normal(size=(in_dim, 6)))
        v_fmt = q[:, :3]
        v_rsn = q[:, 3:6]
        # Build activations strictly spanning v_fmt with huge singular values vs tiny ambient noise.
        acts = (rng.normal(size=(64, 3)) * np.array([20.0, 15.0, 10.0])) @ v_fmt.T

        w_inst = rng.normal(0.0, 0.1, size=(out_dim, in_dim)).astype(np.float64)
        rsn_coeff = rng.normal(0.0, 1.0, size=(out_dim, 3))
        fmt_coeff = rng.normal(0.0, 2.0, size=(out_dim, 3))
        w_think = w_inst + fmt_coeff @ v_fmt.T + rsn_coeff @ v_rsn.T

        inst_p = self.tmp / "a.safetensors"
        think_p = self.tmp / "b.safetensors"
        out_p = self.tmp / "c.safetensors"
        cal_p = self.tmp / "acts.json"
        write_safetensors(inst_p, {"proj.weight": ("F64", w_inst)})
        write_safetensors(think_p, {"proj.weight": ("F64", w_think)})
        cal_p.write_text(json.dumps({"tensors": {"proj.weight": {"activations": acts.tolist(), "side": "right", "topK": 3}}}), encoding="utf-8")

        report = mod.run_crane_merge(
            instruct_path=inst_p,
            thinking_path=think_p,
            output_path=out_p,
            calibration_path=cal_p,
            top_k=3,
        )
        self.assertTrue(report["ok"])
        merged = read_safetensors(out_p)["proj.weight"][1]
        diff = merged - w_inst
        self.assertLess(np.linalg.norm(diff @ v_fmt), 1e-10)
        self.assertLess(np.linalg.norm(diff @ v_rsn - rsn_coeff), 1e-10)

        # Conservative Taylor Gate blocks format-risky entries when format_grad / reasoning_grad supplied.
        w_i = np.zeros((2, 4), dtype=np.float64)
        w_t = np.array([[1.0, 1.0, 0.1, 0.0], [1.0, -1.0, 0.0, 0.2]], dtype=np.float64)
        reasoning_grad = np.array([[-1.0, -1.0, -0.1, 0.0], [-1.0, -1.0, 0.0, -1.0]], dtype=np.float64)
        format_grad = np.array([[0.0, 3.0, 0.0, 0.0], [0.0, 0.0, 0.0, 0.0]], dtype=np.float64)
        gated, _ = mod.crane_nullspace_edit_tensor(
            w_i,
            w_t,
            magnitude_percentile=25.0,
            taylor_threshold=0.5,
            taylor_safety_weight=1.0,
            reasoning_grad=reasoning_grad,
            format_grad=format_grad,
        )
        # Entry (0,0) has reasoning gain +1.0, format risk 0 -> kept.
        self.assertAlmostEqual(gated[0, 0], 1.0)
        # Entry (0,1) has reasoning gain +1.0, format risk 3.0 -> net -2.0 < 0.5 -> blocked!
        self.assertAlmostEqual(gated[0, 1], 0.0)
        # Entry (1,1) has reasoning gain -(-1)*(-1) = -1.0 < 0.5 -> blocked!
        self.assertAlmostEqual(gated[1, 1], 0.0)

    def test_refuses_symlinks_and_existing_output(self) -> None:
        inst_p = self.tmp / "inst.safetensors"
        think_p = self.tmp / "think.safetensors"
        write_safetensors(inst_p, {"w": ("F32", np.ones((4, 4), dtype=np.float32))})
        write_safetensors(think_p, {"w": ("F32", np.ones((4, 4), dtype=np.float32) * 2)})

        link_p = self.tmp / "sym.safetensors"
        link_p.symlink_to(inst_p)
        out_p = self.tmp / "out.safetensors"

        proc = subprocess.run(
            [sys.executable, "-I", str(CRANE_WORKER), "--instruct", str(link_p), "--thinking", str(think_p), "--output", str(out_p)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("symlink-refused", proc.stdout)
        self.assertFalse(out_p.exists())

        out_p.write_bytes(b"keep-existing")
        proc2 = subprocess.run(
            [sys.executable, "-I", str(CRANE_WORKER), "--instruct", str(inst_p), "--thinking", str(think_p), "--output", str(out_p)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(proc2.returncode, 0)
        self.assertEqual(out_p.read_bytes(), b"keep-existing")


if __name__ == "__main__":
    unittest.main()
