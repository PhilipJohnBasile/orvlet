# CLI uninstall (`orvlet uninstall`, row 2095)

## Command

```
orvlet uninstall [--yes] [--delete-data]
```

A light command like `orvlet update` (`specs/cli-self-update.md`): no agent runtime, no network, runs only
when the user types it. Only a standalone binary uninstalls itself; an app-bundle CLI, a source checkout and
a plain script say what to do instead and exit 1.

## Behavior

1. Prints the plan: the executable, `<binary>.previous` (kept by `orvlet update`), unfinished
   `.orvlet-update-*` downloads next to the binary, with `not found` marks, plus the statement that Orvlet
   changed no shell profile or PATH entry (Orvlet's standalone binary is copied in by the user; it edits
   none), and the user data folder (`ORVLET_STORAGE_DIR` or `~/.orvlet`), which is kept unless chosen.
2. Without a terminal it requires `--yes` and otherwise exits 1 changing nothing.
3. Asks `Uninstall orvlet from <folder>? [y/N]`; `--yes` answers yes. Then, only when the data folder exists,
   asks `Also delete your data in <path>? This cannot be undone. [y/N]` (default no); `--yes` alone keeps
   the data and `--delete-data` deletes it. The data folder is never the home directory or a filesystem
   root.
4. Removes the staged files and `.previous`, then the data folder if chosen, and the executable last. Each
   item is reported `removed`, `kept`, `not found` or `failed`; exit 1 when any item failed.
5. Never touches other files in the binary's folder or any other tool's state.

## Verification

`apps/orvlet-cli/packages/cli/test/uninstall-command.row2095.test.ts`: refusal without a terminal, `--yes`
removal that keeps data and other tools, `--delete-data`, rerun reporting `not found`, interactive decline
and the default-keep data answer, non-standalone refusal, data-folder guards and light-command routing.
