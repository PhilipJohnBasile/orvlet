# Local macOS preview signing

Local packaged previews use an explicit ad-hoc signing mode. `ORVLET_MAC_ADHOC_PREVIEW=1` is accepted only on macOS, for a macOS target with the existing Preview product identity. Combine it with `ORVLET_PREVIEW_IDENTITY=1`; the application remains named **Orvlet Preview** with bundle ID `dev.orvlet.app.preview`. The build fails if release signing is also requested with `ORVLET_ENABLE_MAC_SIGN=1`.

For a one-time local replacement only, `ORVLET_MAC_ADHOC_INSTALL=1` may select ad-hoc signing for the production product identity on macOS. It requires a macOS host and target, `ORVLET_ENV=production`, and the normal production identity (`ORVLET_PREVIEW_IDENTITY` unset or `0`). It cannot be combined with `ORVLET_ENABLE_MAC_SIGN=1` or the Preview ad-hoc flag. The resulting app is named **Orvlet** with bundle ID `dev.orvlet.app`, but it has no Developer ID identity, hardened runtime, notarization, or distribution trust. Replacing an existing certificate-signed install this way changes its designated code requirement and may require macOS privacy permissions to be granted again. Use this only when the user explicitly chooses a local ad-hoc replacement; do not use it for release artifacts or describe it as Developer ID signed.

The packaging configuration is the single owner of this signing choice. Explicit local modes select Electron Builder's `mac.identity: "-"`, retain the existing entitlements, and sign nested application resources instead of assuming the release pipeline already signed them. Electron Builder performs its normal deep, strict signature verification. Local mode does not enable hardened runtime or notarization and does not select a certificate from the user's keychain.

With the local flag absent or `0`, Preview certificate signing still requires
`ORVLET_ENABLE_MAC_SIGN=1` and the configured Developer ID identity. Production
macOS builds on macOS default to certificate signing and hardened runtime. An
explicit `APPLE_SIGNING_IDENTITY` or `CSC_NAME` selects the certificate; otherwise
Electron Builder discovers an available Developer ID identity. Production sets
`forceCodeSigning` so missing certificates fail rather than producing a silently
unsigned or ad-hoc replacement. `ORVLET_ENABLE_MAC_SIGN=0` remains an explicit
unsigned build option for artifact tests, with no permission-persistence or
distribution claim. Invalid signing-flag values fail early. The external release
notarization pipeline is unchanged.

macOS privacy grants match the application's designated code requirement.
Ad-hoc build hashes change across rebuilds, so an enabled System Settings entry
may refer to an earlier build and fail for the running app. Applications installs
must retain `dev.orvlet.app`, the same Developer ID identity and its compatible
designated requirement across updates. Nested native helpers are certificate
signed through the existing packaging path. Never weaken the requirement to an
identifier-only match, fabricate a granted state or reset the user's TCC store.
The one-time transition from an old ad-hoc app to certificate signing still needs
the user's macOS grant for the new identity.

## Resource entitlements

Certificate-signed builds use the hardened runtime, which denies protected resources unless the
signature carries the matching entitlement; macOS then refuses access without showing the privacy
prompt. Entitlements are strictly least-privilege and scoped per binary by
`packages/desktop/scripts/mac-entitlements-policy.mjs` (see
`specs/macos-hardened-runtime-entitlements.md` for the full matrix and hardened-runtime rationale):

- `build/entitlements.mac.plist` (main app bundle only) carries `com.apple.security.cs.allow-jit`,
  `com.apple.security.cs.allow-unsigned-executable-memory`, and the four used resource entitlements:
  - `com.apple.security.device.audio-input`: voice input and meeting recording (`orvlet-voice`).
  - `com.apple.security.automation.apple-events`: the Notes, Mail, Music and Messages connectors (`orvlet-apple-data`) and Main's `osascript` flows.
  - `com.apple.security.personal-information.calendars`: the Calendar and Reminders connectors (`orvlet-apple-data`).
  - `com.apple.security.personal-information.addressbook`: the Contacts connector (`orvlet-apple-data`).
- `build/entitlements.voice.plist` signs only `Contents/Resources/voice/orvlet-voice` with
  `com.apple.security.device.audio-input`.
- `build/entitlements.apple-data.plist` signs only `Contents/Resources/apple-data/orvlet-apple-data`
  with `com.apple.security.automation.apple-events`, `com.apple.security.personal-information.calendars`,
  and `com.apple.security.personal-information.addressbook`.
- `build/entitlements.helper.plist` (Renderer, GPU, and Plugin helpers) and
  `build/entitlements.mac.inherit.plist` (generic UtilityProcess helper and fallback) carry only
  `com.apple.security.cs.allow-jit` and `com.apple.security.cs.allow-unsigned-executable-memory`
  with zero TCC entitlements.
- `build/entitlements.native-helper.plist` (empty `<dict/>`) signs all other bundled native Swift/C
  helpers, frameworks, `.dylib`s, and `.node` addons.
- `com.apple.security.cs.allow-dyld-environment-variables` and
  `com.apple.security.cs.disable-library-validation` are omitted from every plist.

They grant no access by themselves: each still needs the user's macOS grant, requested only from
the existing Settings actions. Local Network access is declared with `NSLocalNetworkUsageDescription`
and `NSBonjourServices` (`_orvlet._tcp`, `_openai._tcp`) for engine LAN sharing and remote control.
Do not add entitlements for resources Orvlet does not use (camera, location, photos).

## Build commands

From the repository root, use the existing bundle entry point for a complete local preview. Keep its output separate from release artifacts:

```sh
ORVLET_ENV=production ORVLET_PREVIEW_IDENTITY=1 \
ORVLET_MAC_ADHOC_PREVIEW=1 ORVLET_DESKTOP_DIST_DIR=dist-local-preview \
pnpm bundle:desktop -- mac arm64
```

For a directory-only package, first prepare and build the runtime assets and desktop output with `ORVLET_PREVIEW_IDENTITY=1`. Then run the existing Electron Builder configuration directly:

```sh
ORVLET_ENV=production ORVLET_PREVIEW_IDENTITY=1 \
ORVLET_MAC_ADHOC_PREVIEW=1 ORVLET_DESKTOP_DIST_DIR=dist-local-preview \
ORVLET_TARGET_OS=mac ORVLET_TARGET_ARCH=arm64 \
pnpm --filter @orvlet/desktop exec electron-builder \
  --config electron-builder.config.js --mac --arm64 --dir --publish never
```

The expected arm64 output is `packages/desktop/dist-local-preview/mac-arm64/Orvlet Preview.app`. A direct verification command is:

```sh
codesign --verify --deep --strict \
  "packages/desktop/dist-local-preview/mac-arm64/Orvlet Preview.app"
```

Ad-hoc signing permits local executable validation; it does not establish Developer ID identity, notarization, Gatekeeper distribution acceptance, or real model behavior. Do not label a locally signed preview as a signed release. Acceptance testing continues to use an isolated home/profile, and no existing installation or profile is changed by this configuration.

## Verification

Configuration tests cover explicit Preview ad-hoc mode, release signing and its identity normalization, missing certificate behavior, invalid/conflicting flags, and rejection outside macOS Preview targets. The full packaging run, native signature verification, application launch, and model acceptance are separate gates. This change does not rebuild an existing app or make a previously unsigned artifact valid retroactively.
