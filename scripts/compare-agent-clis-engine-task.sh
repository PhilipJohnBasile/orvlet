#!/bin/bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
#
# The shared-local-model stage of the row-1727 agent-CLI comparison
# (specs/agent-cli-comparison-row-1727.md): it starts the Orvlet Engine through Main's own
# supervision protocol (scripts/flint-engine-serve.mts), loads ONE local model, points every CLI in
# the roster at that one endpoint with the same prompt, writes the comparison JSON and stops the
# engine. Run it on the gpu lane — it loads a model, one at a time:
#
#   lane.sh gpu k5c -- bash scripts/compare-agent-clis-engine-task.sh <output-directory>
#
# The engine's port, token and log stay in a private temporary directory; only the comparison JSON
# and a summary land in <output-directory>.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:?usage: compare-agent-clis-engine-task.sh <output-directory>}"
STATE="$(mktemp -d /tmp/orvlet-cli-compare.XXXXXX)"
chmod 700 "$STATE"
INFO="$STATE/engine-info.json"
TOKEN_FILE="$STATE/engine-token"
SERVE_LOG="$STATE/engine-serve.log"
mkdir -p "$OUT"

cleanup() { [ -n "${SERVE:-}" ] && kill "$SERVE" 2>/dev/null || true; }
trap cleanup EXIT INT TERM

cd "$ROOT"
pnpm exec tsx scripts/flint-engine-serve.mts \
  --engine "$ROOT/packages/desktop/native/orvlet-engine/.build/debug/orvlet-engine" \
  --models "$HOME/.orvlet/models" --match "Qwen3-0.6B-4bit" \
  --info "$INFO" --token-file "$TOKEN_FILE" > "$SERVE_LOG" 2>&1 &
SERVE=$!

for _ in $(seq 1 150); do
  [ -f "$INFO" ] && break
  sleep 2
done
if [ ! -f "$INFO" ]; then
  echo "the engine did not report a port:" >&2
  tail -30 "$SERVE_LOG" >&2
  exit 1
fi
PORT="$(node -p "require('$INFO').port")"
MODEL="$(node -p "require('$INFO').model")"
TOKEN="$(cat "$TOKEN_FILE")"
echo "engine serving $MODEL on 127.0.0.1:$PORT (state in $STATE)"

node scripts/compare-agent-clis.mjs --runs 3 \
  --model-task "http://127.0.0.1:$PORT/v1" --api-key "$TOKEN" --model "$MODEL" \
  --json "$OUT/comparison-model-task.json"
