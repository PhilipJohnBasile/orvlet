#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
#
# One day of the open coding model watch (ledger row 2302):
#   scripts/model-watch-daily.sh [YYYY-MM-DD]
# Fetches the day's new open coding models and runtime releases, then builds the digest in
# docs/model-coverage/watch-<day>/. A day with no new entry writes nothing. The launchd template in
# scripts/launchd/ calls this once a day; it is not installed by the repository.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
DAY=${1:-$(date +%Y-%m-%d)}
DIR="$ROOT/docs/model-coverage/watch-$DAY"
if [ -f "$DIR/digest.md" ]; then
  echo "watch $DAY: already recorded at $DIR"
  exit 0
fi
mkdir -p "$DIR"
cd "$ROOT"

pnpm exec tsx scripts/model-watch-fetch.mts \
  --out "$DIR/intake.json" \
  --state "$ROOT/docs/model-coverage/watch-state.json" \
  --date "$DAY"

if [ ! -f "$DIR/intake.json" ]; then
  rmdir "$DIR" 2>/dev/null || true
  echo "watch $DAY: no new entries"
  exit 0
fi

pnpm exec tsx scripts/model-watch-digest.mts --intake "$DIR/intake.json" --out "$DIR"
echo "watch $DAY: $DIR/digest.md"
