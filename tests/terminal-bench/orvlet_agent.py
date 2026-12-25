# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Harbor agent adapter for Orvlet (row 1987, specs/terminal-bench-local-harness-row1987.md).

Runs the pinned Orvlet CLI bundle against a Terminal-Bench 2.1 task container with ONE keyless local
OpenAI-compatible endpoint (the local engine or llama.cpp server on the host, reached through the
colima gateway). Nothing is uploaded; no provider credential is used, so the macOS credential store
that a Linux container lacks is never needed (keyless local servers send no credential header).

    harbor run --registry-path <clone>/registry.json -d terminal-bench-2.1@2.1.0 \\
        --agent-import-path orvlet_agent:OrvletAgent --model local/<model-id> \\
        --ae ORVLET_TB_ENDPOINT=http://192.168.5.2:<port>/v1 --ae ORVLET_TB_CLI_BUNDLE=<orvlet.cjs>

The task image must be able to run Node 22+; `install` adds it from the distribution when missing.
Recorded per trial by Harbor (result.json): trials, pass rate, tokens, cost. `version()` returns the
pinned bundle's version string, which the comparison script copies into every result.
"""
from __future__ import annotations

import json
import os
import shlex
from pathlib import Path

from harbor.agents.installed.base import BaseInstalledAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

_BUNDLE_IN_CONTAINER = "/opt/orvlet/orvlet.cjs"


class OrvletAgent(BaseInstalledAgent):
    """Orvlet CLI (`orvlet exec`) as a Harbor installed agent."""

    @staticmethod
    def name() -> str:
        return "orvlet"

    def _bundle(self) -> Path:
        path = os.environ.get("ORVLET_TB_CLI_BUNDLE")
        if not path or not Path(path).is_file():
            raise ValueError("Set ORVLET_TB_CLI_BUNDLE to the pinned orvlet.cjs bundle")
        return Path(path)

    def get_version_command(self) -> str | None:
        return f"node {_BUNDLE_IN_CONTAINER} --version"

    def parse_version(self, stdout: str) -> str:
        return stdout.strip().splitlines()[-1].replace("orvlet", "").strip() if stdout.strip() else "unknown"

    async def install(self, environment: BaseEnvironment) -> None:
        # Harbor's dependency allow-list is narrower than what task images ship (e.g. it rejects
        # ca-certificates/xz-utils), so install through the image's own package manager, best effort.
        await environment.exec(
            command=(
                "set -eu; export DEBIAN_FRONTEND=noninteractive; "
                "if command -v apt-get >/dev/null 2>&1; then apt-get update -qq >/dev/null 2>&1 || true; "
                "apt-get install -y -qq --no-install-recommends curl ca-certificates xz-utils >/dev/null 2>&1 || true; "
                "elif command -v apk >/dev/null 2>&1; then apk add --no-cache curl ca-certificates xz >/dev/null 2>&1 || true; "
                "elif command -v dnf >/dev/null 2>&1; then dnf install -y -q curl ca-certificates xz >/dev/null 2>&1 || true; "
                "elif command -v yum >/dev/null 2>&1; then yum install -y -q curl ca-certificates xz >/dev/null 2>&1 || true; fi"
            ),
            user="root",
        )
        await self.exec_as_agent(
            environment,
            command=(
                # The CLI bundle uses node:sqlite (built-in, unflagged since Node 22.13), so probe for the
                # feature itself; images with older or apt Node 18 get the pinned tarball.
                "set -eu; if ! command -v node >/dev/null 2>&1 || ! node -e 'require(\"node:sqlite\")' >/dev/null 2>&1; then "
                "arch=$(uname -m); case $arch in aarch64|arm64) a=arm64;; *) a=x64;; esac; "
                "curl -fsSL https://nodejs.org/dist/v22.23.5/node-v22.23.5-linux-$a.tar.xz | tar -xJ -C /usr/local --strip-components=1; fi; "
                "node --version; node -e 'require(\"node:sqlite\")'"
            ),
        )
        await environment.exec(command="mkdir -p /opt/orvlet/provider", user="root")
        await environment.upload_file(source_path=self._bundle(), target_path=_BUNDLE_IN_CONTAINER)
        # The CLI resolves its built-in provider config relative to the entrypoint
        # (<dir>/provider/orvlet-builtin.json); ship the copy pinned with this bundle build.
        builtin = self._bundle().resolve()
        for _up in range(4):
            builtin = builtin.parent
            candidate = builtin / "config" / "provider" / "orvlet-builtin.json"
            if candidate.is_file():
                await environment.upload_file(source_path=candidate, target_path="/opt/orvlet/provider/orvlet-builtin.json")
                break

    def populate_context_post_run(self, context: AgentContext) -> None:
        log = Path(self.logs_dir) / "orvlet.jsonl"
        if not log.is_file():
            return
        tokens_in = tokens_out = 0
        for line in log.read_text(errors="ignore").splitlines():
            try:
                event = json.loads(line)
            except ValueError:
                continue
            usage = event.get("usage") or {}
            tokens_in += int(usage.get("inputTokens") or usage.get("input_tokens") or 0)
            tokens_out += int(usage.get("outputTokens") or usage.get("output_tokens") or 0)
        context.n_input_tokens = tokens_in
        context.n_output_tokens = tokens_out

    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        endpoint = os.environ.get("ORVLET_TB_ENDPOINT")
        if not endpoint:
            raise ValueError("Set ORVLET_TB_ENDPOINT to the keyless OpenAI-compatible /v1 URL reachable from the container")
        model = (self.model_name or "").split("/", 1)[-1]
        if not model:
            raise ValueError("Pass --model local/<model-id>")
        provider = {
            "schemaVersion": 1,
            "config": {
                "providerConfigRules": {"providerRules": [{
                    "providerId": "tb-local", "templateId": "local-openai-compatible", "providerName": "Local", "enabled": True,
                    "config": {"group": "standard-personal", "access": {"type": "api-key"},
                               "api": {"type": "openai-chat-completions", "baseUrl": endpoint}, "personalModelIds": [model]},
                }]},
                "modelConfigRules": {"providerModelRules": [], "manualProviderModelRules": []},
                "defaultModelSelection": {"providerId": "tb-local", "modelId": model},
            },
        }
        await environment.exec(command="mkdir -p /root/.orvlet/v2 /logs/agent", user="root")
        local = Path(self.logs_dir) / "provider_config.json"
        local.write_text(json.dumps(provider))
        await environment.upload_file(source_path=local, target_path="/root/.orvlet/v2/provider_config.json")
        env = {
            "ORVLET_STORAGE_DIR": "/root/.orvlet",
            "ORVLET_PERSONAL_PROVIDER_CONFIG_FILE": "/root/.orvlet/v2/provider_config.json",
            "ORVLET_LOCAL_RUNTIME_DETECTION": "off",
        }
        # Task containers are throwaway sandboxes, so the sweep defaults to Full access; the CLI's
        # build mode denies every approval and cannot complete tool-driven tasks (verified 2026-11-12).
        # ORVLET_TB_EXEC_MODE selects the permission mode (yolo|build|edit|plan) for harness comparisons.
        mode = os.environ.get("ORVLET_TB_EXEC_MODE") or "yolo"
        await self.exec_as_agent(
            environment,
            command=(
                f"cd \"$PWD\" && node {_BUNDLE_IN_CONTAINER} exec --mode {shlex.quote(mode)} --json "
                f"{shlex.quote(instruction)} 2>&1 | tee /logs/agent/orvlet.jsonl"
            ),
            env=env,
        )
