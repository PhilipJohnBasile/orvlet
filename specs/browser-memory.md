# Browser memory (opt-in, per site)

Parity row 1519 ("Opt-in browser memory with per-site visibility"): retain selected browsing context
for recall only when enabled, with per-site visibility and deletion tied to the browser history and
memory controls. Orvlet's built-in browser keeps no browsing history otherwise; this is the only
record of visited pages, it stays on this Mac, and nothing is uploaded.

## Settings (Settings → Browser → Browser memory)

- `browserMemoryEnabled` (off by default), `browserMemorySites` (origins, at most 200; an entry is
  normalized to `https://host[:port]`), `browserMemoryRetentionDays` (1–90, default 30).
- **Per-site visibility.** Each site has a switch. A site whose switch is on is remembered and
  visible to the agent; switching it off stops remembering it and hides its pages from the agent at
  once, while its pages stay listed (shown with the switch off) until deleted. Sites with remembered
  pages are listed even when hidden.
- **Deletion.** Delete one page, **Delete site pages**, **Delete all**. Settings → Browser **Clear
  all browsing data** also deletes every remembered page (with the cache, cookies, task profiles and
  download history). Deleting never changes the switches.

## What is remembered

Main (`packages/desktop/src/main/browserMemory/`) observes every built-in browser guest page
(`web-contents-created`, `did-finish-load`, main-frame `did-navigate-in-page`) and remembers a page
only when all of these hold (`browserMemorySkipReason`):

- browser memory is on (a page loaded while it is off is never remembered, not even later);
- the page's origin is a visible site;
- the tab is one the user controls (`BrowserGuestManager.isUserControlledGuest`): never a tab an
  agent opened or claimed, an agent popup, an artifact or any other guest;
- the tab does not belong to a temporary chat (the private session): the renderer reports its
  temporary chat ids (`SetTemporaryChatSessions`) and Main skips their tabs.

An entry is `{ id, visitedAt, origin, url, title, excerpt }`: the address is origin and path only
(no credentials, query or fragment), the title at most 300 characters and the excerpt at most 2,000
characters of the page's text, both passed through the secret redaction Chronicle uses. The text is
read in an isolated world. The same address twice in a row is remembered once.

## Store, ownership and stale writes

- `<data root>/browser-memory/entries.jsonl` (mode 0600, folder 0700) and `policy.json`
  (`{ enabled, sites, retentionDays }`). Main is the only writer; the folder is Orvlet private state
  (agent file tools and sandboxed commands can neither read nor write it).
- Every write (a page, retention, a deletion, the policy) runs on one serial chain. A page read
  while the user turned memory off, hid its site, deleted anything or quit is not written: its
  generation is checked after the page read and again inside the chain right before the append.
- Retention runs at each settings change and hourly: pages older than the retention leave, and at
  most 5,000 pages are kept (the oldest leave first). The policy file is rewritten at every change,
  so the agent sees a hidden site or a switched-off memory at once, and survives restarts like the
  pages do.

## The agent (`BrowserMemorySearch`)

- A read-only tool (`core/src/tool/handlers/browser-memory-search.ts`) that reads the store files and
  applies the policy itself: nothing while off; only visible sites; only pages within retention.
  Words must all appear in the title, address or excerpt; optionally one site; newest first.
- It always asks, in every mode, and can never be always-allowed (permission `browser_memory`); the
  approval reviewer never answers for it. **Access to the history is requested, not assumed (row
  1804):** the model is told to call it when a task needs a page the user visited earlier, the
  prompt reads "Let Orvlet search your built-in browser history?" with the words and site, and the
  store is not opened until the user allows that search (`browser-history-access-row1804.test.ts`;
  `permissionBrowserHistory.row1804.test.ts` for the prompt). Each search asks again. Results are marked as untrusted web content.
- **Derived context follows deletion.** Each result is a `<browser_memory id="…">` block. Before
  every turn of a running task, and at the first turn of a restored task, blocks whose page was
  deleted, whose site was hidden or that are no longer visible (off, expired) become
  `<browser_memory_revoked>` blocks (`runtime/helpers/browser-memory-freshness.ts`). Every later
  message (a reply, a summary or the user's own text, not other tools' results) that quotes such a
  page, by its address, its title (12 characters or more) or any six consecutive words of its title
  and excerpt, loses the quoting parts: text is replaced by "[Removed: this text quoted browser
  memory the user deleted or hid.]", a reasoning block is dropped and a tool call's input is
  replaced by that notice. The model's messages in the rest of the turn that read the page (up to
  the next user message) are treated as quotes even when they paraphrase it. A short fact restated
  in other words in a later turn (for example only a time or a number) is not recognized.
- **Derived memory.** A task that read browser memory never derives project memory:
  - automatic project-memory extraction skips the whole task once any of its turns searched browser
    memory, including later turns that only repeat a page;
  - `MemoryRetain` and `MemoryEdit` `update` refuse in that task ("This task read browser memory, so
    it cannot save or change project memory"). Forget, delete, exclude, pin and restore stay
    possible. The mark lives in the agent process; a restored task is marked again by the
    first-turn history check above, before its model is called.

## Not covered

- Orvlet has no incognito mode; temporary chats are the private sessions. Pages in other browsers
  (Chrome through "Use my Chrome", Safari) are never read.
- What a page shows after load without a navigation (dynamic content) is not remembered again.

## Verification

- `tests/browser-memory-row1519.test.ts`: the skip rules (off, unselected site, agent tab, temporary
  chat), entry sanitizing and redaction, a visit read while the user deletes/turns off/hides
  (stale-write rejection), per-site hide and delete, delete one and all, retention and the cap,
  restart (a new service on the same folder), the search tool honoring the policy, revocation of
  blocks and of quoting messages in a running task's history, memory tools refusing after a
  browser-memory search, and extraction skipping every later turn of such a task.
- Real Electron run (`tests/fixtures/browser-memory-electron-row1519.mjs`): see its README.
