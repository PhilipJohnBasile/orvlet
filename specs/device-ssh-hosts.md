# Simulator and emulator hosts over SSH (row 3165)

Settings → **Devices** lets the user add a macOS or Linux machine as a device host and use its iOS Simulators and
Android emulators in the device pane and on a paired phone, without installing anything on that machine.

## Hosts

A host is an alias (a host name or an `~/.ssh/config` alias), an optional user, optional port (default 22) and an
optional identity file. It is stored in `device-hosts.json` beside the other desktop settings (no secret in it). Adding
checks only that the values are well formed: the alias has no leading `-`, no whitespace and no control characters;
the identity file is an absolute path. **No password is ever asked for or stored**: every connection runs
`ssh -o BatchMode=yes`, so a host that needs a password or a passphrase fails with a plain message.

## Host keys

Connections use the system `ssh` with `StrictHostKeyChecking=yes` and Orvlet's own known-hosts store
(`<data root>/ssh/known_hosts`, the file `SshKnownHosts` already writes for remote workspaces) beside the user's
`~/.ssh/known_hosts`. A host with an unknown key is not connected: **Test connection** reports the key type and
fingerprint (`ssh-keyscan`) and offers **Trust this key**, which writes that exact key to Orvlet's store. A changed key
is refused with the conflicting fingerprint; there is no override.

## Test connection

It checks, without installing or changing anything: SSH reaches the host and the key is trusted; `uname -s` (macOS or
Linux); `node --version` (reported; not required by the checks below); on macOS `xcrun simctl help` and optional `idb`
for remote iOS Simulator input; on Linux or macOS `adb version` and `emulator -version` when present. Each line is
shown as found or missing, with the missing tool's name. The result is not cached beyond the dialog.

## Devices

For each reachable host, Main lists the host's devices: iOS Simulators from `xcrun simctl list devices -j` (macOS
hosts) and Android emulators and devices from `adb devices -l`. They appear in the device picker and the phone's device
list labelled **Name · host alias**, with an id of the form `ssh:<host id>:<platform>:<device id>` that is never used as
a path or shell text. A frame is one command on the host (`simctl io <udid> screenshot` to a temporary file that is read
and removed, or `adb exec-out screencap -p`) and arrives at the same capped rate as local devices. **Input** to an
Android device is `adb shell input` with bounded integer coordinates. On a remote macOS host, iOS Simulator input uses
optional `idb ui` (`tap`, `swipe`, `button HOME`) with bounded integer coordinates and validated UDID when `idb` is
already installed on the remote Mac; when `idb` is absent, the SSH iOS path stays view only (`simctl` has no input
command) and never installs anything on the remote host. Every command runs with a timeout and an output cap, and the
remote command line is built from validated ids only.

## Removing a host

Removing a host deletes its record, ends every open stream and command from that host, forgets nothing in the known-hosts
store (the key stays trusted for remote workspaces), and removes its devices from every picker at once.
