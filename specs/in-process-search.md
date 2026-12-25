# In-process search (Grep and Glob)

## Behavior

- **Which search the model gets.** When Bash is available the agent offers Bash with `find` and
  `grep` shell functions (the embedded search branch) and does not offer Grep and Glob. When Bash is
  not available (disallowed for the run or by an agent profile), Grep and Glob are offered and run in
  the agent process through the file system adapter (`NodeFileSystemAdapter`).
- **Grep** runs search through the filesystem adapter. Keep the search root, ignore rules,
  context, file-type handling, result ordering, timeouts, cancellation and tool permissions.
  Neither a native helper nor an empty result can change tool admission.
- **Glob** walks the folder in the agent process and returns matches newest first.

## Desktop search resources

The Apple Silicon desktop uses the first-party search implementation from
`native-dependency-diet-and-license-reduction.md` and retains the pinned shell tool from
`macos-slim-packaging.md`. The desktop packager owns these resources.

- Build `orvlet-search` from the Objective-C++ source for arm64 into the target's
  `bundled-tools/orvlet-search` directory. Install the executable at
  `Contents/Resources/tools/orvlet-search/orvlet-search`. The staged JavaScript agent and its
  official plugins remain in `Contents/Resources/orvlet`. This signing exclusion must contain
  only ordinary directories and files. Reject links, nested Mach-O files, universal binaries,
  private `node_modules` directories and old search executables throughout the excluded tree.
  Rebuild missing or stale local helpers even when the shell search tools are cached.
  Check that the first-party executable links only to system libraries.
- Preserve `tools/ripgrep/rg` for shell and Host lookups together with its own
  `SOURCES.json` and `THIRD-PARTY-NOTICES.txt`. Use the repository archive, recorded binary
  hash and verified native-search inventory. Leave SSH, container and standalone tool plans
  unchanged. No network fetch, data migration or new user setting is needed.
- Before signing, reject missing, linked, non-executable, wrong-architecture or modified
  tools, missing or altered notices and mismatched provenance. Compare selected resources
  byte for byte with staging. After signing, verify both helpers as signed native executables
  with empty entitlements. Developer ID builds require the app's exact signing identity,
  hardened runtime and a secure timestamp on both tools. Local ad hoc builds require explicit
  ad hoc signatures. A linker signature alone never qualifies. Signing changes executable bytes.
- The Host keeps ownership of `ORVLET_RG_BINARY`. Grep prefers the configured executable.
  If none is available, the desktop agent finds its first-party helper relative to its own
  module. It never searches the launch directory, a workspace or a workspace's dependencies
  for that helper. A staged agent or a source or compiled adapter can use the checkout's
  matching `bundled-tools/darwin-arm64` helper. If the Host executable cannot start,
  try that first-party helper once. If neither starts, use the TypeScript implementation.
  `ORVLET_NATIVE_RIPGREP=off` disables both native candidates. Preserve abort and timeout
  results. Neither retries through the fallback.

## Verification

Check the actual resource filters, startup with a fresh staging directory, byte and notice
validation, rejected replacements, signing policy, a missing helper and the explicit opt-out.
In a temporary workspace with no installed dependencies, put a decoy at the former working
directory lookup path. Exercise the staged agent and the installed agent with Bash disabled.
Confirm that the real Grep call returns expected matches, skips an ignored file and never
executes the decoy. Verify each search path separately. A correct match alone cannot identify
which executable ran.

## Historical WebAssembly packages

The old worker used `ripgrep@0.3.1`. Its wrapper, embedded WASM, vendor notices, publisher
pins and specific unresolved Rust notice checks apply to those older artifacts. Keep their
receipts and qualifications intact. Reintroducing that package would require restoring the
complete worker and license checks. The native search archive has its own provenance.

## Filesystem module ownership

The filesystem adapter retains its options, conditional mutation operations and protected
conditional-remove commit seam. Adjacent read functions carry the same original stat, bounded
text/binary read, range and directory bodies. Existing adapter methods delegate once to them.

Search planning, output parsing, JavaScript matching, path predicates and error projection are
separate helpers with unchanged limits and result ordering. The existing ripgrep worker lifecycle,
module cache and test controls move together to one adjacent module; the original adapter path
re-exports those controls. Worker source bytes, cancellation, termination, timeout and fallback
semantics are unchanged. No filesystem guard, revision check, link defense or atomic write behavior
is removed, and no second mutable operation owner or search lifecycle is introduced.

## Native ripgrep (row 2834)

The native process uses the search root as its working directory and an empty environment.
It returns buffered output and the normal search exit codes. Earlier comparisons against the
WASM implementation are historical. Measure the current helper and fallback separately.
