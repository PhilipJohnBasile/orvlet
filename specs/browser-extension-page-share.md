# Mention open tabs and send selected page text from the user's own browser (row 1818)

Extends "Everyday Chrome through the Orvlet extension" in `specs/browser-use.md`. Same packaged
Manifest V3 extension, same pairing, same `127.0.0.1` WebSocket. Works in Chrome, Edge, Brave and
Vivaldi (any Chromium with Manifest V3 and `minimum_chrome_version` 116).

## Product rule

- **@-mention an open tab.** With the extension paired, the composer's mention list can offer the
  user's open tabs. Orvlet asks the extension for the tab list only when the mention panel opens.
  Choosing a tab attaches its title and URL as a mention. The tab text is attached only when the
  user chooses "Include page text" for that mention; Orvlet then asks the extension for that one
  tab's text.
- **Send selection to a side chat.** The extension's page context menu offers "Send selection to
  Orvlet" (when text is selected) and "Ask Orvlet about this page". Both run only when the user
  clicks them. "Send selection" shares the highlighted text, page title and URL. "Ask" shares the
  title and URL and the selection when there is one. Orvlet opens a side chat in the focused
  Orvlet window, with the text in the draft prompt. The user still presses send.
- **No ambient access.** The extension reads page data only for (a) a context-menu click or (b) a
  desktop request that the user triggered by choosing "Include page text". It never watches pages,
  never polls, never sends tab lists unprompted, and never calls a remote endpoint.
- **Permissions.** Required: `debugger` (existing agent path) and `contextMenus`. Tab titles/URLs
  (`tabs`), text extraction (`scripting`) and site access (`<all_urls>`) are optional permissions
  the user grants from the extension popup ("Allow tab mentions"); revoking them in the browser
  turns the feature off. Pages the browser forbids scripting (chrome://, web store, PDFs viewer)
  return "This page cannot be read."
- **Agent path unchanged.** `service-worker.js` still never enumerates tabs or uses scripting. All
  page sharing lives in `page-share.js`, which has no debugger access. A page-share message cannot
  invoke a tool or CDP command, and a CDP command cannot reach the page-share handlers.
- **Size and sanitising.** Text is truncated to 100,000 characters (flagged `truncated`), titles to
  300, URLs to 2,048 and at most 200 tabs are listed. Only `http:` and `https:` tabs are listed.

## Transport and state ownership

- Protocol version stays 1. New runtime-validated messages in `userChromeExtensionProtocol.ts`:
  Main → extension `pageRequest {id, op: "listTabs" | "tabText", tabId?}`; extension → Main
  `pageResponse {id, tabs? | page? | error?}` and `pageShare {kind: "selection" | "ask", page}`.
- Main (`userChromePageShare.ts`) owns the request correlation and a 10-second timeout per request;
  a disconnect rejects all pending requests. Main forwards `pageShare` to windows over
  `UserChromePageShared`; the renderer owns the draft and the side chat. Main keeps no page text
  after forwarding and never logs it.
- Only the authenticated paired connection is trusted. Without a connection, listing tabs returns an
  error ("Connect the Orvlet browser extension first.") and shares are impossible.
- Nothing is persisted: no tab list, no page text.

## Acceptance scenario

1. User pairs the extension in Edge and clicks "Allow tab mentions" in the popup.
2. In a chat, typing `@` shows open tabs; choosing one adds a mention with title and URL only.
3. Choosing "Include page text" on the mention attaches that tab's text, truncated if long.
4. User highlights a paragraph, right-clicks, chooses "Send selection to Orvlet": a side chat opens
   with the paragraph, title and URL in the draft.
5. Right-click without a selection and "Ask Orvlet about this page": the side chat draft has title
   and URL.
6. After Disconnect nothing can be listed or sent; revoking the optional permissions disables both.

## Verification

- `tests/browser-page-share-extension.test.ts`: manifest permissions, page-share handlers driven by
  a fake `chrome` API (tab filtering and limits, text truncation, forbidden pages, context-menu
  clicks, nothing sent without a click), and the invariant that `service-worker.js` still has no
  tab enumeration or scripting.
- `tests/user-browser-page-share.test.ts`: Main-side channel with a fake bridge transport
  (correlation, timeout, disconnect rejection, schema rejection of malformed pages, share
  fan-out) and a real loopback WebSocket round trip.
- `packages/ui` model and wiring tests: tab → mention item, share → draft prompt, `@` mention panel
  tab provider (`useUserBrowserTabsMentionProvider`), explicit **Include page text** attachment flow,
  and incoming `onUserBrowserShare` unsent draft prefill (`useUserBrowserShareIntake`).
- Not covered by these tests: a real Chrome/Edge/Brave/Vivaldi extension run. See the receipt for
  row 1818.
