# Linux browser host setup (row 3058)

`orvlet browser setup` (code: `apps/orvlet-cli/packages/adapters/src/browser/linux-host-setup.ts`) fixes a Linux host whose
managed-Chrome sandbox is blocked or that lacks Chrome's shared libraries or fonts.

- **Detects** the sandbox switches (`apparmor_restrict_unprivileged_userns=1`, `unprivileged_userns_clone=0`,
  `max_user_namespaces=0`), missing Debian packages (`dpkg -s`) and a stale AppArmor profile.
- **Surfaces**: when the managed browser fails to launch on Linux, the error ends with the problems and the exact
  command, built from how this process was started (`<node> <script> browser setup`, prefixed with `sudo` only when the
  user is not root and sudo exists). `orvlet browser setup` itself prints the same command when it lacks the right.
- **Applies** (root only): writes `/etc/apparmor.d/orvlet-chrome` (allows `userns` for the managed Chrome binaries) and
  loads it with `apparmor_parser -r` when available; `apt-get install --no-install-recommends` of the missing packages
  and fonts; `fc-cache -f`. Four libraries were renamed with a `t64` suffix in the 64-bit time transition
  (`libasound2`, `libatk1.0-0`, `libatk-bridge2.0-0`, `libcups2`). Either name counts as installed. On Ubuntu 24.04 and
  later the old name is only a virtual package that `apt-get install` refuses ("has no installation candidate"), which
  fails the whole install. So after `apt-get update` each of these is installed under the first name that
  `apt-cache policy` gives a candidate version: the old name first (Debian 12), then the `t64` name. Commands run with
`LC_ALL=C` so the `Candidate:` line is not translated. A name with no
  candidate under either spelling is passed unchanged, so apt reports it. Packages already present and an identical profile are left alone, so running again changes
  nothing ("nothing to do"). Without root it changes nothing and prints what it would do (exit 1 when work is needed).
- **Never implicit**: nothing installs unless this command is run. Kernel sysctls are reported, never changed.

## Verification

`apps/orvlet-cli/packages/adapters/test/linux-host-setup.row3058.test.ts` (planner, command, messages) and
`tests/fixtures/linux-browser-setup-container.row3058.mjs`: the real code in a bare `node:22-bookworm-slim` container
(no fonts): a normal user got a report and no change; root installed 17 packages (fonts 0 → 23) and wrote the profile;
a second run did nothing. The same test file covers the `t64` choice with a fake `apt-cache` (Ubuntu 26.04 and Debian 12
answers).

Live on WSL2 Ubuntu 26.04 (2026-12-11, kernel 6.6 with AppArmor off): before the `t64` fix the root run failed with
`E: Package 'libasound2' has no installation candidate` and installed nothing. The run after the fix is recorded in
`docs/parity-workstreams/receipts/3058-linux-browser-host-setup-20261211-win/`. Not run: a host with AppArmor enabled
loading the profile and a Chrome launching under it afterwards (WSL2 kernels ship with AppArmor off).
