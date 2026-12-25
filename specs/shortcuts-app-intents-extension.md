# App Intents extension

This is the packaging and execution contract for the App Intents described in
[`shortcuts-and-spotlight.md`](shortcuts-and-spotlight.md). The extension exposes the same local
actions to Shortcuts and Siri without making the extension a second task host.

## User actions

- **Ask Orvlet** opens an `orvlet://shortcuts/ask` link. The owning Orvlet window resolves the
  project against its open workspaces, shows the existing Start Task / Don't Start sheet, and
  starts the task only after Start Task. The selected mode is Ask or Plan. Tool execution and tool
  approvals remain in Orvlet.
- **Run agent** is a system-discoverable entry point for the same confirmed task-start flow. Its
  name does not authorize unattended task creation, Edit mode, Full access, or tool approval.
- **Open Task** and **Search Tasks** keep their existing scoped-link and authenticated bridge
  behavior. Search falls back to opening Orvlet's search when the bridge is off or the app is not
  running; a bridge refusal or malformed response remains an error.

## Ownership and data flow

The App Intents extension owns no task or workspace state. It validates intent parameters and opens
the registered `orvlet://` URL. Main routes the link; each Local Host window answers from the
workspaces it owns, and the selected window shows the existing confirmation. Remote project
identity follows `workspaceIdentity?.trim() || workspacePath`; paths do not stand in for remote
identity.

Search uses the existing bridge protocol: inspect a user-owned, private bridge file, authenticate
with its token in `hello`, make one request on one connection, and never retry. The file exists only
while **Use Orvlet from other apps** is on. Without a shared app-group container configured by the
authorized signing environment, Search opens Orvlet's search and the host keeps its existing bridge
path. The bridge remains off by default and is removed on disable and shutdown. The extension does
not read task databases, credentials, or prompts from any shared container.

## Packaging and signing

The `OrvletAppIntents` Swift package is compiled into an App Intents extension (`.appex`) with
Xcode's App Intents metadata extraction enabled. The intents and `OrvletTaskEntity` live in the
package; the `AppShortcutsProvider` (`OrvletShortcuts`, the Siri phrases) lives in the extension
target (`Extension/OrvletAppIntentsExtension.swift`), because Xcode only extracts App Shortcuts
declared in the bundle's own target: a provider inside the package yields an extension with actions
but no phrases.

An App Intents extension is an ExtensionKit extension: its Info.plist declares
`EXAppExtensionAttributes.EXExtensionPointIdentifier = com.apple.appintents-extension` (as Apple's own
App Intents extensions do) and it is embedded in `Contents/Extensions/`. The older PlugInKit form
(`NSExtension` in `Contents/PlugIns/`) is accepted by `pluginkit` but `linkd`, which feeds the
Shortcuts action library, never indexes it (observed in the row 338 acceptance run).

electron-builder's `afterSign` hook runs `embedAndSignShortcutsExtension`
(`packages/desktop/scripts/shortcuts-app-intents-packaging.mjs`). electron-builder calls the hook
only after it signed the app (the release identity, or ad-hoc for an explicit local preview), so an
unsigned build never embeds an extension. The step:

1. builds the `OrvletAppIntentsExtension` scheme offline (`-disableAutomaticPackageResolution`) in a
   temporary derived-data folder, with the bundle identifier `<host bundle id>.appintents` and the
   host app's `CFBundleShortVersionString` and `CFBundleVersion`, unsigned;
2. refuses the result unless its Info.plist has that identifier, the
   `com.apple.appintents-extension` point under `EXAppExtensionAttributes` and package type `XPC!`, and its
   `Metadata.appintents/extract.actionsdata` declares Ask Orvlet, Run Agent, Open Task,
   Search Tasks, Search Knowledge and Start Dictation with an App Shortcut for each;
3. removes the Xcode debug map from the unsigned extension executable with `strip -S` before
   copying it to `Orvlet.app/Contents/Extensions/OrvletAppIntents.appex`. This keeps the exported
   symbols and extracted shortcut metadata intact. A strip failure stops packaging before the
   previous extension is replaced. A different bundle at that path is never replaced.
4. signs the extension with the exact signing authority already on the host app (read from
   `codesign -dv`; ad-hoc stays ad-hoc), with the hardened runtime when the host has it, a secure
   timestamp for certificate signing, and only the App Sandbox entitlement;
5. re-seals the host app with the same authority, preserving its identifier, entitlements, flags,
   runtime and requirements, and checks `codesign --verify --deep --strict`.

Any failure fails the package. `ORVLET_APP_INTENTS_EXTENSION=0` skips the step explicitly (for
example on a Mac with only the command line tools); it is never skipped silently. The build does not
invent or substitute a team or group identifier, and notarization stays in the external release
pipeline.

The host app remains in its existing (non-sandboxed) configuration. The extension opens the existing
URL scheme and does not contact a network service. No App Group is configured: Search Tasks opens
Orvlet's search instead of returning results from the extension (see above). Adding a group is an
owner decision because it moves the private bridge file into a shared container.

## Failure and acceptance boundaries

An invalid action is refused without opening a task. If the App Intents extension or its app-group
bridge is unavailable, Shortcuts must report an error or use the existing documented fallback; it
must never pretend a task started. The unsigned development URL-link flow continues to work
independently of App Intents registration.

Source/package checks establish that the extension can be built and embedded. System registration
can be checked without opening any app: PlugInKit lists the extension
(`pluginkit -m -v -i <bundle id>.appintents`), and once `linkd` has indexed the app the Shortcuts
action library (`~/Library/Shortcuts/ToolKit/Tools-prod.*.sqlite`, read from a copy) lists its
actions under the host bundle identifier. Registration does not establish that Siri runs an action
by voice, that the Shortcuts app shows and runs it, that the task-start confirmation appears, or that
a Spotlight result opens its task; those need a person at the installed app. Tests use a dry-run
Spotlight index and never write the user's real Spotlight index; an acceptance run that writes the
real index uses a unique probe title and removes Orvlet's domain afterwards.

## Knowledge search and dictation

**Search Knowledge** uses the existing authenticated `knowledge.search` bridge method with a
bounded query and result count. It returns passages to the invoking shortcut. The bridge still
requires the user's enablement and an authorized container; missing access is reported explicitly.
**Start Dictation** requests system confirmation to open Quick Entry for dictation. The user
starts capture using Quick Entry's own microphone control, which retains the app's permission
and capture lifecycle. Neither intent submits a task.

## Search intent descriptions

Search Orvlet Tasks opens Orvlet when the extension cannot reach the bridge. Search Knowledge requires authorized access to the Local Orvlet bridge.
