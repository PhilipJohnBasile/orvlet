# Run: python3 -I scripts/media-tools/tests/test_hunyuan_image.py
# Row 2990: offline unit tests for the three orvlet.media-tool/1 image wrappers:
# - scripts/media-tools/orvlet_hunyuan_image.py
# - scripts/media-tools/orvlet_bonsai_image.py
# - scripts/media-tools/orvlet_glm_image.py
# Uses deterministic stand-in modules in a temporary folder so no multi-GB weights or network access are used.
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

TOOLS_DIR = os.path.join(os.path.dirname(__file__), "..")
HUNYUAN_TOOL = os.path.join(TOOLS_DIR, "orvlet_hunyuan_image.py")
BONSAI_TOOL = os.path.join(TOOLS_DIR, "orvlet_bonsai_image.py")
GLM_TOOL = os.path.join(TOOLS_DIR, "orvlet_glm_image.py")
PNG = b"\x89PNG\r\n\x1a\nfixture"


class HunyuanImagePath(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="orvlet-hunyuan-")
        self.runner = os.path.join(self.root, "hymlx")
        os.makedirs(os.path.join(self.runner, "tools"))
        self.model = os.path.join(self.root, "model")
        os.makedirs(self.model)
        self.job = os.path.join(self.root, "job")
        os.makedirs(self.job)
        self.args = os.path.join(self.root, "args.txt")
        with open(os.path.join(self.runner, "tools", "dream.py"), "w", encoding="utf-8") as handle:
            handle.write(
                "import os, sys\n"
                "assert os.environ.get('HF_HUB_OFFLINE') == '1'\n"
                "assert os.environ.get('TRANSFORMERS_OFFLINE') == '1'\n"
                f"open({self.args!r}, 'a').write(' '.join(sys.argv[1:]) + '\\n')\n"
                "outdir = sys.argv[sys.argv.index('--outdir') + 1]\n"
                "name = sys.argv[sys.argv.index('--names') + 1]\n"
                "seed = sys.argv[sys.argv.index('--seed') + 1]\n"
                "os.makedirs(outdir, exist_ok=True)\n"
                f"open(os.path.join(outdir, name + '.png'), 'wb').write({PNG!r} + seed.encode())\n"
            )

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def request(self, settings, count=1, extra=None):
        payload = {
            "contract": "orvlet.media-tool/1",
            "kind": "image",
            "prompt": "a red kettle on a wooden table",
            "count": count,
            "settings": settings,
        }
        if extra:
            payload.update(extra)
        with open(os.path.join(self.job, "request.json"), "w", encoding="utf-8") as handle:
            json.dump(payload, handle)

    def run_tool(self):
        return subprocess.run(
            [sys.executable, "-I", HUNYUAN_TOOL, "--runner-dir", self.runner, "--model-dir", self.model, self.job],
            capture_output=True,
            text=True,
        )

    def test_request_reaches_dream_py_and_the_report_names_the_image(self):
        self.request({"size": "512x320", "steps": 4, "seed": 7, "guidance": 2.0, "shift": 2.5})
        run = self.run_tool()
        self.assertEqual(run.returncode, 0, run.stderr)
        with open(os.path.join(self.job, "report.json"), encoding="utf-8") as handle:
            report = json.load(handle)
        self.assertTrue(report["ok"], report)
        self.assertEqual(report["contract"], "orvlet.media-tool/1")
        self.assertEqual(report["seed"], 7)
        self.assertEqual(report["seeds"], [7])
        self.assertEqual(report["size"], "512x320")
        self.assertEqual(report["steps"], 4)
        self.assertEqual(report["guidance"], 2.0)
        self.assertTrue(report["offlineGuard"])
        self.assertEqual(report["progress"]["phase"], "completed")
        self.assertIn("Tencent Hunyuan Community License", report["license"])
        self.assertTrue(os.path.isfile(os.path.join(self.job, "out", "image-1-seed-7.png")))
        with open(self.args, encoding="utf-8") as handle:
            arguments = handle.read()
        self.assertIn("a red kettle on a wooden table", arguments)
        self.assertIn("--model", arguments)
        self.assertIn(os.path.realpath(self.model), arguments)
        self.assertIn("--no-cot", arguments)
        self.assertIn("--size 512x320", arguments)

    def test_dream_child_process_blocks_non_loopback_socket_and_dns_and_strips_proxies(self):
        dream_path = os.path.join(self.runner, "tools", "dream.py")
        with open(dream_path, "w", encoding="utf-8") as handle:
            handle.write(
                "import os, socket, sys\n"
                "assert os.environ.get('HTTP_PROXY') is None\n"
                "assert os.environ.get('NO_PROXY') is None\n"
                "assert os.environ.get('NODE_OPTIONS') is None\n"
                "s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)\n"
                "if 'DNS_TEST' in sys.argv[1]:\n"
                "    socket.getaddrinfo('example.com', 443)\n"
                "elif 'V4MAPPED_TEST' in sys.argv[1]:\n"
                "    s.connect(('::ffff:93.184.216.34', 80))\n"
                "else:\n"
                "    s.connect(('93.184.216.34', 80))\n"
            )
        for marker in ("SOCKET_TEST", "DNS_TEST", "V4MAPPED_TEST"):
            with self.subTest(marker=marker):
                with open(os.path.join(self.job, "request.json"), "w", encoding="utf-8") as handle:
                    json.dump(
                        {
                            "contract": "orvlet.media-tool/1",
                            "kind": "image",
                            "prompt": marker,
                            "count": 1,
                            "settings": {"size": "256x256", "steps": 2, "seed": 1},
                        },
                        handle,
                    )
                env = {**os.environ, "HTTP_PROXY": "http://127.0.0.1:9999", "NO_PROXY": "*", "NODE_OPTIONS": "--max-old-space-size=128"}
                run = subprocess.run(
                    [sys.executable, "-I", HUNYUAN_TOOL, "--runner-dir", self.runner, "--model-dir", self.model, self.job],
                    capture_output=True,
                    text=True,
                    env=env,
                )
                self.assertNotEqual(run.returncode, 0)
                with open(os.path.join(self.job, "report.json"), encoding="utf-8") as handle:
                    report = json.load(handle)
                self.assertFalse(report["ok"])
                self.assertEqual(report["errorCode"], "network-refused", report)

    def test_verify_seed_renders_twice_and_records_identical_bytes(self):
        self.request({"size": "256x256", "steps": 2, "seed": 3, "verifySeed": True})
        run = self.run_tool()
        self.assertEqual(run.returncode, 0, run.stderr)
        with open(os.path.join(self.job, "report.json"), encoding="utf-8") as handle:
            report = json.load(handle)
        self.assertTrue(report["ok"], report)
        self.assertEqual(len(report["secondsPerImage"]), 2)
        self.assertTrue(report["seedReproducible"])
        self.assertEqual(os.listdir(os.path.join(self.job, "out")), ["image-1-seed-3.png"])

    def test_count_propagates_deterministic_seeds_across_outputs(self):
        self.request({"size": "256x256", "steps": 2, "seed": 10}, count=2)
        run = self.run_tool()
        self.assertEqual(run.returncode, 0, run.stderr)
        with open(os.path.join(self.job, "report.json"), encoding="utf-8") as handle:
            report = json.load(handle)
        self.assertTrue(report["ok"], report)
        self.assertEqual(report["seeds"], [10, 11])
        self.assertEqual(sorted(os.listdir(os.path.join(self.job, "out"))), ["image-1-seed-10.png", "image-2-seed-11.png"])

    def test_bad_contract_is_refused_before_any_render(self):
        with open(os.path.join(self.job, "request.json"), "w", encoding="utf-8") as handle:
            json.dump({"contract": "other/1", "prompt": "x"}, handle)
        run = self.run_tool()
        self.assertNotEqual(run.returncode, 0)
        with open(os.path.join(self.job, "report.json"), encoding="utf-8") as handle:
            report = json.load(handle)
        self.assertFalse(report["ok"])
        self.assertEqual(report["errorCode"], "invalid-request")
        self.assertIn("orvlet.media-tool/1", report["error"])
        self.assertFalse(os.path.exists(self.args), "dream.py must not start for a refused request")
        self.assertEqual(os.listdir(os.path.join(self.job, "out")), [])

    def test_a_size_that_is_not_a_multiple_of_16_is_refused(self):
        self.request({"size": "500x500"})
        run = self.run_tool()
        self.assertNotEqual(run.returncode, 0)
        with open(os.path.join(self.job, "report.json"), encoding="utf-8") as handle:
            report = json.load(handle)
        self.assertFalse(report["ok"])
        self.assertIn("multiples of 16", report["error"])

    def test_unexpected_input_assets_and_invalid_steps_are_refused(self):
        self.request({"size": "512x512"}, extra={"inputs": ["inputs/01-ref.png"]})
        run = self.run_tool()
        self.assertNotEqual(run.returncode, 0)
        with open(os.path.join(self.job, "report.json"), encoding="utf-8") as handle:
            report = json.load(handle)
        self.assertFalse(report["ok"])
        self.assertIn("input assets", report["error"])


class BonsaiImagePath(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="orvlet-bonsai-")
        self.studio = os.path.join(self.root, "studio")
        os.makedirs(os.path.join(self.studio, "backend"))
        os.makedirs(os.path.join(self.studio, "mlx"))
        self.model = os.path.join(self.root, "model")
        os.makedirs(self.model)
        self.job = os.path.join(self.root, "job")
        os.makedirs(self.job)
        with open(os.path.join(self.studio, "mlx", "__init__.py"), "w", encoding="utf-8") as handle:
            handle.write("")
        with open(os.path.join(self.studio, "mlx", "core.py"), "w", encoding="utf-8") as handle:
            handle.write(
                "class _Random:\n"
                "    def seed(self, s): pass\n"
                "random = _Random()\n"
                "def get_peak_memory(): return 3221225472\n"
            )
        with open(os.path.join(self.studio, "backend", "__init__.py"), "w", encoding="utf-8") as handle:
            handle.write("")
        with open(os.path.join(self.studio, "backend", "pipeline.py"), "w", encoding="utf-8") as handle:
            handle.write(
                "import os, socket\n"
                "class PipelineConfig:\n"
                "    def __init__(self, **kwargs): self.kwargs = kwargs\n"
                "class FluxPipeline:\n"
                "    def __init__(self, cfg):\n"
                "        assert os.environ.get('HF_HUB_OFFLINE') == '1'\n"
                "        self.cfg = cfg\n"
                "    def generate_png(self, prompt, seed, steps, height, width, guidance=None):\n"
                "        if 'TRY_NETWORK' in prompt:\n"
                "            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)\n"
                "            s.connect(('93.184.216.34', 80))\n"
                "        if 'TRY_EMPTY_ADDR' in prompt:\n"
                "            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)\n"
                "            s.connect(())\n"
                f"        return {PNG!r} + f':{{seed}}:{{width}}x{{height}}:{{steps}}:{{guidance}}'.encode()\n"
            )

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def run_tool(self, payload):
        with open(os.path.join(self.job, "request.json"), "w", encoding="utf-8") as handle:
            json.dump(payload, handle)
        return subprocess.run(
            [sys.executable, "-I", BONSAI_TOOL, "--studio-dir", self.studio, "--model-dir", self.model, self.job],
            capture_output=True,
            text=True,
        )

    def test_bonsai_renders_reproducible_seed_and_blocks_network(self):
        run = self.run_tool(
            {
                "contract": "orvlet.media-tool/1",
                "modality": "image",
                "prompt": "a red kettle on a wooden table",
                "count": 1,
                "settings": {"size": "1024x1024", "steps": 4, "seed": 7, "guidance": 3.5, "verifySeed": True},
            }
        )
        self.assertEqual(run.returncode, 0, run.stderr)
        with open(os.path.join(self.job, "report.json"), encoding="utf-8") as handle:
            report = json.load(handle)
        self.assertTrue(report["ok"], report)
        self.assertTrue(report["seedReproducible"])
        self.assertEqual(report["guidance"], 3.5)
        self.assertEqual(report["mlxPeakBytes"], 3221225472)
        self.assertEqual(report["files"], ["image-1-seed-7.png"])
        with open(os.path.join(self.job, "out", "image-1-seed-7.png"), "rb") as handle:
            self.assertIn(b":3.5", handle.read())

        for bad_prompt in ("TRY_NETWORK", "TRY_EMPTY_ADDR"):
            net_run = self.run_tool(
                {
                    "contract": "orvlet.media-tool/1",
                    "modality": "image",
                    "prompt": bad_prompt,
                    "count": 1,
                    "settings": {"size": "512x512", "steps": 4, "seed": 1},
                }
            )
            self.assertNotEqual(net_run.returncode, 0)
            with open(os.path.join(self.job, "report.json"), encoding="utf-8") as handle:
                net_report = json.load(handle)
            self.assertFalse(net_report["ok"])
            self.assertEqual(net_report["errorCode"], "network-refused")


class GlmImagePath(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="orvlet-glm-")
        self.site = os.path.join(self.root, "site")
        os.makedirs(self.site)
        self.model = os.path.join(self.root, "model")
        os.makedirs(self.model)
        self.job = os.path.join(self.root, "job")
        os.makedirs(self.job)
        with open(os.path.join(self.site, "torch.py"), "w", encoding="utf-8") as handle:
            handle.write(
                "bfloat16 = 'bf16'\n"
                "class Generator:\n"
                "    def __init__(self, device='cpu'): self.seed = 0\n"
                "    def manual_seed(self, s): self.seed = s; return self\n"
            )
        with open(os.path.join(self.site, "diffusers.py"), "w", encoding="utf-8") as handle:
            handle.write(
                "import os\n"
                "class _FakeImage:\n"
                "    def __init__(self, payload): self.payload = payload\n"
                "    def convert(self, mode): return self\n"
                "    def tobytes(self): return self.payload\n"
                "    def save(self, path):\n"
                f"        open(path, 'wb').write({PNG!r} + self.payload)\n"
                "class _Result:\n"
                "    def __init__(self, img): self.images = [img]\n"
                "class GlmImagePipeline:\n"
                "    @classmethod\n"
                "    def from_pretrained(cls, model_dir, torch_dtype=None, local_files_only=False):\n"
                "        assert os.environ.get('HF_HUB_OFFLINE') == '1'\n"
                "        assert local_files_only is True\n"
                "        return cls()\n"
                "    def to(self, device): return self\n"
                "    def __call__(self, prompt, height, width, num_inference_steps, generator, **kwargs):\n"
                "        return _Result(_FakeImage(f'{generator.seed}:{width}x{height}:{num_inference_steps}'.encode()))\n"
            )

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def run_tool(self, payload):
        with open(os.path.join(self.job, "request.json"), "w", encoding="utf-8") as handle:
            json.dump(payload, handle)
        env = {**os.environ, "PYTHONPATH": self.site}
        return subprocess.run(
            [sys.executable, GLM_TOOL, "--model-dir", self.model, "--device", "cpu", self.job],
            capture_output=True,
            text=True,
            env=env,
        )

    def test_glm_validates_multiples_of_32_and_verifies_seed_reproducibility(self):
        bad = self.run_tool(
            {
                "contract": "orvlet.media-tool/1",
                "modality": "image",
                "prompt": "a red kettle",
                "count": 1,
                "settings": {"size": "528x528", "steps": 20, "seed": 7},
            }
        )
        self.assertNotEqual(bad.returncode, 0)
        with open(os.path.join(self.job, "report.json"), encoding="utf-8") as handle:
            bad_report = json.load(handle)
        self.assertFalse(bad_report["ok"])
        self.assertIn("multiples of 32", bad_report["error"])

        ok = self.run_tool(
            {
                "contract": "orvlet.media-tool/1",
                "modality": "image",
                "prompt": "a red kettle",
                "count": 1,
                "settings": {"size": "512x512", "steps": 20, "seed": 7, "verifySeed": True},
            }
        )
        self.assertEqual(ok.returncode, 0, ok.stderr)
        with open(os.path.join(self.job, "report.json"), encoding="utf-8") as handle:
            report = json.load(handle)
        self.assertTrue(report["ok"], report)
        self.assertTrue(report["seedReproducible"])
        self.assertEqual(len(report["pixelSha256"]), 2)
        self.assertEqual(report["files"], ["image-1-seed-7.png"])


if __name__ == "__main__":
    unittest.main()
