# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""CPU-only tests for multi-image records and the four reward kinds of row 1635 GRPO."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import orvlet_vlm_grpo as vlm_grpo  # noqa: E402
import orvlet_vlm_rewards as rewards  # noqa: E402
from test_vlm_grpo_row1635 import hp, make_model  # noqa: E402
from vlm_grpo_fixture_row1635 import build_mixed_fixture  # noqa: E402


def rewrite(path, change):
    rows = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    change(rows)
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))


class MixedAdmissionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.data = build_mixed_fixture(self.root / "data", train_per_kind=2, eval_per_kind=1)
        self.model = make_model(self.root / "m")

    def tearDown(self):
        self.temporary.cleanup()

    def job(self, **extra):
        job = {"modelPath": str(self.model), "datasetDirectory": str(self.data), "adapterDirectory": str(self.root / "a"),
               "hyperparameters": hp(), "rewardScript": "reward.py"}
        job.update(extra)
        return job

    def test_admits_multi_image_records_and_every_reward_kind(self):
        result = vlm_grpo.admit(self.job())
        self.assertTrue(result["admitted"], result["rejections"])
        self.assertEqual(result["dataset"]["rewardKinds"], {"exact": 3, "json": 3, "regex": 3, "script": 3})
        self.assertEqual(result["dataset"]["imagesPerRecord"], {"1": 6, "2": 6})
        self.assertEqual(result["dataset"]["rewardScriptSha256"], rewards.script_sha256(self.data / "reward.py"))

    def test_script_records_need_a_reward_script(self):
        job = self.job()
        del job["rewardScript"]
        result = vlm_grpo.admit(job)
        self.assertFalse(result["admitted"])
        self.assertTrue(any("script reward needs a reward script" in r["message"] for r in result["rejections"]))

    def test_reward_script_must_be_a_plain_file_in_the_folder(self):
        for name in ("../reward.py", "sub/reward.py", ".hidden.py", "reward.sh", "missing.py"):
            result = vlm_grpo.admit(self.job(rewardScript=name))
            self.assertFalse(result["admitted"], name)
        (self.data / "link.py").symlink_to(self.data / "reward.py")
        self.assertFalse(vlm_grpo.admit(self.job(rewardScript="link.py"))["admitted"])

    def test_the_script_digest_is_part_of_the_dataset_digest(self):
        before = vlm_grpo.admit(self.job())["dataset"]["sha256"]
        (self.data / "reward.py").write_text((self.data / "reward.py").read_text() + "\n# changed\n")
        self.assertNotEqual(before, vlm_grpo.admit(self.job())["dataset"]["sha256"])

    def test_refuses_bad_image_lists_and_rewards(self):
        cases = [
            lambda rows: rows[0].update(images=[]),
            lambda rows: rows[0].update(images=["images/x.png"] * 5),
            lambda rows: rows[0].update(image=rows[0].get("image", "images/x.png"), images=["images/x.png"]),
            lambda rows: rows[0].update(images=["../outside.png"]),
            lambda rows: rows[0].update(reward={"type": "model"}),
            lambda rows: rows[0].update(reward={"type": "regex", "pattern": "("}),
            lambda rows: rows[0].update(reward={"type": "regex", "pattern": "zzz"}),
            lambda rows: rows[0].update(reward={"type": "json"}, answer="not json"),
            lambda rows: rows[0].update(reward={"type": "json", "fields": ["missing"]}, answer='{"count": 2}'),
            lambda rows: rows[0].update(reward={"type": "exact", "pattern": "x"}),
        ]
        original = (self.data / "train.jsonl").read_text()
        for index, change in enumerate(cases):
            (self.data / "train.jsonl").write_text(original)
            rewrite(self.data / "train.jsonl", change)
            self.assertFalse(vlm_grpo.admit(self.job())["admitted"], index)


class RewardScorerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)

    def tearDown(self):
        self.temporary.cleanup()

    def test_exact_regex_and_json(self):
        scorer = rewards.RewardScorer(self.root)
        self.assertEqual(scorer.score({"answer": "Three", "reward": {"type": "exact"}}, " three "), 1.0)
        regex = {"answer": "4", "reward": {"type": "regex", "pattern": r"4\.?"}}
        self.assertEqual(scorer.score(regex, "4."), 1.0)
        self.assertEqual(scorer.score(regex, "44"), 0.0)
        self.assertEqual(scorer.score({"answer": "yes", "reward": {"type": "regex", "pattern": "yes", "ignoreCase": True}}, "YES"), 1.0)
        fields = {"answer": '{"count": 3, "note": "x"}', "reward": {"type": "json", "fields": ["count"]}}
        self.assertEqual(scorer.score(fields, '{"count": 3}'), 1.0)
        self.assertEqual(scorer.score(fields, '{"count": "3"}'), 0.0)
        self.assertEqual(scorer.score(fields, "count: 3"), 0.0)
        whole = {"answer": "[1, 2]", "reward": {"type": "json"}}
        self.assertEqual(scorer.score(whole, " [1,2] "), 1.0)
        self.assertEqual(scorer.score(whole, "[2, 1]"), 0.0)

    def write(self, body):
        (self.root / "reward.py").write_text(body)
        return rewards.RewardScorer(self.root, "reward.py")

    def test_script_reward_partial_credit(self):
        from vlm_grpo_fixture_row1635 import REWARD_SCRIPT

        scorer = self.write(REWARD_SCRIPT)
        item = {"id": "a", "prompt": "q", "answer": "4", "reward": {"type": "script"}}
        try:
            self.assertEqual(scorer.score(item, "4"), 1.0)
            self.assertEqual(scorer.score(item, "6"), 0.5)
            self.assertEqual(scorer.score(item, "none"), 0.0)
            self.assertEqual(scorer.calls, 3)
        finally:
            scorer.close()

    def test_script_failures_never_guess(self):
        item = {"id": "a", "prompt": "q", "answer": "4", "reward": {"type": "script"}}
        bodies = {
            "out of range": "import sys,json\nfor l in sys.stdin:\n    print(json.dumps({'reward': 2}), flush=True)\n",
            "malformed": "import sys\nfor l in sys.stdin:\n    print('nope', flush=True)\n",
            "exits": "import sys\nsys.exit(0)\n",
        }
        for label, body in bodies.items():
            scorer = self.write(body)
            try:
                with self.assertRaises(rewards.RewardError, msg=label):
                    scorer.score(item, "4")
            finally:
                scorer.close()

    def test_script_timeout(self):
        rewards_timeout = rewards.SCRIPT_TIMEOUT_SECONDS
        rewards.SCRIPT_TIMEOUT_SECONDS = 0.5
        scorer = self.write("import sys,time\nfor l in sys.stdin:\n    time.sleep(5)\n")
        try:
            with self.assertRaises(rewards.RewardError):
                scorer.score({"id": "a", "prompt": "q", "answer": "4", "reward": {"type": "script"}}, "4")
        finally:
            rewards.SCRIPT_TIMEOUT_SECONDS = rewards_timeout
            scorer.close()

    def test_script_has_no_network_when_sandboxed(self):
        body = ("import json,socket,sys\nfor l in sys.stdin:\n    try:\n        socket.create_connection(('127.0.0.1', 9), timeout=1)\n"
                "        ok = 1.0\n    except PermissionError:\n        ok = 0.0\n    except OSError as e:\n        ok = 0.0 if e.errno == 1 else 1.0\n"
                "    print(json.dumps({'reward': ok}), flush=True)\n")
        scorer = self.write(body)
        try:
            value = scorer.score({"id": "a", "prompt": "q", "answer": "4", "reward": {"type": "script"}}, "4")
            if scorer.sandboxed:
                self.assertEqual(value, 0.0, "network connect must be denied inside the sandbox")
        finally:
            scorer.close()


if __name__ == "__main__":
    unittest.main()
