#!/usr/bin/env bash

set -euo pipefail

APP_PATH="${1:-${ORVLET_MACOS_RELEASE_APP_PATH:-/Applications/Orvlet.app}}"
# Installation pack identity and background environment separation: ORVLET_PREVIEW_IDENTITY=1 The construction of the production back end is still Orvlet Preview.
# Only recognize "1", and CI workflow / release The door’s accuracy compares the same set of words (the other letters are all considered unopened).
is_preview_identity_requested() {
  [[ "${ORVLET_PREVIEW_IDENTITY:-}" = "1" ]]
}
APP_BUNDLE_NAME="$(basename "$APP_PATH")"
APP_DISPLAY_NAME="${APP_BUNDLE_NAME%.app}"
APP_EXECUTABLE_NAME="${ORVLET_APP_EXECUTABLE_NAME:-$APP_DISPLAY_NAME}"

if [ "${APP_PATH:-}" = "--help" ] || [ "${APP_PATH:-}" = "-h" ]; then
  cat <<'USAGE'
Usage:
  bash scripts/doctor-macos-release-app.sh /Applications/Orvlet.app
  ORVLET_MACOS_RELEASE_APP_PATH=/Applications/Orvlet.app pnpm run doctor:macos-release

Always validates the installed macOS release app with:
  an unpacked, executable node-pty helper on Apple Silicon
  codesign --verify --deep --strict <app>
  spctl -a -vv -t exec <app>
USAGE
  exit 0
fi

require_command() {
  local command_name="$1"
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "[macos-release-doctor] missing required command: $command_name" >&2
    exit 1
  fi
}

assert_bundle_dir() {
  local label="$1"
  local bundle_path="$2"
  if [ -z "$bundle_path" ]; then
    echo "[macos-release-doctor] ${label} missing: <no app path provided>" >&2
    exit 1
  fi
  if [ ! -d "$bundle_path" ]; then
    echo "[macos-release-doctor] ${label} missing: $bundle_path" >&2
    exit 1
  fi
}

assert_executable() {
  local label="$1"
  local executable_path="$2"
  if [ ! -x "$executable_path" ]; then
    echo "[macos-release-doctor] ${label} executable missing or not executable: $executable_path" >&2
    exit 1
  fi
}

assert_macho_executable() {
  local label="$1"
  local executable_path="$2"
  local magic
  magic="$(od -An -N4 -tx1 -v "$executable_path" | tr -d ' \n')"
  case "$magic" in
    feedface|feedfacf|cafebabe|cafebabf|cffaedfe|cefaedfe|bebafeca|bfbafeca) ;;
    *)
      echo "[macos-release-doctor] ${label} is not a Mach-O executable: $executable_path" >&2
      exit 1
      ;;
  esac
}

run_quiet_validation() {
  local label="$1"
  shift
  local output_file
  output_file="$(mktemp "${TMPDIR:-/tmp}/orvlet-macos-release-doctor.XXXXXX")"
  if "$@" >"$output_file" 2>&1; then
    rm -f "$output_file"
    return 0
  fi

  echo "[macos-release-doctor] ${label} failed" >&2
  cat "$output_file" >&2
  rm -f "$output_file"
  return 1
}

validate_release_bundle() {
  local label="$1"
  local bundle_path="$2"
  local require_notarization_staple="${3:-0}"

  echo "[macos-release-doctor] validating ${label}: $bundle_path"
  run_quiet_validation "${label} codesign verify" codesign --verify --deep --strict "$bundle_path"
  run_quiet_validation "${label} Gatekeeper exec assessment" spctl -a -vv -t exec "$bundle_path"
  if [ "$require_notarization_staple" = "1" ]; then
    # xcrun Only used macOS staple Acceptance and Goals bundle The existing and basic signature examination is passed after re-check,
    # Avoid the lack xcrun The errors are hidden bundle Missing or signing errors.
    require_command xcrun
    # Only checked spctl You may depend on the Internet to get tickets or cache, you still need to verify the target bundle The local staple.
    run_quiet_validation "${label} notarization staple" xcrun stapler validate "$bundle_path"
  fi
}

require_command codesign
require_command spctl

# The past release/notarization Success only shows DMG passed by gate, Not able to prove the owner after installation app
# can be Gatekeeper using exec Type of release. here first fail-closed check bundle The structure and master can be implemented
# Documents and Run again codesign/spctl, Avoid failure to install or failure to sign sign signature.
assert_bundle_dir "$APP_BUNDLE_NAME" "$APP_PATH"
assert_executable "$APP_BUNDLE_NAME" "$APP_PATH/Contents/MacOS/$APP_EXECUTABLE_NAME"
PTY_DIR="$APP_PATH/Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64"
if [ -f "$APP_PATH/Contents/Resources/app.asar" ]; then
  if [ ! -f "$PTY_DIR/pty.node" ] || [ -L "$PTY_DIR/pty.node" ] || [ -L "$PTY_DIR/spawn-helper" ]; then
    echo "[macos-release-doctor] missing or linked terminal prebuild" >&2
    exit 1
  fi
  assert_executable "node-pty spawn-helper" "$PTY_DIR/spawn-helper"
  assert_macho_executable "node-pty spawn-helper" "$PTY_DIR/spawn-helper"
fi
validate_release_bundle "$APP_BUNDLE_NAME" "$APP_PATH"


echo "[macos-release-doctor] done"
