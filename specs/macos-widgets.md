# macOS widgets for recent tasks and remaining limits (ledger row 1665)

Desktop and Notification Center widgets show the user's recent tasks with their status and the
provider-reported limits from local records. The widget reads one local file the app writes into
its app group container, makes no network request, and opens a task through its existing deep link.

## Snapshot (`packages/shared/src/widget-snapshot.ts`)

- `{ version: 1, generatedAt, locked, tasks[≤ 6], limits[≤ 4] }`. A task is `{ taskId, title (≤ 80),
  status: waiting | running | unread | recent, host, link }`; `link` is the Open Task link
  `orvlet://shortcuts/open-task?id=<taskId>` that `parseShortcutUrl` already routes
  (`specs/shortcuts-and-spotlight.md`). A limit is `{ provider, label, remainingPercent?, resetsAt? }`.
- `buildWidgetSnapshot` takes the merged task list the windows already report for the Dock menu and
  the menu bar extra (`WindowTaskMenuSummary`): waiting first, then running, unread and recent, each
  task once. It holds no prompt, transcript, path or credential. While the app lock is on, no task
  is listed and `locked` is true.

## Writer (Main, `packages/desktop/src/main/desktopWidgetSnapshot.ts`)

- Exists only when the build carries an app group: `ORVLET_WIDGET_APP_GROUP` or
  `Contents/Resources/widget-app-group.txt` (`<TEAMID>.<id>` or `group.<id>`). Without one nothing is
  written and no container is touched. Production `Orvlet.app` ships with the owner-approved team
  group `LK32373PQQ.dev.orvlet.widgets` (`specs/shortcuts-app-intents-extension.md` keeps the App
  Intents extension group-free).
- Path: `~/Library/Group Containers/<group>/Library/Application Support/Orvlet/widget-snapshot.json`.
  Updates from the native-edges task summary are debounced (2 s), written atomically (temp file +
  rename), mode 0600, and skipped when only the timestamp would change. Main stays the owner of
  native presentation only; task state stays with each window's Host.
- On macOS 15+, `containermanagerd` approves `<TEAMID>.*` group containers under Developer ID signing
  via Team ID prefix matching without a provisioning profile (both for the non-sandboxed host app and
  the sandboxed WidgetKit extension), while top-level `~/Library/Group Containers/<group>` directory
  creation is owned by `containermanagerd` (materialized via
  `FileManager.containerURL(forSecurityApplicationGroupIdentifier:)` when WidgetKit loads the
  extension). Once the container exists, Main's direct atomic writes succeed without TCC prompts;
  prior to first container creation, Main catches `EPERM`, keeps `lastWritten` cleared, and writes
  cleanly on the next update.

## Extension (`packages/desktop/native/widgets`)

- `OrvletWidgetsCore` (Swift, Foundation only) decodes the snapshot strictly (version 1, ≤ 64 KiB,
  valid task ids, links that are Open Task links for the same id, bounded lists) and chooses what each
  size shows: small 1 task, medium 3 tasks and 1 limit, large up to 6 tasks and 4 limits; empty,
  missing and locked states have their own text; "Resets in 2 h 5 min" is computed from `resetsAt`.
- `Extension/OrvletWidgetsExtension.swift` is the WidgetKit extension: a static widget whose timeline
  re-reads the file every 15 minutes, each task row a `Link` to its Open Task URL. Its Info.plist uses
  the `com.apple.widgetkit-extension` point and `OrvletWidgetAppGroup`; its entitlements are the App
  Sandbox and that application group only.
- `packages/desktop/scripts/build-widget-extension.mjs` compiles core + extension with
  `swiftc -application-extension` into a standalone `OrvletWidgets.appex`, fills and checks the
  Info.plist, and with `--sign-adhoc` signs it with those entitlements. It never embeds the
  extension into an app, never touches `/Applications` and registers nothing.

## Provider limits

- Each window reports, with its task summary, the provider-reported limits from its local Host's
  rate-limit records (`session/providerRateLimits`, specs/rate-limits-and-reset.md) of its three most
  recently active local tasks. Only agents that are already running are asked (`existing-only`); no
  agent is started and no network request is made. Reads happen at most once a minute.
- `providerLimitsFromRateLimits` keeps, per provider snapshot, the most constrained window that
  reported both `remaining` and `limit` (remaining percent = remaining / limit) or else the first
  window with a reset time; nothing is estimated. Provider id, window name, numbers and times only; no
  credential reference is copied. The summary field is `limits` (at most 4, each with `observedAt`).
- Main merges every window's limits (`mergeWidgetLimits`): the newest report per provider and label,
  most constrained first, at most 4, and passes them to the snapshot writer with the tasks. Connected
  hosts' limits are not read by this window.

## Packaging

- `packages/desktop/scripts/widget-extension-packaging.mjs` builds the extension (swiftc,
  `-application-extension`), and the electron-builder `afterSign` step (after the App Intents step)
  embeds it as `Contents/PlugIns/OrvletWidgets.appex` with bundle id `<app id>.widgets` and the host
  app's version, writes `Contents/Resources/widget-app-group.txt`, signs the extension with the identity
  the app was just signed with (hardened runtime; timestamp for a team identity) and the sandbox +
  app-group entitlements, adds the same group to the app's own `com.apple.security.application-groups`
  (the app writes into that container), re-seals the app and verifies `--deep --strict`. It refuses to
  replace a different PlugIns bundle.
- The app group comes from `ORVLET_WIDGET_APP_GROUP` or the product identity's `widgetAppGroup`
  (`desktop-product-identity.mjs`). Production (`Orvlet`) ships
  `widgetAppGroup: "LK32373PQQ.dev.orvlet.widgets"` (owner-approved on 2026-11-20 for
  `Developer ID Application: BASILECOM INC. (LK32373PQQ)`), so packaged macOS `Orvlet.app` builds
  embed and sign `Contents/PlugIns/OrvletWidgets.appex` and merge `com.apple.security.application-groups`
  onto the top-level `Orvlet.app` bundle only (never onto Electron or native helpers, and without
  weakening Hardened Runtime / Library Validation). Preview (`Orvlet Preview`) keeps
  `widgetAppGroup: null` so local ad-hoc preview builds remain isolated from the production group
  container unless `ORVLET_WIDGET_APP_GROUP` is set explicitly. `ORVLET_WIDGET_EXTENSION=0` skips the
  step explicitly.

## Remaining acceptance

- Owner interactive check on an installed Developer ID–signed `Orvlet.app` build: add the widget in
  macOS Notification Center / desktop, verify three recent real tasks and a limit reset time, tap a
  task to open it in Orvlet, and verify the widget process makes no network connection.

## Verification

- `swift test` in `packages/desktop/native/widgets` (6 tests): decoding and refusals, the group
  container path, presentation per size and state, reset text.
- `node packages/desktop/scripts/build-widget-extension.mjs --out <tmp> --bundle-id
  dev.orvlet.preview.widgets --app-group group.dev.orvlet.preview.test --sign-adhoc`: the appex
  compiles, links WidgetKit and SwiftUI, imports no networking symbols, its plist and ad-hoc
  signature verify and carry the group.
- `tests/macos-widgets.row1665.test.ts` and `tests/macos-widgets-packaging.row1665.test.ts`:
  snapshot content and order, links parsed by the app's own parser, nothing while locked, the writer
  only with a valid group, atomic private writes, debounce, unchanged content not rewritten,
  production `widgetAppGroup` (`LK32373PQQ.dev.orvlet.widgets`) and preview `null` isolation,
  entitlement merge preserving hardened-runtime policy, and `afterSign` ordering.
- Real macOS Developer ID verification (macOS 27.2.1, SIP + Gatekeeper enabled, no provisioning
  profile): `LK32373PQQ.dev.orvlet.widgets` passes AMFI launch and `containermanagerd` strict
  scrutiny (`test = team ID prefix -> APPROVED`) for both non-sandboxed host and sandboxed extension,
  and an APFS-cloned Developer ID `Orvlet.app` embedded with `OrvletWidgets.appex` passes
  `codesign --verify --deep --strict` and launches cleanly without widening helper entitlements.
- Owner-gated: installing the packaged signed build into `/Applications`, adding the widget, seeing
  the three most recent real tasks and a limit reset time, tapping one to open it in Orvlet, and
  confirming the widget process makes no network connection.

## Quick Entry action

The task widget uses WidgetKit's `AppIntentConfiguration` and a `Button(intent:)` to open Orvlet's
existing Quick Entry panel through its registered shortcut link. The button is hidden for a locked
snapshot. It does not issue task or microphone commands. The snapshot, timeline refresh and
existing task links are shared across widget sizes. The widget build runs Xcode's App Intents
metadata extractor and checks that the configuration and action are both present in the bundle.
