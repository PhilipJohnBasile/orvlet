# Slim macOS desktop packaging

The Apple Silicon desktop package ships the local workbench by default. Electron Builder owns the
installed resource layout and reads independent build-time switches.

- `ORVLET_BUNDLE_ENGINE_SDK=1` includes the external inference SDK in `orvlet-engine/sdk`. The
  Engine executable and the resource bundles it loads are part of the regular Engine staging.
  Swift release links dead-strip unused code. Staging strips non-global Mach-O symbols and
  preserves the SDK's exported C interface. `ORVLET_SKIP_INFERENCE_SDK=1` explicitly skips SDK
  staging, and `ORVLET_SKIP_INFERENCE_SDK=0` can stage a standalone SDK without bundling it.
- `ORVLET_BUNDLE_REMOTE_ASSETS=1` includes the prepared SSH/Docker release for this app version.
  Node.js is excluded from the installed release and uses the existing pinned download path.
  Use a remote-enabled build for SSH/Docker until the release manifest and other components have a
  delivery path. Fresh deployments require the assets, and the agent check can also require an
  upload on reconnect when the local manifest SHA is absent. Local startup adds no network requests.
- `ORVLET_BUNDLE_OPTIONAL_PACKS=1` includes the Office add-in, BLE buddy, iOS Simulator live
  viewer, media MCP server and game tools MCP server when their staging directories are available.
  Runtime callers use their existing missing-resource handling.

The remote release builder stages the server, a shared agent and its plugin seeds, and each
supported platform's required binaries. It keeps the verified attribution material at the release
root and excludes superseded per-platform agent layouts and unsupported macOS tools from the
desktop copy. When the desktop and remote agent bytes match, their installed paths share a copy.
Standalone component archives retain their applicable notices. Apple Silicon remote
deployments retain their pinned ripgrep build, and Linux remote deployments retain their search
tools. Desktop search ships the pinned ripgrep shell command and the first-party arm64
helper in separate signed tool directories as specified in `in-process-search.md`.

Main, Host, scheduler and their workers share a single Node ESM build. Entry files retain their
existing locations. Bundle-relative worker and helper paths still resolve to their entry
directories when a caller moves into a shared chunk. The successful build writes the Main, Host
and scheduler readiness markers. Preloads and the co-editing guest retain their own build formats.

After materializing the runtime dependency closure and pruning unused packages, the archive
staging pass removes TypeScript sources and declarations, source maps, test and documentation
assets, and package-specific browser assets unused by the desktop. Package manifests, copyright
and license notices, runtime JavaScript, native binaries and WASM remain available. Because
`managedLlmsterRuntime.ts` uses a direct loopback WebSocket/HTTP client instead of `@lmstudio/sdk`,
neither `@lmstudio/sdk` nor `zod-to-json-schema` (nor their nested `zod` v3 copies) are seeded into
`REQUIRED_ASAR_RUNTIME_MODULES`. When `resources/mac-kit/orvlet-mac-kit` is staged, Electron Builder
packages the consolidated `.macOS(.v15)` utility helper alongside existing fallback helpers. The
runtime dependency, native resource and archive checks still apply before distribution. Electron's
Chromium notices use a lossless gzip copy with SHA-256 provenance.

The size audit caps each macOS `.dmg` or `.zip` at 180 MiB by default, with an explicit
`--limit-mb` override. Compare exact file bytes from clean production Node builds and report any
installed-artifact reference sizes with their source. A build and archive check establishes
packaging evidence. Electron startup and real remote deployment require separate verification.
