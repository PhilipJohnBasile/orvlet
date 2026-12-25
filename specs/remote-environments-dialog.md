# Remote environments dialog (row 2568)

The first step of the remote connection dialog lists the environments this window already knows:
SSH hosts from `~/.ssh/config`, WSL distributions reported by the platform, and tunnels — SSH hosts
reached through a `ProxyJump` route. Each row shows its connection state and opens that environment
so a session can be attached.

## What is listed

- **SSH.** Every alias in `SSHConfigAliasOption` without a `ProxyJump`, plus remote SSH workspaces
  this window opened before whose target is not already an alias. A row's title is the alias or
  `user@host[:port]`; an alias without a user name is still listed, and opening it fills the settings
  step so the user can type the missing field.
- **WSL.** Every distribution in `WSLDistro`, with its version, default mark and the platform's own
  state word. WSL exists only on Windows; on macOS the platform answers with an empty list and no WSL
  row is invented.
- **Tunnels.** SSH aliases whose `~/.ssh/config` entry has `ProxyJump` (not `none`), plus stored SSH
  workspaces whose target has one or more jump hosts. The detail line names the destination and the
  jump route. Hops resolve through the other aliases, exactly as the settings form does.
- Docker, Dev Container and local connections stay below the list as connection kinds; they are not
  saved environments in this row.

## Connection state

Each row shows one state, derived without probing the network:

| State | When |
| --- | --- |
| **Connected** | a remote session of this window is open for the same environment key (`buildRemoteEnvironmentKey`) |
| **Last attempt failed** | no live session, and the most recent stored attempt for that key failed (its error is in the detail line) |
| **Stopped** | a WSL distribution whose platform state is not `Running` and that has no live session |
| **Ready** | an alias or distribution that was never opened here, or a stored environment whose last attempt succeeded |

The counts at the top name how many rows are connected. A search field filters by name, detail or
kind; a query that matches nothing says so.

## Attaching

- A stored remote workspace opens with its exact stored target, so its folder, jump route and saved
  authentication choice are reused; a dropped connection reconnects the same environment.
- An SSH or tunnel alias opens with its host, port, user, key and jump route filled in the settings
  step, where the user confirms and connects. An alias with a user name also offers a complete
  target; the dialog uses it directly.
- A WSL distribution opens with its distro selected.
- The list is disabled while the dialog itself is connecting, so two attachments cannot start from
  one dialog.

## Verification

- `packages/ui/test/remoteEnvironments.row2568.test.ts`: grouping, tunnel detection through
  `ProxyJump`, state for connected/failed/stopped/ready, target construction, and the search filter.
- `tests/fixtures/remote-environments-real-app.row2568.mjs`: a real Electron window with a scratch
  `~/.ssh/config` (one SSH alias, one ProxyJump alias) and an unprivileged sshd: the dialog lists
  the SSH and Tunnel groups, connects to the SSH environment, then lists it as Connected with the
  stored workspace and attaches it again from the list.

## Environment limit (row 3030)

Settings → Remote control → **Remote environment limit** (`maxRemoteEnvironments`, a whole number from 1 to 1,000; empty or invalid means the default of **100**) is the user's own cap on linked remote machines. It is a local setting: there is no account, plan or entitlement, and an administrator can set the same key in the managed policy file to lock it.

**Why a local limit and not 3 free / 10 Pro / 100 Premier.** The hosted product caps machines by account tier. Orvlet is a local-first app with no accounts, subscriptions or entitlement service, and AGENTS.md forbids fabricating authentication or entitlements, so tiers cannot exist here. The near-equivalent keeps the behaviours of the row: a numeric cap on linked machines, enforced when a machine is added, never by disconnecting machines already linked, with phones and browsers not counted. The user chooses the number (default 100, the highest hosted tier) instead of an account choosing it. This is a deliberate near-equivalent (decided 2026-10-17: near-equivalents accepted), not the hosted entitlement.

- **What counts.** Distinct remote environments, by `buildRemoteEnvironmentKey`: those stored from earlier sessions plus those open now (SSH, WSL, container and tunnel environments). Phones and browsers paired for remote control are devices, not environments, and never count.
- **When it applies.** Only when a new machine is added from the connection dialog (a typed target or an alias that has no stored session). A machine that is already linked is always allowed, so lowering the cap never disconnects or locks out an existing machine. A refused attempt says how many machines are linked and how to raise the cap, in the dialog and as a toast; nothing is started.
- Logic: `evaluateRemoteEnvironmentLimit` (`@orvlet/shared`); test `packages/shared/test/remoteEnvironmentLimit.row3030.test.ts`.
