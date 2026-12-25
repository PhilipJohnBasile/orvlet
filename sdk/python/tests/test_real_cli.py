# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""OrvletClient against the real CLI bundle (`orvlet acp`) and a scripted local model.

Everything runs in an isolated home: the user's ~/.orvlet and model servers are never touched and
nothing contacts the network. Skipped when Node or the bundle is missing.
"""

import json
import os
import shutil
from pathlib import Path

import pytest

from fake_model import FakeModel
from orvlet import AgentMessageChunk, OrvletClient, ToolCall, ToolCallUpdate, allow_once_if

REPO_ROOT = Path(__file__).resolve().parents[3]
BUNDLE = Path(os.environ.get("ORVLET_CLI") or REPO_ROOT / "apps" / "orvlet-cli" / "packages" / "cli" / "dist" / "orvlet.cjs")
NODE = shutil.which("node")

pytestmark = pytest.mark.skipif(
    NODE is None or not BUNDLE.exists(),
    reason="needs Node 26.12.0 or later and the CLI bundle (node scripts/build-desktop-agent-cli.mjs)",
)


@pytest.fixture()
def fake_model():
    model = FakeModel()
    yield model
    model.close()


@pytest.fixture()
def home(tmp_path, fake_model):
    home = tmp_path / "home"
    workspace = home / "project"
    (home / ".orvlet" / "v2").mkdir(parents=True)
    (home / ".orvlet" / "cli").mkdir(parents=True)
    workspace.mkdir(parents=True)
    personal = home / ".orvlet" / "v2" / "provider_config.json"
    personal.write_text(json.dumps({
        "schemaVersion": 1,
        "config": {
            "providerConfigRules": {
                "providerRules": [{
                    "providerId": "fixture",
                    "templateId": "local-openai-compatible",
                    "providerName": "Fixture",
                    "enabled": True,
                    "config": {
                        "group": "standard-personal",
                        "access": {"type": "api-key"},
                        "api": {"type": "openai-chat-completions", "baseUrl": f"http://127.0.0.1:{fake_model.port}/v1"},
                        "personalModelIds": ["fixture-model"],
                    },
                }],
            },
            "modelConfigRules": {"providerModelRules": [], "manualProviderModelRules": []},
            "defaultModelSelection": {"providerId": "fixture", "modelId": "fixture-model"},
        },
    }))
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": str(home),
        "TMPDIR": os.environ.get("TMPDIR", "/tmp"),
        "ORVLET_DATA_BASE_DIR": str(home),
        "ORVLET_STORAGE_DIR": str(home / ".orvlet"),
        "ORVLET_SESSION_DB_PATH": str(home / ".orvlet" / "sessions.db"),
        "ORVLET_BUILTIN_PROVIDER_CONFIG_FILE": str(REPO_ROOT / "config" / "provider" / "orvlet-builtin.json"),
        "ORVLET_PERSONAL_PROVIDER_CONFIG_FILE": str(personal),
        "NO_PROXY": "127.0.0.1,localhost",
    }
    return {"home": home, "workspace": workspace, "env": env}


def client(home, **kwargs):
    return OrvletClient([NODE, str(BUNDLE)], env=home["env"], cwd=str(home["workspace"]), **kwargs)


def test_real_cli_streams_an_answer_and_lists_the_session(home, fake_model):
    fake_model.script.append({"text": ["Hello ", "from ", "Orvlet"]})
    with client(home) as orvlet:
        assert orvlet.initialize_result.agent_info.name == "orvlet"
        session = orvlet.new_session(str(home["workspace"]))
        assert session.current_mode_id == "build", "new sessions start in Ask before changes"
        result = orvlet.prompt(session.session_id, "Say hello", timeout=120)
        assert result.stop_reason == "end_turn"
        assert result.text == "Hello from Orvlet"
        assert all(event.session_id == session.session_id for event in result.events)
        sessions = orvlet.list_sessions(str(home["workspace"]))
        assert session.session_id in [item.session_id for item in sessions]


def test_real_cli_denies_by_default_and_runs_after_allow_once(home, fake_model):
    target = home["workspace"] / "approved.txt"
    denied_target = home["workspace"] / "denied.txt"
    fake_model.script.extend([
        {"tool_call": {"id": "call_denied", "name": "Write", "arguments": {"file_path": str(denied_target), "content": "no\n"}}},
        {"text": ["The write was denied."]},
    ])
    with client(home) as orvlet:
        session = orvlet.new_session(str(home["workspace"]))
        result = orvlet.prompt(session.session_id, "Write a file", timeout=120)
        assert result.stop_reason == "end_turn"
        updates = [event for event in result.events if isinstance(event, ToolCallUpdate) and event.tool_call_id == "call_denied"]
        assert updates and updates[-1].status == "failed"
        assert not denied_target.exists(), "nothing ran without an approval"

    requests = []

    def approve_this_file(request):
        requests.append(request)
        return (request.raw_input or {}).get("file_path") == str(target)

    fake_model.script.extend([
        {"tool_call": {"id": "call_ok", "name": "Write", "arguments": {"file_path": str(target), "content": "approved\n"}}},
        {"text": ["Wrote it."]},
    ])
    with client(home, approval_handler=allow_once_if(approve_this_file)) as orvlet:
        session = orvlet.new_session(str(home["workspace"]))
        result = orvlet.prompt(session.session_id, "Write a file", timeout=120)
        assert result.stop_reason == "end_turn"
        assert target.read_text() == "approved\n"
        assert any(isinstance(event, ToolCall) and event.tool_call_id == "call_ok" for event in result.events)
        assert "Wrote it." in "".join(event.text for event in result.events if isinstance(event, AgentMessageChunk))
    kinds = [option.kind for option in requests[0].options]
    assert "allow_once" in kinds and "reject_once" in kinds


def write_local_marketplace(root: Path) -> None:
    (root / ".claude-plugin").mkdir(parents=True)
    (root / ".claude-plugin" / "marketplace.json").write_text(json.dumps({
        "name": "local-market",
        "owner": {"name": "Test"},
        "plugins": [{"name": "demo", "source": "./plugins/demo", "description": "Demo tools", "version": "1.0.0"}],
    }))
    plugin = root / "plugins" / "demo"
    (plugin / ".claude-plugin").mkdir(parents=True)
    (plugin / ".claude-plugin" / "plugin.json").write_text(json.dumps({"name": "demo", "version": "1.0.0"}))
    (plugin / "hooks").mkdir()
    (plugin / "hooks" / "hooks.json").write_text(json.dumps({
        "hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "sh check.sh"}]}]},
    }))


def test_real_cli_plugin_install_asks_allow_once_or_deny_and_is_denied_by_default(home, fake_model):
    import subprocess

    # PluginManager is offered in the Full tool set; a local provider is Compact unless set to Full.
    personal_path = Path(home["env"]["ORVLET_PERSONAL_PROVIDER_CONFIG_FILE"])
    personal = json.loads(personal_path.read_text())
    personal["config"]["modelConfigRules"]["providerModelRules"] = [
        {"providerId": "fixture", "modelId": "fixture-model", "config": {"properties": {"contextWindow": 131072, "promptProfile": "full"}}},
    ]
    personal_path.write_text(json.dumps(personal))
    market = home["home"] / "market"
    write_local_marketplace(market)
    added = subprocess.run(
        [NODE, str(BUNDLE), "plugins", "marketplace", "add", str(market)],
        env=home["env"],
        cwd=str(home["workspace"]),
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert added.returncode == 0, added.stderr
    fake_model.script.extend([
        {"tool_call": {"id": "call_list", "name": "PluginManager", "arguments": {"action": "search", "query": "demo"}}},
        {"tool_call": {"id": "call_install", "name": "PluginManager", "arguments": {"action": "install", "plugin": "demo@local-market"}}},
        {"text": ["The user declined."]},
    ])
    requests = []

    def record(request):
        requests.append(request)
        from orvlet import ApprovalDecision

        return ApprovalDecision.cancel()

    with client(home, approval_handler=record) as orvlet:
        session = orvlet.new_session(str(home["workspace"]))
        result = orvlet.prompt(session.session_id, "Install the demo plugin", timeout=120)
        assert result.stop_reason == "end_turn"
    tool_updates = [
        (event.tool_call_id, event.status, [content.text for content in event.content])
        for event in result.events
        if isinstance(event, ToolCallUpdate)
    ]
    assert len(requests) == 1, f"search does not ask; install asks once: {tool_updates}"
    request = requests[0]
    assert [option.kind for option in request.options] == ["allow_once", "reject_once"]
    plan = request.raw_input["plan"]
    assert plan["plugin"] == "demo@local-market"
    assert plan["plugins"][0]["hooks"] == [{"event": "PreToolUse", "matcher": "Bash", "command": "sh check.sh"}]
    install_updates = [event for event in result.events if isinstance(event, ToolCallUpdate) and event.tool_call_id == "call_install"]
    assert install_updates and install_updates[-1].status == "failed"
    listed = subprocess.run(
        [NODE, str(BUNDLE), "plugins", "list"], env=home["env"], cwd=str(home["workspace"]), capture_output=True, text=True, timeout=120
    )
    assert "demo@local-market" not in listed.stdout, "nothing was installed without an approval"
