#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Adapter for `orvlet model3d --runner` (specs/image-to-3d.md): maps the runner contract
#   trellis-runner.sh --image PNG --resolution N --seed N --out GLB
# onto trellis-cli from pixal3d.cpp (MIT, Metal build). Set ORVLET_TRELLIS_CLI and ORVLET_TRELLIS_MODELS (a folder of TRELLIS.2 GGUF files).
set -eu
image=""; res=1024; seed=0; out=""
while [ $# -gt 0 ]; do
  case "$1" in
    --image) image=$2; shift 2;; --resolution) res=$2; shift 2;; --seed) seed=$2; shift 2;; --out) out=$2; shift 2;;
    *) echo "unknown argument $1" >&2; exit 2;;
  esac
done
: "${ORVLET_TRELLIS_CLI:?set ORVLET_TRELLIS_CLI}" "${ORVLET_TRELLIS_MODELS:?set ORVLET_TRELLIS_MODELS}"
exec "$ORVLET_TRELLIS_CLI" --image "$image" --output "$out" --models "$ORVLET_TRELLIS_MODELS" --res "$res" --seed "$seed" --require-gpu
