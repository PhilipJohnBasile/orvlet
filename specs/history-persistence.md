# Prompt history persistence

## Goal

Like Codex's `history.persistence = "save-all" | "none"`, the user chooses whether Orvlet keeps the
prompts they send for recall (↑ in the composer or the CLI prompt). `none` saves no new prompt.

Task conversations are not prompt history: a task's transcript is the task itself and is always
stored while the task exists (`specs/encrypted-storage.md` for encryption at rest). A conversation
that must leave no trace is a temporary chat (`specs/temporary-chat.md`).

## Settings and owners

| Surface | Stored as | Owner |
| --- | --- | --- |
| Settings → Data & storage → History → **Save prompt history** (on by default) | `historyPersistence: "save-all" \| "none"` in `~/.orvlet/v2/setting.json` | the Host's settings service |
| CLI config (`~/.orvlet/cli/config.json`, project config, `--config history.persistence="none"`) | `history.persistence` | the CLI's ConfigFactory |

A value written by a work-in-progress build (`"all"`) reads as `save-all`; an invalid value reads
as absent (`save-all`) without invalidating other settings.

## What `none` changes

1. **Agent input history** (`input_history` rows in the session store `cli/db/db.sqlite`, used by
   the CLI's prompt recall): the input facade (`bootstrap/src/app/input-facade.ts`) records no
   accepted prompt when either owner says `none`:
   - the Host answers `historyPersistence` in the session runtime preferences
     (`orvletSessionRuntimePreferencesResultSchema`, `packages/services/src/node.ts` and the remote
     workspace collection) at session creation or resume; the CLI protocol server passes it as
     `runtimeConfig.historyPersistence`; a subagent inherits its parent's value;
   - the CLI config `history.persistence` (merged by ConfigFactory with the usual precedence).
   Either being `none` wins; there is no way for one owner to force saving against the other.
2. **Desktop composer recall** (`orvlet-chat-prompt-history:<workspace>` in the renderer's local
   storage, `ConversationComposer`): no new entry is appended while the setting is `none`.

Existing entries are not deleted by switching to `none`; they are removed with their task
(`specs/task-history-deletion.md`: the agent's `input_history` rows go with the session tree, and a
composer recall entry goes when it is tagged with that task), by **Delete All Data**, or by a
temporary chat's purge. Recall still offers entries saved earlier.

## Size cap (ledger row 1935, Codex rust-v0.65.0)

`history.maxBytes` in the CLI config (`~/.orvlet/cli/config.json`, `--config history.maxBytes=1048576`,
or `/config history.maxBytes <n>` in the terminal UI) caps the stored prompt history. `0` (the default) keeps only the
existing limit of 100 entries; a value from 1024 to 1073741824 keeps the newest prompts whose text and
attachment references together fit that many UTF-8 bytes and deletes the older ones in the same transaction that
stores the new prompt (`recordInputHistory` in `adapters/src/storage/session-store/repositories/input-history.ts`).
The newest prompt is always kept, even when it alone is larger than the cap, so recall of the last prompt never
disappears. A project config may only lower the user's cap (a larger value, or `0` against a non-zero user cap, is
reported as a user-only key and ignored), the same direction rule as `history.persistence`. The Host's desktop composer
recall and `historyPersistence: "none"` are unchanged. The cap applies to tasks started or reopened afterwards.

## Timing

The renderer reads the setting before every send. The agent receives it when a session's runtime
is created or resumed: a change applies to tasks started or reopened afterwards, which the Settings
text says. Nothing is retried or back-filled.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/history-persistence.test.ts`: a real app with a real
  SQLite session store and a scripted loopback model; with `save-all` a prompt is one
  `input_history` row, with the Host's `none` or the config file's `none` no row is written and the
  turn still completes; the config schema accepts only the two values.
- `apps/orvlet-cli/packages/bootstrap/test/history-max-bytes.row1935.test.ts`: with `history.maxBytes: 1500`
  two 600-byte prompts fit and a third trims the oldest; with no cap prompts are kept; an oversized newest prompt is
  kept alone; the schema accepts `0` and 1 KiB to 1 GiB only.
  `apps/orvlet-cli/packages/adapters/test/history-max-bytes-policy.row1935.test.ts`: a project may lower but not raise or
  remove the user's cap.
- `packages/shared` schema: `"all"` reads as `save-all`, garbage reads as absent (same test file,
  through `appSettingsSchema`).
