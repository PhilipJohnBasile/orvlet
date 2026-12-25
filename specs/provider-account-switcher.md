# Provider accounts: several accounts per provider and switching between them

## Goal

A user who has more than one account, organization or project at the same provider (a work and a
personal OpenAI account, two Anthropic workspaces, an OpenAI organization with several projects)
keeps each one as a named **account** of that provider and switches the provider to another account
in Settings. Each account has its own API key and its own custom headers (for example
`OpenAI-Organization` and `OpenAI-Project`). Orvlet has no accounts of its own and signs in to
nothing: an account is only a saved credential the user entered, and switching changes which saved
credential the provider's requests use.

This replaces a removed simulation that kept an in-memory account list and reported a fabricated
success.

## Relation to other credential features

- **Credential pools** (`specs/credential-pools.md`) rotate between several keys of the *same*
  account when one is rate limited. Accounts are deliberately chosen by the user and never rotate.
  A provider cannot have both: a configuration with `access.accounts` and `access.keyPool` (or a
  credential source, `specs/cloud-provider-credentials.md`) is invalid ("Accounts cannot be combined
  with additional keys or a credential source. Remove one of them.").
- **Separate providers** remain possible (duplicate the provider), but then each has its own models
  and settings; accounts keep one provider, one model list and one model selection.

## Storage

- Non-secret metadata in the provider file, `access.accounts`:
  `{ activeId, entries: [{ id, name, credentialRef?, hasApiKey?, headerNames?, hint? }] }`.
  `id` is `a-` and 12 hexadecimal characters (random, never derived from a key); `name` is 1–64
  characters; at most 16 accounts; `activeId` must name an entry; ids are unique. `hint` is `…` and
  the last four characters of the account's key, only for keys of at least 16 characters (as for
  pools). No key or header value is ever stored in the file, the public view or the registry
  projection; the registry projection sent to the agent carries no account metadata at all.
- Each account's key and headers are an ordinary provider credential payload in the host-owned
  credential store, bound to the provider id (`specs/provider-credentials.md`), under the account's
  own opaque `credentialRef`. The provider's top-level `access.credentialRef`, `access.hasApiKey` and
  `api.headerNames` always describe the **active** account; the request path is unchanged and reads
  only those.
- References of inactive accounts stay valid because credential records are never overwritten
  (`specs/provider-credentials.md`, write order step 3). When an account is removed, its record is
  deleted from the credential store after the provider file without it has been committed (see
  "Removal"); nothing else collects account records.

## Write rules (owner: the personal provider repository)

`protectProviderCredentials` (`packages/provider-node/src/provider-credentials.ts`) reconciles
accounts on every write that has a previous provider file (never on a read-time normalization):

1. **Remember the outgoing account.** When the previous file had accounts and the new file still has
   the previously active entry, that entry takes the previous top-level credential fields. When the
   previous file had no accounts (accounts are being created), each non-active entry without a
   reference takes them, so the existing key becomes that account.
2. **Switch.** When `activeId` changed to an account that the previous file already had, the
   top-level credential fields are taken from that account, whatever the write says. The renderer
   switches by changing `activeId` only. A key or headers carried by the same write then apply to
   that account only, like an ordinary edit: a write with new headers and no key keeps the
   account's own key, and a write with a new key keeps its own headers.
3. **Add.** When `activeId` changed to a new account (not in the previous file), the account starts
   with nothing: a key the write does not set is empty and headers it does not set are cleared (never
   inherited from another account), and the ordinary credential write creates a new reference.
4. **Mirror.** After the credential write, the active entry takes the resulting top-level
   `credentialRef`, `hasApiKey` and `headerNames`; its hint is recomputed when a new key was
   written and cleared when the key was removed.

**Removal.** After the provider file is committed, the credential records of accounts that the
previous file had and the new file has not (and that no remaining account or provider references)
are deleted from the credential store (`removedAccountCredentialRefs`, called by the repository).
The same post-commit sweep covers the provider's primary credential reference, so an explicit
Remove key or a key replacement also deletes the previous record once the new file is committed.
A failed deletion leaves an unreferenced record; it never fails the write.

A write that removes the active entry, names an unknown `activeId`, duplicates ids or exceeds 16
accounts is rejected by the schema and leaves the file unchanged. Removing `access.accounts`
(`null`) keeps the active account's credential as the provider's only one.

## Requests

The next model request after a switch is prepared with the new active account's reference and its
headers, exactly like after saving a new API key. A request that was prepared before the switch
fails the existing binding check ("Provider settings changed after this model request was prepared.
Retry with the current provider settings.") instead of mixing accounts. The switch applies to every
task that uses the provider and has not chosen its own account ("Per-task account" below). A remote
workspace reads its own provider file and credential store on the remote host
(`specs/provider-credentials.md`).

## Per-task account

A task can use one of its provider's saved accounts instead of the active one, so a work task and a
personal task run side by side without switching the provider back and forth.

- **Default.** A task has no account of its own: it follows the provider's active account and changes
  with it, exactly as above.
- **Storage.** The choice is stored by the Host that owns the task, in its task index
  (`task_provider_accounts`, migration `0017_task_provider_accounts`), keyed by the task's workspace
  key (`workspaceIdentity?.trim() || workspacePath`), the task id and the provider id. A row holds only
  the account id (`a-` and 12 hexadecimal characters) and when it was chosen: no key, header value,
  credential reference or hint. One task can hold one account per provider. A path alone never
  identifies a remote workspace, so two workspaces that share a path never see each other's choices;
  a remote task's choice is stored and used by the Host that owns that workspace, against that host's
  own provider file and credential store, and is never merged with a local task. Deleting a task
  deletes its rows. The choice survives restarts because the task index does. The migration only
  creates the table; it changes no existing row. An older build that opens the index ignores the
  unknown migration and the table, so after a downgrade every task follows the active account; the
  rows are used again after an upgrade. There is no down migration, and removing the table by hand
  only forgets the choices.
- **Turn start.** Before a turn's model is prepared, the agent re-reads the provider file, so a turn
  sent right after an account is added or switched is bound to the saved file rather than to the
  agent's previous poll of it.
- **Choosing.** UI → Host: `IOrvletTaskService.getTaskProviderAccount` (the provider's accounts by id,
  name and hint, the active account and the task's choice) and `setTaskProviderAccount`
  (`accountId: null` returns the task to the active account), through the `useTaskProviderAccount`
  hook. The Host refuses an id that is not an account of that provider in its current provider file
  ("Choose one of this provider's accounts."). A change is announced with the
  `workspace_task_annotations_changed` workspace event, and each open view of the task re-reads it. A
  read-only task window can read the choice but not change it.
- **Requests.** Every model request of the task (including its subagents, title generation and
  compaction, whose requests carry the root task's id) for that provider is authenticated with the
  chosen account's own credential reference and headers, whatever the active account is. The binding
  check for such a request still requires the bound API type and endpoint to equal the current
  provider settings, and the bound reference must still be one of the provider's current references
  (the active one or an account's). A switch of the active account elsewhere therefore neither
  changes nor fails a task that has its own account. When the chosen account no longer exists (it
  was removed, or the provider's accounts were removed), the request fails before the credential
  store is read with "The account chosen for this task no longer exists. Choose another account for
  this task." It never falls back to another account.
- **Not affected.** A task with an isolated agent profile uses the profile's own provider file
  (`specs/agent-profiles.md`); accounts cannot be combined with credential pools or credential
  sources, so neither has a per-task account.
- **Composer.** In a saved task, when the task's provider has at least two accounts, the composer
  shows an **Account** menu next to the model: **Active account (<name>)** and one item per account
  (name and hint). Choosing an item changes the task's next request; a failure shows the toast "The
  account could not be changed." and keeps the previous choice. A chosen account that no longer
  exists is shown as **Removed account** so the user can choose another.

## Start on the account with the most quota

Row 3073. An optional policy, **Settings → Models → provider card → Accounts → Start new tasks on the account with
the most quota left** (`providerAccountPolicy: "most-quota"`; absent or `"active"` leaves behavior unchanged), starts
each new task on the provider account that has the most remaining quota.

- **Source of truth.** Only the rate-limit values the provider reported on its latest response for each account
  (`specs/rate-limits-and-reset.md`; the record's `credentialRef` names the account). The score of an account is
  the remaining share (`remaining / limit`) of its tightest reported window; a window whose reset time has passed
  counts as full; a retry time in the future or a 429 scores 0. Nothing is estimated or counted locally
  (`pickAccountWithMostQuota`, `packages/shared/src/provider-account-quota.ts`).
- **When.** The owning Host decides once, at the task's first model request, and only when no account is pinned for
  the task. A tie keeps the active account. With no usable report for any account, or the agent not running, the task
  follows the active account (no guess). The decision is stored by the Host (`task-account-quota-policy.json`, an
  atomic, bounded file of account ids and the reason; no key or header) and reused for every later request of the
  task, so a task never switches accounts mid-run, whatever later reports say. A decision naming a removed account
  fails the request closed, as a removed pin does.
- **Override.** A pin chosen in the composer's Account menu is read first and always wins; the policy never writes a
  pin. Choosing an account in the menu moves the task; **Active account** returns it to the provider's active
  account only when the policy never decided for it.
- **Naming.** After the first request the composer's Account menu shows `<name> (most quota)` with the reason as its
  tooltip (`TaskProviderAccountView.policyAccount`); the Host announces `workspace_task_annotations_changed` when it
  decides.
- **Remote and identity.** The decision is keyed by workspace key (`workspaceIdentity?.trim() || workspacePath`), task
  id and provider id, and uses the owning Host's provider file and the rate-limit records of the agent that owns the
  workspace.

Verification: `tests/provider-account-quota-policy.row3073.test.ts` (pure choice) and
`tests/fixtures/provider-account-quota-real-app.row3073.mjs` (real Electron run against a loopback peer that
reports different remaining quota per synthetic key).

## Settings

The provider card shows an **Accounts** group under the API key field for a provider that uses a
saved API key (not a credential source, not a pool):

- Without accounts: **Add another account…** only.
- With accounts: one row per account with its name, the hint (`••••1a2b`, or `••••`), **Active** on
  the active one, **Use** on the others (switches immediately and shows the toast "Now using
  <name> for <provider>."), **Rename** and **Remove** (inactive accounts only; Remove asks for
  confirmation and says that its key is deleted from the credential store).
- **Add another account…** opens a form: **Name** (for the first addition also **Name of the current
  account**, default "Default"), **API key** (password input, required), and optional **Headers**,
  one `Name: value` per line (for example `OpenAI-Organization: org-…`). The key and header values
  are sent once and never shown again. The new account becomes active.
- Help text: "Each account has its own API key and headers. Orvlet sends requests with the active
  account; switching affects every task that uses this provider, except tasks that chose their own
  account in the composer."

## Verification

- `tests/provider-accounts.test.ts`: the real `NodePersonalProviderConfigRepository` with an
  in-memory credential store: creating accounts keeps the old key as the named account and stores
  the new key and headers under a new reference with no header inherited; the file, the public view
  and the registry projection hold no key or header value and the projection no accounts; a
  switch by `activeId` alone moves the top-level reference, keeps the outgoing account's newest
  reference, and a switch back restores it; replacing the active account's key updates only that
  account; removing an inactive account keeps the other; an unknown active id, duplicate ids, a
  removed active account and accounts with a pool are rejected with the file unchanged. The real
  model adapter and the real Host request-auth resolver then send account A's key, switch, and send
  account B's key and `OpenAI-Organization` header to a local server; a request prepared before the
  switch fails the binding check.
- `packages/ui/test/providerAccountsSection.test.ts`: the overlay builders (add, first addition
  naming the current account, use, rename, remove), header-line parsing and its errors.
- `packages/services/test/taskProviderAccount.test.ts`: the real task index stores one account id per
  task, workspace key and provider, keeps two workspaces with the same path apart, and deletes the
  rows with the task; the adapter refuses an unknown account id.
- `tests/provider-accounts-per-task.test.ts`: one provider with two accounts with distinct keys, the
  real repository, the real task index and the real Host request-auth resolver against a local
  server: two tasks pinned to different accounts each send their own account's key and headers, a
  switch of the active account changes neither, an unpinned task follows the active account, the
  pin survives reopening the task index, and a removed pinned account fails closed.
- `packages/ui/test/taskProviderAccountPicker.test.tsx`: the composer menu lists the accounts,
  shows the task's choice and sends the chosen id through the task service.
