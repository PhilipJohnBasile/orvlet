# Orvlet Engine user directories

Status: implemented (2026-10-11, branch `work/engine-cache-isolation`).

## Problem

Foundation's `NSHomeDirectory()`, `FileManager.homeDirectoryForCurrentUser` and
`FileManager.urls(for: .cachesDirectory | .applicationSupportDirectory, in: .userDomainMask)` read
the account's home from the user database and ignore `HOME` (measured on macOS 27: with
`HOME=<scratch>` all four still returned `/Users/<account>`). An engine started with an isolated
`HOME`, as every Electron and engine acceptance run is, therefore wrote the account's real
`~/Library/Caches/orvlet-engine/model-identities-v1.json`.

## Rule

Every engine path derived from the user's home resolves through `EngineUserDirectories`
(`Sources/OrvletEngine/EngineUserDirectories.swift`):

1. the engine option `home` when it is an absolute path,
2. else an absolute `HOME` from the process environment,
3. else the account's home (`NSHomeDirectory()`).

Caches are `<home>/Library/Caches`. Main builds the engine options with Node's `homedir()`, which is
`HOME`, so in normal use both sources agree and the resolved folder is the same one Foundation would
return. The default location for normal app use does not change.

`ORVLET_HOME` is not consulted: in this repository it names Orvlet's data root (fixtures set it to
`<home>/.orvlet`), not a user home, and mapping it to `Library/Caches` would put caches inside the
data root. Isolated runs set `HOME`.

## Paths covered

| Path | Owner | Resolution |
| --- | --- | --- |
| `<home>/Library/Caches/orvlet-engine/model-identities-v1.json` | `LocalMLXIdentityCache` | `HOME` at process start; moved to the configured `home` when `EngineModelHost` is created or configured. A move starts from the new folder's own file; nothing is copied between homes. |
| Ollama / LM Studio / Hugging Face store scan, download blob reuse | `EngineModelHost.discoverCatalog`, `EngineHub` | configured `home`, else `HOME` (previously `NSHomeDirectory()`) |
| `<home>/Library/Caches/com.orvlet.engine/mlx-swift-0.32.4/metal-binary-archives` | patched MLX C++ (row 1208) | already `getenv("HOME")`; the directory was renamed from `mlx-swift-0.32.3` with the 2026-10-29 MLX v0.32.4 pin bump so stale serialized pipelines are never reused; unchanged |

Temporary files keep using `FileManager.temporaryDirectory` (`TMPDIR`), which already honours the
environment.

## Not covered

Apple frameworks may create their own per-process caches (for example
`~/Library/Caches/orvlet-engine/com.apple.e5rt.e5bundlecache` from Core ML's E5 runtime). Their
location is chosen by the framework, not by engine code, and is out of this rule's reach.

## Tests

`Tests/OrvletEngineTests/EngineUserDirectoriesTests.swift`: resolution order, default equal to
Foundation's folder when `HOME` is the account home, and an isolated-home identity cache that
writes only under the isolated home and never puts its key into the account's real file.
