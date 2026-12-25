#!/usr/bin/env bash
set -u
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=3072}"
cd -P "$(dirname "${BASH_SOURCE[0]}")/.."
# package.json requires Node 26.12.0 or later. Older test runners cancel tests that await unref'd timers
# ("Promise resolution is still pending"), so an older node first on PATH gives false failures.
if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 26 || (major === 26 && minor >= 12) ? 0 : 1)' 2>/dev/null; then
 echo "validate-integration: Node $(node -v 2>/dev/null || echo missing) at $(command -v node) is too old; put Node 26.12.0 or later first on PATH." >&2
 exit 2
fi
out="${ORVLET_VALIDATION_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/orvlet-validation.XXXXXX")}"
mkdir -p "$out"
failed=0
check() {
 local name=$1; shift
 printf '%q ' "$@" > "$out/$name.command"; printf '\n' >> "$out/$name.command"
 echo "START $name $(date -u +%FT%TZ)"
 "$@" >"$out/$name.log" 2>&1; code=$?
 echo "$code" > "$out/$name.exit"
 echo "END $name exit=$code $(date -u +%FT%TZ)"
 if [[ "$code" != 0 ]]; then failed=1; fi
}
# Tests that launch the CLI or evaluate bundled preloads must use this checkout.
check cli-build node scripts/build-desktop-agent-cli.mjs
# Root tests run the CLI TUI (terminal handoff), which imports @orvlet/tui's dist; build it before them.
check tui-build pnpm --dir apps/orvlet-cli --filter @orvlet/tui build
check desktop-build env NODE_OPTIONS=--max-old-space-size=1536 pnpm --filter @orvlet/desktop build:no-runtime-assets
check english node scripts/check-english-source.mjs
check source-guard node --test tests/english-source-guard.test.mjs
# The knowledge tests run the built PDF/OCR helper; build it from this checkout's sources first so a
# stale binary without newer options (such as --image) is never what they exercise.
if [[ "$(uname -s)" == "Darwin" ]]; then
  check pdf-text-build node packages/desktop/scripts/build-pdf-text-helper.mjs
  # The Apple connector tests list the built Apple data helper's tools; build it from these sources
  # too (compiling only; it asks for no permission until a tool runs).
  check apple-data-build node packages/desktop/scripts/build-apple-data-helper.mjs
fi
check regression pnpm exec tsx --tsconfig "$PWD/packages/ui/tsconfig.json" --experimental-test-module-mocks --test-timeout=300000 --test --test-concurrency=6 tests/english-language.test.ts tests/standalone*.test.ts tests/vendor-removal.test.ts tests/foundation-models.test.ts tests/foundation-models-scenarios.test.ts packages/services/test/*.test.ts
# The asset stub loader lets component trees that import image assets load under node's test runner
# (the loader only stubs image file extensions; see packages/ui/test/assetStubLoader.mjs).
check ui-tests pnpm exec tsx --tsconfig "$PWD/packages/ui/tsconfig.json" --import ./packages/ui/test/assetStubLoader.mjs --experimental-test-module-mocks --test-timeout=300000 --test --test-concurrency=6 packages/ui/test/*.test.ts packages/ui/test/*.test.tsx
# The root voice tests run the built voice helper; build it from this checkout's sources first so a
# stale binary from an older helper protocol is never what they exercise (specs/voice-input.md).
if [[ "$(uname -s)" == "Darwin" ]]; then
  check voice-helper-build node packages/desktop/scripts/build-voice-helper.mjs
fi
# Every other root test (tests/*.test.ts and tests/*.test.mjs) not already run by regression, identity,
# source-guard or compiled-cli. The .mjs tests import TypeScript sources, so they also run under tsx;
# browser-guest-color-scheme needs module mocks. A per-test timeout turns a hung test into a failure.
check root-tests bash -c 'files=(); for f in tests/*.test.ts tests/*.test.mjs; do [[ -e "$f" ]] || continue; case "$f" in tests/standalone*|tests/english-language.test.ts|tests/vendor-removal.test.ts|tests/foundation-models.test.ts|tests/foundation-models-scenarios.test.ts|tests/orvlet-identity.test.mjs|tests/english-source-guard.test.mjs|tests/vendor-removal-cli.test.mjs) ;; *) files+=("$f");; esac; done; exec pnpm exec tsx --tsconfig "$PWD/packages/ui/tsconfig.json" --experimental-test-module-mocks --test-timeout=300000 --test-concurrency=6 --test "${files[@]}"'
# Every CLI package's own tests (apps/orvlet-cli/packages/*/test, nested folders included); they import the
# package dist built by cli-build and tui-build above (specs/code-quality-gates.md, "Integration gate").
check cli-tests bash -c 'files=(); while IFS= read -r f; do files+=("$f"); done < <(find apps/orvlet-cli/packages/*/test -type f \( -name "*.test.ts" -o -name "*.test.tsx" -o -name "*.test.mjs" \) -not -path "*/node_modules/*" | sort); exec pnpm exec tsx --tsconfig "$PWD/packages/ui/tsconfig.json" --experimental-test-module-mocks --test-timeout=300000 --test-concurrency=6 --test "${files[@]}"'
check identity node --test tests/orvlet-identity.test.mjs
check identity-types pnpm exec tsc --noEmit --strict --module nodenext --moduleResolution nodenext --target es2022 --skipLibCheck tests/orvlet-identity-types.mts
check typecheck pnpm typecheck
check lint pnpm lint
check architecture pnpm architecture:check
# Offline non-GPU proof-integrity mutant battery (#3362): rejects 12/12 mutants including #3285 GGUF-for-MLX substitutions.
check proof-integrity node scripts/check-proof-integrity-ci.mjs --mutants-only --json
if [[ "$(uname -s)" == "Darwin" ]]; then
  # The repetition guard is unit tested directly: no prompt reproduces a model loop on demand.
  check guard-tests bash -c 'cd packages/desktop/native/foundation-models && /usr/bin/swiftc -O -parse-as-library -target arm64-apple-macos27.0 RepetitionGuard.swift guard-tests.swift -o "${TMPDIR:-/tmp}/orvlet-guard-tests" && "${TMPDIR:-/tmp}/orvlet-guard-tests"'
  # Snapshot-to-delta streaming contract of the Foundation Models bridge (specs/apple-foundation-models-streaming.md).
  check fm-stream-tests bash -c 'cd packages/desktop/native/foundation-models && /usr/bin/swiftc -O -parse-as-library -target arm64-apple-macos27.0 SnapshotTextDelta.swift RepetitionGuard.swift stream-tests.swift -o "${TMPDIR:-/tmp}/orvlet-fm-stream-tests" && "${TMPDIR:-/tmp}/orvlet-fm-stream-tests"'
  # Computer Use helper protocol (specs/computer-use.md); the native AX/capture/input paths need a real session.
  check computer-use-protocol bash -c 'cd packages/desktop/native/computer-use && /usr/bin/swiftc -O -parse-as-library -target arm64-apple-macos14.0 Protocol.swift protocol-tests.swift -o "${TMPDIR:-/tmp}/orvlet-computer-use-tests" && "${TMPDIR:-/tmp}/orvlet-computer-use-tests"'
  # Voice helper protocol (specs/voice-input.md); capture and recognition need a person and a microphone.
  check voice-protocol bash -c 'cd packages/desktop/native/voice && /usr/bin/swiftc -O -parse-as-library -target arm64-apple-macos14.0 Protocol.swift protocol-tests.swift -o "${TMPDIR:-/tmp}/orvlet-voice-protocol-tests" && "${TMPDIR:-/tmp}/orvlet-voice-protocol-tests"'
  # Apple data connectors MCP server protocol (specs/apple-connectors.md); EventKit/Contacts need real permissions.
  check apple-data-protocol bash -c 'cd packages/desktop/native/apple-data && /usr/bin/swiftc -O -parse-as-library -target arm64-apple-macos14.0 Protocol.swift AppleApps.swift MessagesStore.swift MessagesAttributedBodyDecoder.swift app-connector-tests.swift protocol-tests.swift -o "${TMPDIR:-/tmp}/orvlet-apple-data-tests" && "${TMPDIR:-/tmp}/orvlet-apple-data-tests"'
fi
check cli-typecheck pnpm exec tsc -p apps/orvlet-cli/packages/cli/tsconfig.json --noEmit
check compiled-cli pnpm test:vendor-removal:cli
check native-typecheck pnpm exec tsc -p packages/desktop/tsconfig.main.json --noEmit
printf "Validation evidence: %s\n" "$out"
exit "$failed"
