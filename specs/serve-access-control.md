# Users, groups and permissions for `orvlet serve` (local SQLite)

## Goal

Several people (or several scripts acting for different people) share one `orvlet serve` on a Mac,
through SSH tunnels or local accounts' clients. Device roles (`view` < `start` < `admin`,
`specs/headless-server.md`) say what one token may do; they do not say *who* holds it or *where* that
person may work. This adds local users with the roles `admin`, `user` and `pending`, groups, and
granular feature and resource permissions granted to groups, stored in a local SQLite database.
Compared with Open WebUI's roles and groups (admin/user/pending, groups with feature and resource
permissions, SQLite by default); no code was copied.

Nothing here is an account with a vendor: users exist only in this database on this Mac.

## Storage and ownership

- `~/.orvlet/cli/serve/access.db` (the serve state folder, mode 0700; the file 0600), SQLite through
  `node:sqlite`, rollback journal (no WAL, so the file changes on every write), `PRAGMA user_version`
  1. Written only by `serve/access-store.ts`, and only by the `orvlet serve users|groups|devices
  link|unlink` commands, each change one `BEGIN IMMEDIATE` transaction. The same module owns the
  private, empty `access.db.required` marker (0600). It creates the marker atomically before making a
  new database and when it reads an existing pre-marker database, before returning any policy
  snapshot. This additive marker does not change the SQLite schema or rewrite user data. The server
  reads the database and marker, re-reading when the database's modification time, size or inode
  changes (the same rule as `devices.json`), so a change applies to the next request without a
  restart. Tests of the running server go through HTTP; the socket API uses the same dispatcher
  (`runs.subscribe` reads the run through `runs.get` first, so the same checks apply).
- Tables: `users(id, name UNIQUE, role CHECK IN ('admin','user','pending'), created_at)`,
  `groups(id, name UNIQUE, created_at)`, `group_members(group_id, user_id)`,
  `group_permissions(group_id, permission)`, `device_users(device_id PRIMARY KEY, user_id)`. Names are
  1–64 characters of letters, digits, `.`, `_`, `-`. Removing a user removes its memberships and
  device links; removing a group removes its members and permissions.
- A database that cannot be read or has another `user_version` makes every authenticated API call
  fail with 503 ("The access database cannot be read."), never an allow: which devices are linked is
  recorded in the database itself. Once `access.db.required` exists, a missing database or a
  filesystem error checking either file fails closed with 503, including after a server restart. A
  valid database restored from backup is read on the next request and its existing user links and
  groups resume applying; an invalid restored database remains unavailable. Migration of an
  existing database creates the marker before its snapshot can authorize a request. Only a database
  that has never been created and has no marker leaves devices governed by device roles alone.

## Permissions

Feature permissions:

| Permission | Allows |
| --- | --- |
| `agents.view` | `GET /agents` |
| `runs.view` | list runs, read a run and its events, subscribe |
| `runs.start` | start runs |
| `runs.control` | message, answer approvals of, cancel and close runs the device holds a grant for |
| `sidecars.view` | list sidecars and read their logs |

Resource permissions (each a prefix and a value):

| Permission | Meaning |
| --- | --- |
| `workspace:<absolute folder>` | Runs may start in this folder or inside it (after `realpath`), and runs there are visible. |
| `agent:<id>` | This agent may be started (`default`, `reviewer`, `planner`, `orchestrator`, `dot`, `dot-research`, `custom:<name>`). |
| `mode:<build\|edit\|plan>` | This mode may be requested. |

Unknown permissions are refused when granted. Restarting sidecars and obtaining a grant for another
device's run stay administrator actions.

## Decision

For every API call the device token is authenticated exactly as before. Then:

1. **Device not linked to a user** (every device created before this feature, the Owner, sidecar and
   routine devices): the device role decides, unchanged.
2. **Linked device** — both must allow:
   - the device role, as before (a `view` device linked to an admin user still cannot start runs);
   - the user:
     - `pending`: nothing. Every call fails with 403 "This user is waiting for an administrator's
       approval."
     - `admin`: everything the device role allows.
     - `user`: the union of the permissions of the user's groups. A method needs its feature
       permission. Starting a run also needs a `workspace:` permission covering the resolved `cwd`
       (no workspace permission means no folder), an `agent:` permission for the agent when any
       `agent:` permission is granted to the user (none means every agent, except the server owner's
       bot: `dot` and `dot-research` always need their own `agent:dot` / `agent:dot-research`
       permission, because the bot carries its owner's goals and preferences; `specs/headless-server.md`,
       "The bot on an always-on host"), and a `mode:` permission
       for the mode when any is granted (none means every mode the server allows). Reading a run
       (get, events, subscribe) needs a `workspace:` permission covering the run's folder, and the run
       list shows only those runs. Changing a run (message, approval, cancel, close) needs
       `runs.control` **and** a `workspace:` permission covering the run's folder, checked on every
       call, so a grant issued before a permission was revoked stops working. An open event
       stream (the `text/event-stream` of `GET /v1/runs/{id}/events` and a socket `runs.subscribe`)
       is checked again every second while it is open, with the same rule as `runs.get` (role,
       `runs.view` and the run's folder); when the check fails (a permission revoked, the user set
       to pending, the device linked to another user, the database unreadable) the stream ends:
       the SSE stream sends `event: error` with the refusal and closes, and the socket sends
       `run.unsubscribed { runId, error }` and drops the subscription. No event is sent after a
       failed check. A refusal names the missing permission, for example "Your groups
       do not allow runs.start." or "Your groups do not allow runs in /Users/me/other."
3. The server's own `--workspace` limit still applies to every run.

The Owner device can never be linked, so the local owner cannot lock themselves out.

## Commands

```text
orvlet serve users list
orvlet serve users add <name> [--role admin|user|pending]     (default pending)
orvlet serve users set-role <name> admin|user|pending
orvlet serve users remove <name>
orvlet serve groups list
orvlet serve groups add <name> | remove <name>
orvlet serve groups grant <group> <permission> | revoke <group> <permission>
orvlet serve groups add-member <group> <user> | remove-member <group> <user>
orvlet serve devices link <device id|name> <user> | unlink <device id|name>
```

`orvlet serve devices list` shows each device's user; it only reads `access.db` and never creates it. Like device management, these are CLI-only:
the API has no route that changes users, groups or permissions.

## Verification

`tests/serve-access-control.test.ts`: the store (tables, names, unknown
permissions refused, cascades on removal, file mode 0600, `user_version`), and a real `orvlet serve`
with scratch state over HTTP on 127.0.0.1: an unlinked device keeps its role; a pending user is
refused; a user without `runs.start` is refused; a user whose group grants `runs.start` and one
workspace starts a run there (against a scripted local model) but not in another folder of the
server; a mode not granted is refused; the run list is filtered by workspace; the device role still
caps a linked admin; linking the Owner is refused; a change to the database applies without a
restart; an open event stream of a run ends with an error event within seconds of revoking the
workspace permission.
