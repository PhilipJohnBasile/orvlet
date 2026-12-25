# macOS Hardened Runtime and Per-Helper TCC Entitlements

## Scope

This specification defines the macOS code-signing entitlement split applied to packaged `Orvlet.app` and `Orvlet Preview.app` bundles under macOS Hardened Runtime (`--options runtime`). It governs every entitlement plist under `packages/desktop/build/entitlements*.plist` and the per-binary entitlement mapping applied during `electron-builder` packaging.

App Intents (`Contents/Extensions/OrvletAppIntents.appex`, `specs/shortcuts-app-intents-extension.md`) and WidgetKit (`Contents/PlugIns/OrvletWidgets.appex`, `specs/macos-widgets.md`) extensions remain separately sandboxed and signed in `afterSign`. Local ad-hoc signing modes remain governed by `specs/local-macos-preview.md`.

## Single owner

- `packages/desktop/scripts/mac-entitlements-policy.mjs` is the single owner of per-file macOS entitlement selection (`resolveMacFileEntitlements`, `createMacOptionsForFile`, and the `electron-builder` `mac.sign` hook `signMacAppWithScopedEntitlements`).
- `packages/desktop/electron-builder.config.js` binds `mac.entitlements`, `mac.entitlementsInherit`, and `mac.sign` to that policy.
- `packages/desktop/scripts/mac-signing-policy.mjs` remains the single owner of signing identity, `hardenedRuntime`, `forceCodeSigning`, and `signIgnore`.

## Removal of `allow-dyld-environment-variables`

`com.apple.security.cs.allow-dyld-environment-variables` MUST NOT appear in any entitlement plist shipped by Orvlet.

- `packages/desktop` has zero runtime `DYLD_*` environment variable usage (and shared env policies explicitly reject `DYLD_*`).
- Removing this entitlement prevents unprivileged local processes from injecting `DYLD_INSERT_LIBRARIES` into a signed, TCC-entitled Orvlet executable to hijack microphone, Apple Events, Calendar/Reminders, Contacts, or Keychain access.

## Removal of `disable-library-validation`

`com.apple.security.cs.disable-library-validation` MUST NOT appear in any entitlement plist shipped by Orvlet, leaving macOS Hardened Runtime Library Validation (`CS_REQUIRE_LV`) enabled across the main app, all Electron helpers, and all bundled native helpers.

Rationale and verified evidence from packaged `dist/mac-arm64/Orvlet.app`:

1. **Same-Team-ID signing for all bundled native code:** Every bundled `.node` addon (`Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64/pty.node`, `Contents/Resources/app.asar.unpacked/node_modules/@ast-grep/napi-darwin-arm64/ast-grep-napi.darwin-arm64.node`, `Contents/Resources/orvlet-engine/sdk/typescript/orvlet_inference_napi.node`, `Contents/Resources/mac-desktop-integration/orvlet-mac-notifications.node`), every bundled `.dylib` (`Contents/Resources/orvlet-engine/sdk/lib/libOrvletInferenceFFI.dylib`, `Electron Framework.framework/Versions/A/Libraries/libEGL.dylib`, `libGLESv2.dylib`, `libvk_swiftshader.dylib`, `libffmpeg.dylib`), every bundled framework (`Electron Framework`, `Mantle`, `ReactiveObjC`, `Squirrel`), and every bundled Swift/C helper binary is signed by `@electron/osx-sign` with the exact same Developer ID Team ID as `Orvlet.app`.
2. **Apple-only dynamic dependencies:** `otool -L` confirms that all bundled `.node` addons, `libOrvletInferenceFFI.dylib`, and all bundled native executables link only Apple system frameworks/libraries (`/System/Library/*`, `/usr/lib/*`) or same-Team-ID `@rpath` libraries. `better-sqlite3` is not used (Orvlet uses Node's built-in `node:sqlite`).
3. **Search resources and helper signing.** The signing exclusion for `Contents/Resources/orvlet/` covers the JavaScript agent and plugins only. Place `orvlet-search/orvlet-search` and `ripgrep/rg` under `Contents/Resources/tools/`. Both require the app's Developer ID team, hardened runtime, a secure timestamp and `build/entitlements.native-helper.plist`. The external SDK library `libOrvletInferenceFFI.dylib` retains the same Team ID.
4. **Local ad-hoc signing unaffected:** Explicit ad-hoc modes (`ORVLET_MAC_ADHOC_PREVIEW=1`, `ORVLET_MAC_ADHOC_INSTALL=1`) set `hardenedRuntime: false`, so Library Validation is not active on ad-hoc builds.
5. **Third-party `.mcpb` bundles boundary:** Pure-JavaScript MCP Bundles continue running under built-in `ELECTRON_RUN_AS_NODE=1`. A third-party MCP Bundle containing an unsigned or foreign-Team-ID native `.node` addon must run under a user-installed `node` on `PATH` rather than disabling Library Validation on Orvlet's signed Electron binary.

## Per-binary least-privilege entitlement split

Every signed binary inside `<ProductName>.app` resolves to one of six explicit plists under `packages/desktop/build/`:

| Bundle / binary path pattern | Plist file | Code-signing entitlements | TCC entitlements |
| --- | --- | --- | --- |
| `<App>.app` and `Contents/MacOS/<Executable>` (Main app) | `build/entitlements.mac.plist` | `allow-jit`, `allow-unsigned-executable-memory` | `device.audio-input`, `automation.apple-events`, `personal-information.calendars`, `personal-information.addressbook` |
| `Contents/Frameworks/* Helper (Renderer).app` (+ inner `Contents/MacOS/*`) | `build/entitlements.helper.plist` | `allow-jit`, `allow-unsigned-executable-memory` | None |
| `Contents/Frameworks/* Helper (GPU).app` (+ inner `Contents/MacOS/*`) | `build/entitlements.helper.plist` | `allow-jit`, `allow-unsigned-executable-memory` | None |
| `Contents/Frameworks/* Helper (Plugin).app` (+ inner `Contents/MacOS/*`) | `build/entitlements.helper.plist` | `allow-jit`, `allow-unsigned-executable-memory` | None |
| `Contents/Frameworks/* Helper.app` (+ inner `Contents/MacOS/*`, UtilityProcess / Local Host / Scheduler) and `mac.entitlementsInherit` fallback | `build/entitlements.mac.inherit.plist` | `allow-jit`, `allow-unsigned-executable-memory` | None |
| `Contents/Resources/voice/orvlet-voice` | `build/entitlements.voice.plist` | None | `device.audio-input` |
| `Contents/Resources/apple-data/orvlet-apple-data` | `build/entitlements.apple-data.plist` | None | `automation.apple-events`, `personal-information.calendars`, `personal-information.addressbook` |
| All other bundled native helpers (`orvlet-engine`, `orvlet-foundation-models`, `orvlet-computer-use`, `orvlet-ble-buddy`, `orvlet-ios-simulator-viewer`, `orvlet-pdf-text`, `orvlet-image`, `orvlet-cosine-topk`, `orvlet-spotlight`, `orvlet-device-owner-auth`, `orvlet-browser-passwords`, `orvlet-model-vault`, `orvlet-audit-signing`, `orvlet-ssh-secure-enclave`, `orvlet-app-lock`, `spawn-helper`, `chrome_crashpad_handler`), bundled search tools (`Contents/Resources/tools/{bfs/bfs,ripgrep/rg,ugrep/ugrep}`), frameworks, `.dylib`s, `.node` addons, and any unlisted nested path | `build/entitlements.native-helper.plist` | None (`<dict/>`) | None |

### Why Main keeps the four used TCC entitlements

- macOS TCC attributes privacy grants and usage descriptions (`Info.plist`) to the responsible `.app` bundle (`Orvlet.app`), and Main directly runs `/usr/bin/osascript` for the wake scheduler and Finder workflow in addition to spawning `orvlet-voice` and `orvlet-apple-data`.
- Renderer, GPU, Plugin, and UtilityProcess Electron helpers never receive any TCC entitlement. The renderer security policy (`packages/desktop/src/main/desktopRendererSecurityPolicy.ts`) denies microphone capture in the renderer; dictation and meeting capture run in `orvlet-voice`, and Apple data connectors run in `orvlet-apple-data`.
- Pure Swift/C helpers that do not call microphone, Automation, EventKit, or Contacts APIs receive an empty entitlement dictionary (`build/entitlements.native-helper.plist`) with no JIT, no unsigned executable memory, and no TCC access.
- Unused resource entitlements (`com.apple.security.device.camera`, `com.apple.security.personal-information.location`, `com.apple.security.personal-information.photos-library`) MUST NOT appear in any plist.

## Invariants and failure semantics

1. **No fallback to `@electron/osx-sign` defaults:** `createMacOptionsForFile` MUST return an existing, explicit plist path for every file (never `undefined`). If `entitlements` were `undefined`, `@electron/osx-sign` would silently fall back to its built-in `default.darwin.plist`, which grants `camera`, `location`, `bluetooth`, `usb`, and `print`.
2. **Fail closed on missing plist or missing signing identity:** `signMacAppWithScopedEntitlements` verifies that every configured plist file exists before signing and refuses to proceed when `opts.identity` is missing (preserving `forceCodeSigning` for production macOS builds instead of silently dropping signing).
3. **Preserve base `electron-builder` signing flags:** The wrapped `optionsForFile` preserves `hardenedRuntime`, `timestamp`, `requirements`, and `additionalArguments` from `electron-builder`'s base options while replacing only `entitlements`.
4. **Transient signing retries:** `signMacAppWithScopedEntitlements` retries `@electron/osx-sign`'s `signAsync` up to 3 attempts (matching `app-builder-lib`'s default signing retry policy for timestamp-service interruptions).
5. **Post-sign extension sealing:** `afterSign` (`embedAndSignShortcutsExtension` and `embedWidgetExtensionAfterSign`) runs after `mac.sign` completes. `embedAndSignShortcutsExtension` signs `Contents/Extensions/OrvletAppIntents.appex` with App Sandbox only and re-seals only the top-level app bundle while preserving its entitlements. `embedWidgetExtensionAfterSign` (enabled on production `Orvlet.app` via `widgetAppGroup: "LK32373PQQ.dev.orvlet.widgets"`, and skipped on `Orvlet Preview.app` unless `ORVLET_WIDGET_APP_GROUP` is explicitly set) signs `Contents/PlugIns/OrvletWidgets.appex` with App Sandbox + the team-prefixed app group (`LK32373PQQ.dev.orvlet.widgets`), preserves every existing entitlement from `build/entitlements.mac.plist` while merging only `com.apple.security.application-groups` onto the top-level app bundle (without re-introducing `allow-dyld-environment-variables` or `disable-library-validation` or altering any Electron/native helper entitlements), and re-seals only the top-level app bundle. Because the app group is team-ID-prefixed (`LK32373PQQ.*`), macOS AMFI and `containermanagerd` approve both the non-sandboxed Developer ID host app and the sandboxed WidgetKit extension without a provisioning profile.

## Verification

- Static XML validation: `plutil -lint packages/desktop/build/entitlements*.plist`.
- Policy and mapping unit tests: `tests/macos-entitlements-policy.test.ts`, `tests/macos-resource-entitlements.test.ts`, and `tests/local-macos-preview.test.mjs`.
- Real packaged Developer ID signing, `codesign -d --entitlements - --xml` inspection on each helper, notarization, and live Electron/native-addon launch remain separate packaging and runtime acceptance gates.
