# Environment-owned browser tabs and the remote tab bridge (rows 3028, 3055)

`apps/orvlet-cli/packages/adapters/src/browser/environment-tabs.ts` is the host-side core. Tabs belong to the
environment, not to a client:

- `list()` is the same for every connected device and works with none connected; tabs outlive devices.
- `open(url, user|agent)` loads in the host's Chrome, so `localhost` resolves on the host; only http(s) is accepted.
- Agents navigate and evaluate (`agentNavigate`, `agentEvaluate`) whether or not a device is attached.
- A device must `takeControl` before `input` (text or click) and `releaseControl` afterwards; a second device is
  refused while one holds it; a disconnect frees the lease. Read-only connections get frames (`frame`) but never control.

## Remote transport and the pinned Chrome (row 3028)

- The shared core lives in `packages/shared/src/environment-browser-tabs.ts` (the adapters re-export it).
- `packages/desktop/src/main/browserTabs/pinnedChrome.ts`: the first tab on a host downloads one exact Chrome for
  Testing headless shell (`138.0.7204.49`, from `storage.googleapis.com/chrome-for-testing-public`), checks its size
  and SHA-256 against the values pinned in code, unpacks it under `<settings folder>/browsers/<version>/<platform>`
  and writes a `.verified` marker; later tabs reuse it and nothing is fetched again. A mismatch discards the file.
  Pinned platforms: macOS arm64 and x64, Linux x64; elsewhere browser tabs report unsupported.
- `/api/v1/browser/tabs` (GET list with `chrome: missing|downloading|ready|unsupported`; POST opens a user tab),
  `/tabs/:id/control` (`take` or `release`), `/tabs/:id/frame` (PNG) and `/tabs/:id/input` (text or click). Listing
  and frames need `orchestration:read`; open, control and input need `orchestration:operate`, so a read-only device
  only watches. Refusals: held by another device 409, no control 409, read-only 403, non-http(s) 400.
- A device counts as connected while it keeps making requests; one quiet for a minute leaves, which frees its lease.
  Tabs and the agent's use of them are unaffected.
- `DELETE /tabs/:id` (operate) closes a tab: its page closes, its control lease ends and every outstanding
  download offer is revoked (row 3055).
- The remote-control phone page has a **Browser tabs on your Mac** section: it lists every tab (title, address,
  who opened it, who controls it), opens a new tab from an address the user types, watches a tab as frames it
  polls (there is no frame streaming; a watching device re-reads `frame` about every two seconds), takes and
  releases control, types text and taps the frame to click (frame coordinates are scaled to the page), and
  closes a tab. A read-only device sees the list and can watch; the open, control, type and close controls are
  not offered to it, and the Mac refuses them anyway. Typing or tapping without holding control shows the Mac's
  refusal ("Take control of this tab first." / "Another device is controlling this tab.").
- Agent use: the registry's agent operations (`open(url, "agent")`, `agentNavigate`, `agentEvaluate`) run in the
  same Main-owned registry the devices list, so an agent-opened tab appears on every device and keeps working
  with no device attached. The in-task Browser tool (the in-app browser, `specs/browser-use.md`) is a separate
  Electron-tab system with its own phone preview; its own tabs are not environment tabs.
- The Browser tool can also drive the environment tabs directly (`packages/desktop/src/main/browserTabs/
  environmentTabsBrowserBackend.ts`, row 3028): while the listener's host browser tabs exist, discovery offers a
  backend `env-tabs:main` ("Environment browser tabs") and a task that selects it opens, navigates, evaluates,
  frames (screenshot) and closes the same registry tabs the devices see — no new browser, the pages live in the
  pinned headless Chrome. The supported method subset is `list`, `newTab`, `navigate`, `evaluate`, `screenshot`,
  `close` plus session housekeeping; everything else answers `capability_unsupported` plainly. Tabs belong to the
  Mac: ending a task never closes them, and a leased (attention-supervised) step is refused there fail-closed,
  exactly as on the user's Chrome. Ids of this backend start with `env-tabs:` (`packages/shared/src/browser-use/
  environment-tabs.ts`), and only http(s) addresses open, same as `open()` above.

## Verification

`apps/orvlet-cli/packages/adapters/test/environment-tabs.row3028.test.ts`: 2 tests against a real headless Chrome and a
local HTTP server (host-side localhost, lists after devices leave, agent navigation, lease rules, PNG frames), and `tests/environment-browser-tabs-remote.row3028.test.ts` over the real remote-control HTTPS listener with the real pinned download.

## Remote tab bridge (row 3055)

`remote-tab-bridge.ts` connects a host page to the device that controls the tab (events go to that device only; with no
controller nothing is sent): copy/cut text becomes a `clipboard` event; a page file picker becomes a `file-picker`
request answered with the device's bytes (`answerPicker`); a download is saved on the host and offered
(`download` event), its bytes leave only on `acceptDownload` (host copy deleted), and closing the tab revokes every
unaccepted offer and deletes the bytes; a popup is registered as its own tab; page audio is never sent (Chrome runs with
`--mute-audio`; the bridge has no audio event). Proven in real headless Chrome by `remote-tab-bridge.row3055.test.ts`. The network channel and the device-side
UI are the next section.

## Device transport (row 3055)

`RemoteBrowserChannel` (`remoteControlBrowserChannel.ts`) carries the tab bridge's events to the paired device that holds
control of the tab, over the remote-control listener (device scope `orchestration:operate`):

- `GET /api/v1/browser/events?after=<version>`: a long poll of that device's own queue (at most 50 events, each with a
  sequence number). Events for one device are never visible to another. A Mac with no browser channel answers 404 and the
  phone page stops asking.
- `POST /api/v1/browser/pickers/<requestId>`: the device answers its file picker with `{ files: [{ name, mimeType, base64 }] }`
  (at most 10 files, 4 MB each, 8 MB body) or `{ files: null }` to cancel. Only the device the request was sent to can answer.
- `GET /api/v1/browser/downloads/<downloadId>`: the bytes leave the Mac once, to the device offered the download, and the Mac
  copy is deleted. `DELETE` declines. A tab that closes revokes every outstanding offer.
- The phone page shows each event: a copy or cut is written to the device's clipboard (or shown with a **Copy** button when
  the browser refuses a write without a tap), a file request shows a file chooser, a finished download shows **Save to this
  device**, a popup is reported by its tab id. Page audio has no event and the host Chrome runs `--mute-audio`.
- Wiring: `createHostBrowserTabs` creates the channel and the tab bridge over the same pages the registry's
  Playwright driver opens. The driver attaches the bridge to every page before its first navigation, keyed by
  driver handle; the bridge's controller lookup goes through the registry (`controllerForHandle`), a popup page
  is adopted into the registry as its own tab (`adopt`) and attached in turn, and closing a tab runs the
  bridge's `tabClosed`. The remote-control controller serves that channel as `backend.browser`, so the shipped
  app emits these events while its listener runs. The bridge itself lives with the shared core
  (`packages/shared/src/remote-tab-bridge.ts`, structural page types, no Playwright import); the CLI adapters
  re-export it.
