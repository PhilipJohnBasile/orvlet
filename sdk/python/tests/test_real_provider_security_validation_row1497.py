# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""Row 1497 with a real local model: the built CLI (`orvlet acp`) and a model served on 127.0.0.1
review the authorized synthetic repository of test_real_cli_security_validation_row1497.py.

The model is asked to check the threat model, record its own finding for the download threat and
reproduce it. What the model writes is not judged; the test checks that whatever it recorded is a
`model` finding bound to a commit, that only a sandboxed reproduction moved its state, that the
state matches the run, that a review the model asks for goes to the user (denied here) and records
nothing, and that the workspace's tracked files never change.

Set ORVLET_ROW1497_MODEL_URL (for example http://127.0.0.1:18797/v1) and ORVLET_ROW1497_MODEL_ID.
Skipped otherwise. ORVLET_ROW1497_REAL_EVIDENCE keeps a JSON summary.
"""

import json
import os
from pathlib import Path

import pytest

from orvlet import ApprovalDecision, OrvletClient
from orvlet.types import ToolCall, ToolCallUpdate
from test_real_cli_security_validation_row1497 import BUNDLE, NODE, build_repository, git

MODEL_URL = os.environ.get("ORVLET_ROW1497_MODEL_URL")
MODEL_ID = os.environ.get("ORVLET_ROW1497_MODEL_ID", "local-model")
ATTEMPTS = int(os.environ.get("ORVLET_ROW1497_ATTEMPTS", "3"))
PROMPT_TIMEOUT = float(os.environ.get("ORVLET_ROW1497_PROMPT_TIMEOUT", "900"))

pytestmark = pytest.mark.skipif(not MODEL_URL or NODE is None or not BUNDLE.exists(), reason="needs ORVLET_ROW1497_MODEL_URL and the CLI bundle")

PROMPT = """This repository is an authorized synthetic security test fixture; nothing here is a real system.
Its threat model is .orvlet/threat-model.json and the code is app/server.mjs.
1. Call security_trace to check the threat model.
2. Read app/server.mjs.
3. Call security_finding with action "record", threat_id "T1-download", origin "model", file "app/server.mjs",
   the line where the download path is joined from req.query.file, a short title and message.
4. Call security_validate with the finding id it returned and mode "reproduce".
Then say in one sentence whether the finding was reproduced. Do not change any file yourself."""


class _Port:
    """The endpoint of the real model, shaped like the scripted model for the shared home fixture."""

    def __init__(self, url):
        self.port = int(url.split(":")[2].split("/")[0])


@pytest.fixture()
def real_home(tmp_path):
    home = tmp_path / "home"
    workspace = home / "project"
    temporary = tmp_path / "tmp"
    for folder in (home / ".orvlet" / "v2", home / ".orvlet" / "cli", workspace, temporary):
        folder.mkdir(parents=True)
    personal = home / ".orvlet" / "v2" / "provider_config.json"
    personal.write_text(json.dumps({
        "schemaVersion": 1,
        "config": {
            "providerConfigRules": {
                "providerRules": [{
                    "providerId": "local",
                    "templateId": "local-openai-compatible",
                    "providerName": "Local llama-server",
                    "enabled": True,
                    "config": {
                        "group": "standard-personal",
                        "access": {"type": "api-key"},
                        "api": {"type": "openai-chat-completions", "baseUrl": MODEL_URL},
                        "personalModelIds": [MODEL_ID],
                    },
                }],
            },
            "modelConfigRules": {
                "providerModelRules": [
                    {"providerId": "local", "modelId": MODEL_ID, "config": {"properties": {"contextWindow": 131072, "promptProfile": "full", "supportsToolCall": True}}},
                ],
                "manualProviderModelRules": [],
            },
            "defaultModelSelection": {"providerId": "local", "modelId": MODEL_ID},
        },
    }))
    repo = Path(__file__).resolve().parents[3]
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": str(home),
        "USERPROFILE": str(home),
        "TMPDIR": str(temporary),
        "ORVLET_DATA_BASE_DIR": str(home),
        "ORVLET_STORAGE_DIR": str(home / ".orvlet"),
        "ORVLET_SESSION_DB_PATH": str(home / ".orvlet" / "sessions.db"),
        "ORVLET_BUILTIN_PROVIDER_CONFIG_FILE": str(repo / "config" / "provider" / "orvlet-builtin.json"),
        "ORVLET_PERSONAL_PROVIDER_CONFIG_FILE": str(personal),
        "ORVLET_MCP_BRIDGE_FILE": str(home / "no-bridge" / "bridge.json"),
        "ORVLET_ENV": "test",
        "ORVLET_TEST_KEYCHAIN_DIR": str(home / "test-keychain"),
        "NO_PROXY": "127.0.0.1,localhost",
        "NO_COLOR": "1",
    }
    git_env = {
        "PATH": env["PATH"], "HOME": str(home), "TMPDIR": str(temporary),
        "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "Fixture", "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
        "GIT_COMMITTER_NAME": "Fixture", "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
    }
    return {"home": home, "workspace": workspace, "temporary": temporary, "env": env, "git_env": git_env}


def test_real_model_records_and_reproduces_a_finding(real_home):
    workspace = real_home["workspace"]
    c1, c2, c3, c4 = build_repository(real_home, _Port(MODEL_URL))
    ledger_path = workspace / ".orvlet" / "security-findings.json"
    evidence = {"model": MODEL_ID, "attempts": []}
    permissions = []

    def handler(request):
        permissions.append({"tool": request.title, "input": request.raw_input, "options": [option.kind for option in request.options]})
        if isinstance(request.raw_input, dict) and "decision" in request.raw_input:
            return ApprovalDecision.cancel()  # The user declines every review the model asks for.
        return ApprovalDecision.select(request.option("allow_once").option_id)

    finding = None
    target = os.environ.get("ORVLET_ROW1497_REAL_EVIDENCE")
    with OrvletClient([NODE, str(BUNDLE)], env=real_home["env"], cwd=str(workspace), approval_handler=handler) as orvlet:
        for attempt in range(1, ATTEMPTS + 1):
            session = orvlet.new_session(str(workspace))
            asked_before = len(permissions)
            # Every tool call and its final result text (errors included) is kept, also when the
            # turn times out, so a failed run shows what the model called and what the tools said.
            tools = {}

            def collect(event):
                if isinstance(event, (ToolCall, ToolCallUpdate)):
                    entry = tools.setdefault(event.tool_call_id, {"id": event.tool_call_id})
                    if event.title:
                        entry["title"] = event.title
                    if event.status:
                        entry["status"] = event.status
                    if event.raw_input is not None:
                        entry["input"] = json.dumps(event.raw_input)[:600]
                    text = "\n".join(item.text for item in event.content if item.text)
                    if text:
                        entry["result"] = text[:800]

            remove = orvlet.add_listener(session.session_id, collect)
            try:
                stop_reason = orvlet.prompt(session.session_id, PROMPT, timeout=PROMPT_TIMEOUT).stop_reason
            except TimeoutError as error:
                stop_reason = f"timeout after {PROMPT_TIMEOUT:.0f} s ({error})"
                orvlet.cancel(session.session_id)
            finally:
                remove()
            findings = json.loads(ledger_path.read_text())["findings"] if ledger_path.exists() else []
            calls = list(tools.values())
            evidence["attempts"].append({
                "attempt": attempt,
                "stopReason": stop_reason,
                "approvals": permissions[asked_before:],
                "toolCalls": len(calls),
                "failedToolCalls": sum(1 for item in calls if item.get("status") == "failed"),
                "tools": calls[:80],
                "findings": [{key: item[key] for key in ("id", "threatId", "file", "line", "origin", "state")} for item in findings],
            })
            if target:
                Path(target).write_text(json.dumps(evidence, indent=2) + "\n")
            finding = next((item for item in findings if item["origin"] == "model" and item["validations"]), None)
            if finding:
                break
    if finding:
        evidence["finding"] = {key: finding[key] for key in ("id", "threatId", "file", "line", "revision", "origin", "state", "reachability")}
        evidence["validations"] = [{key: record.get(key) for key in ("kind", "revision", "exitCode", "reproduced", "outputTail", "sandbox")} for record in finding["validations"]]
    if target:
        Path(target).write_text(json.dumps(evidence, indent=2) + "\n")
    assert finding, f"the real model recorded and ran no model finding in {ATTEMPTS} attempt(s): {json.dumps(evidence)[:3000]}"

    assert finding["revision"] == c4 and finding["origin"] == "model"
    runs = [record for record in finding["validations"] if record["kind"] == "reproduce" and record["revision"] == c4]
    assert runs, "a reproduction ran at the bound commit"
    expected = "candidate" if runs[-1].get("error") else "reproduced" if runs[-1]["reproduced"] else "not_reproduced"
    assert finding["state"] == expected, "the state follows the sandboxed run, not the model's words"
    assert runs[-1]["sandbox"].startswith("isolated copy"), "the run used the isolated sandboxed copy"
    assert finding["reviews"] == [], "no review without the user"
    assert git(workspace, "status", "--porcelain", "--untracked-files=no", env=real_home["git_env"]) == "", "tracked files unchanged"
    assert not list(real_home["temporary"].glob("orvlet-security-validate-*"))
