# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""The SDK's dataclasses and requests checked against the schema generated from the agent's code."""

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from mini_jsonschema import errors, unknown_keywords
from orvlet import types
from orvlet.types import ApprovalDecision, EmbeddedTextResource, ImageBlock, ResourceLinkBlock, TextBlock, prompt_blocks

SDK_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = SDK_ROOT.parent.parent
SCHEMA = json.loads((SDK_ROOT / "orvlet" / "_schema" / "acp_v1.json").read_text())


def test_the_schema_uses_only_keywords_the_validator_knows():
    for name, schema in {**SCHEMA["requests"], "permissionResponse": SCHEMA["permissionResponse"]}.items():
        assert unknown_keywords(schema) == [], name


def test_every_update_kind_and_literal_set_matches_the_agent():
    literals = SCHEMA["literals"]
    assert sorted(types.UPDATE_TYPES) == sorted(literals["sessionUpdateKinds"])
    assert list(types.STOP_REASONS) == literals["stopReasons"]
    assert list(types.TOOL_KINDS) == literals["toolKinds"]
    assert list(types.TOOL_STATUSES) == literals["toolStatuses"]
    assert list(types.PERMISSION_OPTION_KINDS) == literals["permissionOptionKinds"]
    assert SCHEMA["protocolVersion"] == 1


def test_the_requests_the_sdk_builds_validate_against_the_agent_schemas():
    cwd = "/Users/someone/project"
    requests = {
        "initialize": {
            "protocolVersion": 1,
            "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False},
            "clientInfo": {"name": "orvlet-python", "version": "0.1.0"},
        },
        "session/new": {"cwd": cwd, "mcpServers": []},
        "session/load": {"sessionId": "s1", "cwd": cwd, "mcpServers": []},
        "session/resume": {"sessionId": "s1", "cwd": cwd, "mcpServers": []},
        "session/list": {"cwd": cwd},
        "session/set_mode": {"sessionId": "s1", "modeId": "plan"},
        "session/cancel": {"sessionId": "s1"},
        "session/close": {"sessionId": "s1"},
        "session/prompt": {
            "sessionId": "s1",
            "prompt": prompt_blocks(
                [
                    TextBlock("Fix the bug"),
                    ImageBlock("aGVsbG8=", "image/png"),
                    ResourceLinkBlock("file:///a.txt", "a.txt"),
                    EmbeddedTextResource("file:///b.txt", "unsaved text", "text/plain"),
                ]
            ),
        },
    }
    for method, params in requests.items():
        assert errors(params, SCHEMA["requests"][method]) == [], method
    assert errors({"sessionId": "s1", "prompt": []}, SCHEMA["requests"]["session/prompt"]), "an empty prompt is refused"
    for decision in (ApprovalDecision.select("allow_once"), ApprovalDecision.cancel()):
        assert errors(decision.to_wire(), SCHEMA["permissionResponse"]) == []


@pytest.mark.skipif(shutil.which("node") is None, reason="needs Node")
def test_the_committed_schema_is_up_to_date():
    tsx = REPO_ROOT / "node_modules" / ".bin" / "tsx"
    if not tsx.exists():
        pytest.skip("needs the repository's node_modules (pnpm install)")
    result = subprocess.run(
        [str(tsx), str(SDK_ROOT / "scripts" / "export-protocol-schema.ts"), "--check"],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        timeout=300,
    )
    assert result.returncode == 0, result.stderr or result.stdout


def test_the_sdk_imports_only_the_standard_library():
    names = set()
    for path in (SDK_ROOT / "orvlet").glob("*.py"):
        for line in path.read_text().splitlines():
            stripped = line.strip()
            if stripped.startswith("import "):
                names.add(stripped.split()[1].split(".")[0])
            elif stripped.startswith("from ") and not stripped.startswith("from ."):
                names.add(stripped.split()[1].split(".")[0])
    third_party = {name for name in names if name not in sys.stdlib_module_names and name != "__future__"}
    assert third_party == set()
