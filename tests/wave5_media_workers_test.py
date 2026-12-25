# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Hermetic unit and offline-guard tests for Wave 5 Python workers."""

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

REPO_ROOT = Path(__file__).resolve().parents[1]
FLUX_WORKER = REPO_ROOT / "packages" / "services" / "src" / "image" / "orvlet_flux2_klein_edit.py"
MASK_WORKER = REPO_ROOT / "packages" / "services" / "src" / "image" / "orvlet_auto_mask_worker.py"
AUDIO_WORKER = REPO_ROOT / "packages" / "services" / "src" / "audio-studio" / "orvlet_audio_worker.py"
VIDEO_WORKER = REPO_ROOT / "packages" / "services" / "src" / "media" / "orvlet_video_worker.py"
IDOL_WORKER = REPO_ROOT / "packages" / "services" / "src" / "media" / "orvlet_idol_splat_worker.py"


def load_module(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, str(path))
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def parse_jsonl_events(stdout: str):
    events = []
    for line in stdout.splitlines():
        line = line.strip()
        if line.startswith("{"):
            events.append(json.loads(line))
    return events


def write_minimal_png(path: Path, width: int = 8, height: int = 8):
    import zlib

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw = bytearray()
    for _y in range(height):
        raw.append(0)
        raw.extend(b"\x20\x80\xe0" * width)
    idat = zlib.compress(bytes(raw))
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")
    path.write_bytes(png)


class Wave5OfflineGuardTests(unittest.TestCase):
    def test_all_workers_strip_proxies_and_block_non_loopback_sockets(self):
        probe = """
import importlib.util, os, socket
spec = importlib.util.spec_from_file_location("worker", WORKER_PATH)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NODE_OPTIONS"):
    assert k not in os.environ, f"{k} leaked into worker"
assert os.environ.get("HF_HUB_OFFLINE") == "1"
assert os.environ.get("TRANSFORMERS_OFFLINE") == "1"
assert os.environ.get("DIFFUSERS_OFFLINE") == "1"
assert os.environ.get("HF_HUB_DISABLE_TELEMETRY") == "1"
mod.install_offline_guard()
assert mod._is_loopback_host("127.0.0.1") is True
assert mod._is_loopback_host("::1") is True
assert mod._is_loopback_host("::ffff:127.0.0.1") is True
assert mod._is_loopback_host("localhost") is True
assert mod._is_loopback_host("8.8.8.8") is False
assert mod._is_loopback_host("::ffff:8.8.8.8") is False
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
    assert blocked, f"Expected offline block for {bad}"
dns_blocked = False
try:
    socket.getaddrinfo("huggingface.co", 443)
except PermissionError:
    dns_blocked = True
assert dns_blocked, "Expected DNS offline block"
print("GUARD_OK")
"""
        env = dict(os.environ)
        env.update(
            HTTP_PROXY="http://127.0.0.1:9999",
            HTTPS_PROXY="http://127.0.0.1:9999",
            ALL_PROXY="socks5://127.0.0.1:9999",
            NODE_OPTIONS="--inspect",
        )
        for worker in (FLUX_WORKER, MASK_WORKER, AUDIO_WORKER, VIDEO_WORKER, IDOL_WORKER):
            with self.subTest(worker=worker.name):
                code = f"WORKER_PATH = {str(worker)!r}\n" + probe
                proc = subprocess.run(
                    [sys.executable, "-I", "-c", code],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
                self.assertIn("GUARD_OK", proc.stdout)


class Wave5WorkerValidationAndSerializationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="orvlet-wave5-py-"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_video_worker_rejects_invalid_inputs_and_symlink_escapes_in_isolated_mode(self):
        root = self.tmp / "workspace"
        outside = self.tmp / "outside"
        model_dir = self.tmp / "ltx-model"
        root.mkdir()
        outside.mkdir()
        model_dir.mkdir()
        (model_dir / "model_index.json").write_text(json.dumps({"_class_name": "LTXPipeline"}), encoding="utf-8")

        # Non-8k+1 frame count rejected before diffusers import
        bad_frames = subprocess.run(
            [
                sys.executable,
                "-I",
                str(VIDEO_WORKER),
                "--model-dir", str(model_dir),
                "--prompt", "ocean waves",
                "--output", str(root / "clip.mp4"),
                "--allowed-root", str(root),
                "--width", "512",
                "--height", "512",
                "--num-frames", "20",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(bad_frames.returncode, 0)
        events = parse_jsonl_events(bad_frames.stdout)
        self.assertEqual(events[-1]["errorCode"], "invalid-frame-count")

        # Symlink escape rejected before diffusers import
        escaped = root / "escape.mp4"
        escaped.symlink_to(outside / "pwned.mp4")
        symlink_proc = subprocess.run(
            [
                sys.executable,
                "-I",
                str(VIDEO_WORKER),
                "--model-dir", str(model_dir),
                "--prompt", "ocean waves",
                "--output", str(escaped),
                "--allowed-root", str(root),
                "--width", "512",
                "--height", "512",
                "--num-frames", "25",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(symlink_proc.returncode, 0)
        events = parse_jsonl_events(symlink_proc.stdout)
        self.assertEqual(events[-1]["errorCode"], "path-outside-root")

    def test_flux_worker_refuses_text_only_pipeline_before_inference(self):
        root = self.tmp / "flux-ws"
        root.mkdir()
        ref = root / "ref.png"
        write_minimal_png(ref)
        model_dir = self.tmp / "text-only-model"
        model_dir.mkdir()
        (model_dir / "model_index.json").write_text(json.dumps({"_class_name": "StableDiffusionPipeline"}), encoding="utf-8")

        proc = subprocess.run(
            [
                sys.executable,
                "-I",
                str(FLUX_WORKER),
                "--model-dir", str(model_dir),
                "--prompt", "turn golden hour",
                "--reference-image", str(ref),
                "--output", str(root / "out.png"),
                "--allowed-root", str(root),
                "--steps", "4",
                "--width", "64",
                "--height", "64",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(proc.returncode, 0)
        events = parse_jsonl_events(proc.stdout)
        self.assertEqual(events[-1]["errorCode"], "edit-unsupported-by-model")

    def test_flux_worker_unpacks_3d_latents_and_preserves_outside_mask_pixels(self):
        mod = load_module(FLUX_WORKER, "flux_worker_row2629_mod")

        class FakeTensor:
            def __init__(self, shape, ops=None):
                self.shape = tuple(shape)
                self.ndim = len(self.shape)
                self.ops = list(ops or [])

            def permute(self, *dims):
                return FakeTensor(tuple(self.shape[d] for d in dims), self.ops + [("permute", dims)])

            def reshape(self, *shape):
                return FakeTensor(tuple(shape), self.ops + [("reshape", shape)])

            def contiguous(self):
                return FakeTensor(self.shape, self.ops + [("contiguous",)])

        packed = FakeTensor((1, 1024, 128))
        unpacked = mod.unpack_packed_latents_if_needed(packed, width=512, height=512, vae_scale=8)
        self.assertEqual(unpacked.shape, (1, 128, 32, 32))
        self.assertEqual(unpacked.ops, [("permute", (0, 2, 1)), ("reshape", (1, 128, 32, 32)), ("contiguous",)])

        already_4d = FakeTensor((1, 128, 32, 32))
        untouched = mod.unpack_packed_latents_if_needed(already_4d, width=512, height=512, vae_scale=8)
        self.assertEqual(untouched.ops, [])

        try:
            from PIL import Image
        except ImportError:
            return
        src = Image.new("RGB", (8, 8), (10, 20, 30))
        edited = Image.new("RGB", (8, 8), (210, 220, 230))
        mask = Image.new("L", (8, 8), 0)
        for y in range(2, 6):
            for x in range(2, 6):
                mask.putpixel((x, y), 255)
        out = mod.composite_masked_edit(edited, src, mask, strength=0.5, pipeline_accepts_strength=False)
        for y in range(8):
            for x in range(8):
                if 2 <= x < 6 and 2 <= y < 6:
                    self.assertNotEqual(out.getpixel((x, y)), (10, 20, 30))
                    self.assertNotEqual(out.getpixel((x, y)), (210, 220, 230))
                else:
                    self.assertEqual(out.getpixel((x, y)), (10, 20, 30))

    def test_idol_worker_reports_missing_weights_and_serializes_splat_and_ply(self):
        root = self.tmp / "idol-ws"
        outside = self.tmp / "outside"
        root.mkdir()
        outside.mkdir()
        img = root / "subject.png"
        write_minimal_png(img)
        secret_img = outside / "secret.png"
        write_minimal_png(secret_img)
        escape_link = root / "escape.png"
        escape_link.symlink_to(secret_img)

        incomplete_model = self.tmp / "idol-incomplete"
        incomplete_model.mkdir()
        (incomplete_model / "config.json").write_text("{}", encoding="utf-8")

        # Symlink escape check
        esc_proc = subprocess.run(
            [
                sys.executable,
                "-I",
                str(IDOL_WORKER),
                "--model-dir", str(incomplete_model),
                "--input-image", str(escape_link),
                "--output", str(root / "out.splat"),
                "--allowed-root", str(root),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(esc_proc.returncode, 0)
        self.assertEqual(parse_jsonl_events(esc_proc.stdout)[-1]["errorCode"], "path-outside-root")

        # Missing safetensors weights diagnostic
        miss_proc = subprocess.run(
            [
                sys.executable,
                "-I",
                str(IDOL_WORKER),
                "--model-dir", str(incomplete_model),
                "--input-image", str(img),
                "--output", str(root / "out.splat"),
                "--allowed-root", str(root),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(miss_proc.returncode, 0)
        err = parse_jsonl_events(miss_proc.stdout)[-1]
        self.assertEqual(err["errorCode"], "missing-idol-weights")
        self.assertIn("denoiser.safetensors", err["missingFiles"])

        # Real missing-dependency diagnostic with full fake checkpoint layout
        full_model = self.tmp / "idol-full"
        full_model.mkdir()
        (full_model / "config.json").write_text(
            json.dumps({"image_encoders": {"dinov3": "facebook/dinov3-vith16plus-pretrain-lvd1689m"}}),
            encoding="utf-8",
        )
        for name in ("birefnet.safetensors", "decoder.safetensors", "decoder_gs.safetensors", "denoiser.safetensors"):
            (full_model / name).write_bytes(b"weights")

        dep_proc = subprocess.run(
            [
                sys.executable,
                "-I",
                str(IDOL_WORKER),
                "--model-dir", str(full_model),
                "--input-image", str(img),
                "--output", str(root / "out.splat"),
                "--allowed-root", str(root),
            ],
            env={"PATH": os.environ.get("PATH", ""), "HF_HUB_CACHE": str(self.tmp / "empty-hub")},
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(dep_proc.returncode, 0)
        dep_err = parse_jsonl_events(dep_proc.stdout)[-1]
        self.assertEqual(dep_err["errorCode"], "missing-dependency")
        self.assertTrue(any(m in dep_err["missingDependencies"] for m in ("pytorch3d", "gsplat")))
        self.assertIn("facebook/dinov3-vith16plus-pretrain-lvd1689m", dep_err["missingEncoders"])

        # Binary .splat and .ply format serializer verification
        mod = load_module(IDOL_WORKER, "idol_worker_test_mod")
        gaussians = [
            {"xyz": [-1.0, 0.5, -0.25], "scale": [0.1, 0.2, 0.3], "rgba": [255, 128, 64, 200], "rot_u8": [255, 128, 128, 128], "rot_f": [1.0, 0.0, 0.0, 0.0]},
            {"xyz": [2.0, -1.5, 3.25], "scale": [0.4, 0.5, 0.6], "rgba": [10, 20, 30, 255], "rot_u8": [128, 255, 128, 128], "rot_f": [0.0, 1.0, 0.0, 0.0]},
        ]
        splat_bytes = mod.serialize_binary_splat(gaussians)
        self.assertEqual(len(splat_bytes), 64)
        bounds = mod.compute_bounds(gaussians)
        self.assertEqual(bounds, {"min": [-1.0, -1.5, -0.25], "max": [2.0, 0.5, 3.25]})
        ply_bytes = mod.serialize_binary_ply(gaussians)
        self.assertTrue(ply_bytes.startswith(b"ply\nformat binary_little_endian 1.0\nelement vertex 2\n"))

    def test_audio_worker_validates_lyrics_and_moss_tokenizer_offline(self):
        model_dir = self.tmp / "yue2-dir"
        model_dir.mkdir()
        proc_yue = subprocess.run(
            [
                sys.executable,
                "-I",
                str(AUDIO_WORKER),
                "yue2",
                "--model-dir", str(model_dir),
                "--prompt", "indie pop song",
                "--lyrics", "   ",
                "--output", str(self.tmp / "song.wav"),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(proc_yue.returncode, 0)
        self.assertEqual(parse_jsonl_events(proc_yue.stdout)[-1]["errorCode"], "lyrics-required")

        moss_dir = self.tmp / "OpenMOSS-Team--MOSS-SoundEffect"
        moss_dir.mkdir()
        (moss_dir / "config.json").write_text(json.dumps({"model_type": "moss_tts_delay"}), encoding="utf-8")
        proc_moss = subprocess.run(
            [
                sys.executable,
                "-I",
                str(AUDIO_WORKER),
                "moss-soundeffect",
                "--model-dir", str(moss_dir),
                "--prompt", "thunderstorm rain on window",
                "--output", str(self.tmp / "sfx.wav"),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(proc_moss.returncode, 0)
        self.assertEqual(parse_jsonl_events(proc_moss.stdout)[-1]["errorCode"], "missing-moss-tokenizer")


if __name__ == "__main__":
    unittest.main()
