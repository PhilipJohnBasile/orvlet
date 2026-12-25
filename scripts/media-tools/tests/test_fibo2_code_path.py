# Run: python3 -I scripts/media-tools/tests/test_fibo2_code_path.py
# FIBO 2's gated weights are the owner's step, so its code path is tested against a stand-in: a fake `mflux-generate-fibo2` that
# records its arguments and writes a small PNG. This checks the tool, not the model.
import importlib.util, json, os, stat, subprocess, sys, tempfile, unittest

TOOL = os.path.join(os.path.dirname(__file__), "..", "orvlet_mlx_image.py")

CAPTION = {"short_description": "A red kettle.", "objects": [{"description": "kettle", "location": "center"}]}


class Fibo2Path(unittest.TestCase):
    def run_tool(self, prompt, extra_settings=None):
        with tempfile.TemporaryDirectory() as root:
            bin_dir = os.path.join(root, "bin")
            os.makedirs(bin_dir)
            fake = os.path.join(bin_dir, "mflux-generate-fibo2")
            with open(fake, "w") as handle:
                handle.write(
                    "#!/bin/sh\n"
                    f"echo \"$@\" > {root}/args.txt\n"
                    "out=\"\"; while [ $# -gt 0 ]; do if [ \"$1\" = --output ]; then out=\"$2\"; fi; shift; done\n"
                    "printf '\\211PNG\\r\\n\\032\\n' > \"$out\"\n"
                )
            os.chmod(fake, os.stat(fake).st_mode | stat.S_IXUSR)
            # ORVLET_MFLUX_BIN_DIR names the folder that holds the mflux-generate-* commands (default: beside the interpreter)
            job = os.path.join(root, "job")
            os.makedirs(job)
            json.dump({"contract": "orvlet.media-tool/1", "prompt": prompt, "count": 1, "settings": {"size": "512x512", "steps": 2, "seed": 3, **(extra_settings or {})}}, open(os.path.join(job, "request.json"), "w"))
            model = os.path.join(root, "model")
            os.makedirs(model)
            run = subprocess.run([sys.executable, "-I", TOOL, "--family", "fibo2", "--model-dir", model, "--quantize", "8", job], capture_output=True, text=True, env={**os.environ, "ORVLET_MFLUX_BIN_DIR": bin_dir})
            report = json.load(open(os.path.join(job, "report.json")))
            args = open(os.path.join(root, "args.txt")).read() if os.path.exists(os.path.join(root, "args.txt")) else ""
            return run, report, args

    def test_json_caption_reaches_the_cli_and_is_recorded(self):
        run, report, args = self.run_tool(json.dumps(CAPTION))
        self.assertTrue(report["ok"], report)
        self.assertEqual(report["captionKeys"], ["objects", "short_description"])
        self.assertIn("--base-model fibo2", args)
        self.assertIn("--quantize 8", args)
        self.assertIn('"short_description"', args)

    def test_invalid_or_incomplete_caption_is_refused_before_any_run(self):
        run, report, args = self.run_tool("{not json")
        self.assertFalse(report["ok"])
        self.assertIn("not valid JSON", report["error"])
        self.assertEqual(args, "")
        run, report, args = self.run_tool(json.dumps({"objects": []}))
        self.assertFalse(report["ok"])
        self.assertIn("short_description", report["error"])

    def test_plain_text_prompt_is_passed_through(self):
        run, report, args = self.run_tool("A red kettle on a table.")
        self.assertTrue(report["ok"], report)
        self.assertNotIn("captionKeys", report)


if __name__ == "__main__":
    unittest.main()
