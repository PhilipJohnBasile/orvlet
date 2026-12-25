# Storage maintenance (ledger row 3174)

`orvlet doctor --storage [--fix|--dry-run]` reports each local SQLite database under the data root
(`ORVLET_STORAGE_DIR`, default `~/.orvlet`, depth 3, no symlinks, no `node_modules`, `worktrees`,
`models`, `attachments`) with its size, write-ahead-log size and reclaimable bytes (`freelist_count` times
`page_size`). Without a flag nothing changes.

Compaction (`packages/shared/src/storage-maintenance.ts`, `compactDatabase`) works through a temporary copy:
1. Refused when the volume has less free space than the database, its log and a 64 MiB margin.
1a. Refused, before anything is opened or copied, when any process holds the database, its `-wal` or its `-shm`
   open. On POSIX (`darwin`/`linux`), `openHolders` runs `lsof` (used by the CLI and the app alike; it catches an
   idle WAL reader, which `BEGIN EXCLUSIVE` does not), naming the process id and command when known; if `lsof`
   cannot run the run is refused. On Windows (`win32`), `lsof` is absent and OS mandatory file locking prevents
   renaming an open database or sidecar; `compactDatabase` snapshots the database size and `mtimeMs`, closes its
   own handle before renaming the original aside, refuses on `EBUSY`/`EPERM` (leaving the original untouched), and
   rolls back and refuses if the rolled-aside file changed during the close-to-rename window. A file another
   process has open is never swapped.
2. `VACUUM INTO` a temporary file next to the database; then `BEGIN EXCLUSIVE` on the original as a second
   guard. If another connection holds it the run is refused ("open in another process"). If `PRAGMA data_version` moved during
   the copy the run is refused (nothing replaced).
3. The copy must pass `PRAGMA integrity_check`. The original and its `-wal`/`-shm` are renamed aside, the copy
   takes its place, and it must open. On any failure after the swap the original is renamed back.
4. Only this run's own rollback copy is removed, after the new database opened. Backups from earlier runs and
   any `*.bak`/`*.pre-compact-*` file are never selected or deleted.
Each database prints its outcome: `nothing-to-reclaim`, `would-compact`, `compacted`, `refused` or `failed`.

## Settings > Data & storage > Databases
The same module backs a Databases card (`StorageMaintenanceSetting.tsx`) through two task-output service methods
(`listStorageDatabases`, read-only; `compactStorageDatabase`). The Host's own databases are open in the app process,
so the shared check also refuses them in the app and points to `orvlet doctor --storage --fix` with the app quit. Only paths listed by the report can be compacted.
