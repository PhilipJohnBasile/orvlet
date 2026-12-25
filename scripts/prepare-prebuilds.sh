#!/bin/bash
set -euo pipefail

# shell The Edition prepare-prebuilds Many times with mjs to make a shift,
# It is easy to repair remote The resource boundaries, on the other hand, continued to keep the old directory and old notes in the warehouse.
# Here, the portfolio is unified into a single implementation, avoiding the subsequent double-track issue: "The script can run, but directory responsibilities are inconsistent".
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
exec node "$ROOT_DIR/scripts/prepare-prebuilds.mjs" "$@"
