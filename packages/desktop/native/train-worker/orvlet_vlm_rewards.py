# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Verifiable rewards for vision-language GRPO (specs/train-vlm-grpo-row-1635.md, "Records with
several images and reward kinds"): exact answer, regular expression, JSON check and a user reward
script spoken to over JSON lines. Pure Python; the script runs in its own process.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import selectors
import subprocess
import sys
import time
from pathlib import Path

import orvlet_grpo as grpo

REWARD_KINDS = ("exact", "regex", "json", "script")
MAX_PATTERN = 512
MAX_FIELDS = 16
SCRIPT_TIMEOUT_SECONDS = 10.0
SANDBOX_EXEC = "/usr/bin/sandbox-exec"
# Everything the add-on Python normally needs, except any network access.
SANDBOX_PROFILE = "(version 1)(allow default)(deny network*)"


class RewardError(RuntimeError):
    """A reward could not be computed; the job fails instead of guessing."""


def reward_spec(record):
    value = record.get("reward")
    return {"type": "exact"} if value is None else value


def check_reward(record, has_script):
    """None when the record's reward is valid, else a human-readable problem."""
    spec = reward_spec(record)
    if not isinstance(spec, dict) or spec.get("type") not in REWARD_KINDS:
        return "reward.type must be one of %s." % ", ".join(REWARD_KINDS)
    kind = spec["type"]
    allowed = {"exact": {"type"}, "regex": {"type", "pattern", "ignoreCase"}, "json": {"type", "fields"}, "script": {"type"}}[kind]
    if set(spec) - allowed:
        return "reward has unknown fields for %s: %s." % (kind, ", ".join(sorted(set(spec) - allowed)))
    answer = record.get("answer")
    if kind == "exact":
        return None
    if kind == "regex":
        pattern = spec.get("pattern")
        if not isinstance(pattern, str) or not 1 <= len(pattern) <= MAX_PATTERN:
            return "reward.pattern must be a 1-%d character regular expression." % MAX_PATTERN
        if "ignoreCase" in spec and not isinstance(spec["ignoreCase"], bool):
            return "reward.ignoreCase must be true or false."
        try:
            compiled = re.compile(pattern, re.IGNORECASE if spec.get("ignoreCase") else 0)
        except re.error as error:
            return "reward.pattern does not compile: %s." % str(error)[:120]
        if compiled.fullmatch(answer.strip()) is None:
            return "reward.pattern does not match the record's own answer."
        return None
    if kind == "json":
        try:
            expected = json.loads(answer)
        except ValueError:
            return "a json reward needs an answer that is JSON text."
        fields = spec.get("fields")
        if fields is not None:
            if not isinstance(fields, list) or not 1 <= len(fields) <= MAX_FIELDS or not all(isinstance(f, str) and f for f in fields):
                return "reward.fields must list 1-%d key names." % MAX_FIELDS
            if not isinstance(expected, dict) or any(f not in expected for f in fields):
                return "the answer must be a JSON object holding every key in reward.fields."
        return None
    if not has_script:
        return "a script reward needs a reward script chosen for the job."
    return None


def check_script_path(dataset_directory, name):
    """The resolved script path, or raise ValueError: a .py file directly inside the dataset folder."""
    if not isinstance(name, str) or not name or "/" in name or "\\" in name or name.startswith(".") or not name.endswith(".py"):
        raise ValueError("rewardScript must be the name of a .py file directly inside the dataset folder.")
    root = Path(dataset_directory).resolve()
    path = Path(dataset_directory) / name
    if path.is_symlink() or not path.is_file() or path.resolve().parent != root:
        raise ValueError("rewardScript %r is not a regular file in the dataset folder." % name[:64])
    return path


def script_sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _json_equal(a, b):
    return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


class RewardScorer:
    """Scores one sampled response for one record; owns the user reward script process."""

    def __init__(self, dataset_directory, reward_script=None, python=None):
        self.dataset_directory = str(dataset_directory)
        self.script = check_script_path(dataset_directory, reward_script) if reward_script else None
        self.python = python or sys.executable
        self.process = None
        self.calls = 0

    def _start(self):
        argv = [self.python, "-I", "-E", "-s", "-B", str(self.script)]
        if os.path.exists(SANDBOX_EXEC):
            argv = [SANDBOX_EXEC, "-p", SANDBOX_PROFILE] + argv
        self.sandboxed = argv[0] == SANDBOX_EXEC
        self.process = subprocess.Popen(argv, cwd=self.dataset_directory, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL, text=True, bufsize=1, start_new_session=True)

    def _script_reward(self, item, response):
        if self.script is None:
            raise RewardError("A record asks for a script reward but the job has no reward script.")
        if self.process is None:
            self._start()
        if self.process.poll() is not None:
            raise RewardError("The reward script exited (status %s)." % self.process.returncode)
        line = json.dumps({"id": item["id"], "prompt": item["prompt"], "expected": item["answer"], "response": response})
        try:
            self.process.stdin.write(line + "\n")
            self.process.stdin.flush()
        except (BrokenPipeError, OSError):
            raise RewardError("The reward script stopped reading its input.")
        selector = selectors.DefaultSelector()
        selector.register(self.process.stdout, selectors.EVENT_READ)
        deadline = time.monotonic() + SCRIPT_TIMEOUT_SECONDS
        ready = selector.select(timeout=max(0.0, deadline - time.monotonic()))
        selector.close()
        if not ready:
            raise RewardError("The reward script did not answer within %d s." % SCRIPT_TIMEOUT_SECONDS)
        reply = self.process.stdout.readline()
        if not reply:
            raise RewardError("The reward script closed its output.")
        try:
            value = json.loads(reply)["reward"]
        except (ValueError, KeyError, TypeError):
            raise RewardError("The reward script must answer each line with {\"reward\": <number in [0,1]>}.")
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 <= value <= 1:
            raise RewardError("The reward script returned %r; rewards must be finite numbers in [0, 1]." % (value,))
        self.calls += 1
        return float(value)

    def score(self, item, response):
        spec = item.get("reward") or {"type": "exact"}
        kind = spec["type"]
        if kind == "exact":
            return grpo.exact_match_reward(item["answer"], response)
        if kind == "regex":
            flags = re.IGNORECASE if spec.get("ignoreCase") else 0
            return 1.0 if re.fullmatch(spec["pattern"], response.strip(), flags) else 0.0
        if kind == "json":
            try:
                actual = json.loads(response.strip())
            except ValueError:
                return 0.0
            expected = json.loads(item["answer"])
            fields = spec.get("fields")
            if fields:
                return 1.0 if isinstance(actual, dict) and all(f in actual and _json_equal(actual[f], expected[f]) for f in fields) else 0.0
            return 1.0 if _json_equal(actual, expected) else 0.0
        return self._script_reward(item, response)

    def close(self):
        process, self.process = self.process, None
        if process is None:
            return
        try:
            process.stdin.close()
            process.wait(timeout=2)
        except Exception:
            process.kill()
            process.wait()
        process.stdout.close()
