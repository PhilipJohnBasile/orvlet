# Touch ID for SSH keys

## Goal

Every SSH signature made **through Orvlet's gating agent** needs Touch ID. The protection covers only
clients pointed at the gate (`IdentityAgent` in `~/.ssh/config`, or `SSH_AUTH_SOCK`), and the
commands Orvlet itself starts while the gate is on (below). The user's original agent socket keeps
working: any process of the same macOS user that uses it directly signs without Touch ID. To protect
a key fully, keep it only in an agent that no client uses directly (for example a separate
`ssh-agent -a <path>` whose path only Orvlet's gate knows). Orvlet does this as a **gating SSH agent**: it never holds, reads or stores a private key.
The keys stay in the user's own agent (the macOS `ssh-agent` started by launchd, or any agent the
user runs); Orvlet stands in front of it and asks for Touch ID before it passes a signature request
on.

Secure Enclave keys (generated inside the enclave and never exportable) are a separate part of the
same Settings group with their own agent socket (specs/ssh-agent-secure-enclave-v153-row-1155.md).
This gate does not front them: they need Touch ID for every signature by themselves. A third-party
Secure Enclave agent (Secretive and similar) still works with Orvlet as any upstream agent does.

## Setting

Settings → Privacy & network → **Touch ID for SSH keys** (desktop, macOS; off by default). The
switch can be turned on only while Touch ID can prompt on this Mac; once on, it can always be turned
off. Turning it on starts the gating agent; turning it off closes it. The row says which
clients are protected (the paragraph above), that the change applies to windows opened afterwards
and what turning it off does to windows opened while it was on (below), and shows the socket path
and the lines to use it
(Orvlet never edits `~/.ssh/config`, Git configuration or shell files):

```
Host *
  IdentityAgent ~/.orvlet/v2/run/ssh-agent/agent.sock
```

or `export SSH_AUTH_SOCK=~/.orvlet/v2/run/ssh-agent/agent.sock`. SSH commit signing
(`gpg.format ssh`) runs `ssh-keygen -Y sign`, which uses `SSH_AUTH_SOCK`: export it in the shell,
or set `gpg.ssh.program` to a wrapper that sets it. While the setting is off and Touch ID cannot
prompt (no sensor, no enrolled finger, or Touch ID locked after failed attempts), the row says
"Touch ID is not available on this Mac right now." and the switch is disabled.

**Which keys need Touch ID** (`sshTouchIdAgentKeyScope`, `sshTouchIdAgentKeys`). **Every key**
(the default, `all`) asks for Touch ID before every signature through the gate. **Only the keys I
choose** (`selected`) asks only for the listed keys; Settings lists the keys of the upstream agent
(public key fingerprint `SHA256:…`, type and comment, read with `REQUEST_IDENTITIES`, which signs
nothing and shows no prompt) with a check box each. A key that is not listed is an ordinary key: the
gate passes its signatures to the upstream agent without Touch ID, exactly as the upstream agent
would sign them for any program of the user. The list holds fingerprints only (at most 64), never
key material; a listed fingerprint that the agent no longer holds is kept and shown as missing. A
change applies to the next signature, without restarting the gate.

**Touch ID unavailable or locked.** The gate keeps running whenever the setting is on, even if Touch
ID cannot prompt when Orvlet starts or stops being able to prompt later (the sensor's keyboard is
disconnected, the enrolled fingers are removed, or Touch ID is locked after too many failed
attempts). Every signature of a key that needs Touch ID then fails at once with `FAILURE`, without a
prompt and without asking the upstream agent; ordinary keys keep signing. Orvlet checks
`canPromptTouchID` before each prompt and again after a failed one: a failure while Touch ID can no
longer prompt is recorded as `unavailable` (the lockout case), any other failure as `declined`. The
row then says "Touch ID is not available on this Mac right now, so signatures with keys that need it
fail. Unlock Touch ID with your Mac password (for example, lock the screen and log in again), then
try again." Starting the gate is never skipped because Touch ID is momentarily unavailable: that
would leave Orvlet's own commands on the ungated agent for the whole run.

**Orvlet's own commands.** While the gate runs, Main exports `ORVLET_SSH_AUTH_SOCK_GATE=<socket>` to
the processes it starts afterwards; the agent's command environment
(`packages/services/src/runtime-tools/runtimeCommandEnv.ts`), external agents
(`buildExternalAgentEnv`) and the ACP sessions of `orvlet serve`/`agent run`/`migrate`
(`serve/acp-launch.ts`) then set `SSH_AUTH_SOCK` to the gate. Processes started before the gate
was turned on keep their environment until they are started again.

Each window's Local Host gets its environment when it starts, not when Main loads: Main prepares
the login-shell environment early (for the first window, at load), but the gate is applied to it
only at the moment the Host is spawned (`finalizeRuntimeProcessEnvPatch` in
`desktopWindowStartup.ts`, with `applySshAuthSockGate` from `@orvlet/shared`). The Host of a window
first waits (at most 3 s) until the gate has finished starting or stopping for the saved setting,
then takes the current state: gate on → `SSH_AUTH_SOCK` is the gate; gate off → a prepared value
that points at the gate is replaced by Main's own `SSH_AUTH_SOCK` (or removed). So the first window
opened at launch with the setting on uses the gate, like every later window.

Turning the setting on or off applies to **windows opened afterwards** (their Local Host and the
commands, agents and sessions it starts). Windows already open keep the agent they started with
until they are closed and opened again; after turning the gate off, a window opened while it was
on points at a closed socket, so its SSH signatures fail ("Could not open a connection to your
authentication agent") until that window is reopened. Settings says this next to the switch.

## Ownership

Main owns the gating agent (`packages/desktop/src/main/sshTouchIdAgent.ts`): one per app, like the
remote control listener. The upstream agent is the `SSH_AUTH_SOCK` Main inherited at start
(launchd's agent on macOS). An upstream path that is the gating socket itself is refused (no loop).
The socket lives in a folder of this user with mode 0700, the socket is 0600, and a stale socket of
this user is replaced; anything else at the path is refused and left alone.

**Gate restart.** Closing the gate (turning the setting off, quitting, or a restart of Main) aborts
every connection: a signature still waiting for Touch ID is answered by the closed connection, never
forwarded, and a prompt that finishes later is ignored. Starting the gate again on the same path
works without a manual cleanup: a socket left behind by a gate that crashed or was killed no longer
answers and is replaced, while a socket that still answers (another gate) is refused. Clients
reconnect per connection, so a restarted gate serves the next `ssh` at once. While the gate is down,
clients pointed at it cannot sign through it (fail closed); the upstream agent and key files are
unaffected.

## Protocol (draft-miller-ssh-agent)

Every message is a 4-byte length and a type byte. At most 256 KiB per message; a longer one closes
the connection.

| Request | What the gating agent does |
| --- | --- |
| `REQUEST_IDENTITIES` (11) | Forwards to the upstream agent and returns its answer unchanged (and remembers each key's comment for the prompt). |
| `SIGN_REQUEST` (13) | A key that needs Touch ID (every key, or a listed one): asks for Touch ID first: "Orvlet: sign with the SSH key <comment> (<SHA256 fingerprint>)". Approved → forwards and returns the upstream answer. Declined, failed, unavailable or timed out (60 s) → `FAILURE` (5); the upstream agent is not asked. An ordinary key (scope `selected`, not listed) → forwarded without a prompt. |
| `EXTENSION` (27) `session-bind@openssh.com` | Forwarded (OpenSSH binds the connection's host key; no signature). Other extensions → `FAILURE`. |
| `ADD_IDENTITY`, `ADD_ID_CONSTRAINED`, `REMOVE_IDENTITY`, `REMOVE_ALL_IDENTITIES`, `ADD_SMARTCARD_KEY…`, `LOCK`, `UNLOCK`, anything else | `FAILURE`: keys are managed on the upstream agent with `ssh-add`, never through the gate. |

- **One upstream connection per client connection.** The gate opens one connection to the upstream
  agent for each client connection and sends all of that client's forwarded requests over it, in
  order, closing it with the client. OpenSSH's `session-bind@openssh.com` therefore binds the same
  upstream connection that later signs, so destination-constrained keys (`ssh-add -h`) keep their
  constraints.
- One Touch ID prompt at a time; requests from other connections wait their turn (in arrival order),
  at most 8 waiting: a further sign request is answered `FAILURE` at once. There is no "remember for a
  while": every signature asks.
- A sign request's approval deadline is cleared when approval succeeds, is declined, the client
  disconnects, or the agent shuts down. A request canceled by disconnect or shutdown is never
  forwarded to the upstream agent; if its system prompt finishes later, that result is ignored.
- Each connection has at most 16 requests received and not yet answered (answers go back in request
  order). A client that pipelines more closes its own connection: the gate destroys it without
  reading further, so one connection cannot queue unbounded work or memory.
- The prompt names the key. It cannot name the requesting program: Node gives no peer credentials for
  Unix sockets, and Orvlet does not guess from process lists.
- The prompt is Electron's `systemPreferences.promptTouchID`, which is Apple's LocalAuthentication
  (`LAContext.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics)`); it is shown only when a
  program asks the gating agent to sign, never by Orvlet on its own.
- Nothing is logged but the fingerprint, the outcome (`approved`, `declined`, `unavailable`,
  `timed out`, `cancelled`, or `ordinary key` for a pass-through) and the time.

## Verification

`tests/ssh-touch-id-agent.test.ts` also covers one upstream connection per client connection (a
fake upstream counts connections and sees `session-bind` and the signature on the same one), the
waiting-request cap, the per-connection cap (a client that pipelines 17 requests while the first
waits for Touch ID is disconnected), the `SSH_AUTH_SOCK` mapping of the three launch paths, and
`applySshAuthSockGate` (gate on, gate off with a prepared gate value, gate off with the user's own
agent). `tests/desktop-window-startup-env.test.ts` shows a window's Host environment finalized when
the Host spawns (a gate started after the environment was prepared is used; one stopped is not). A destination
constraint (`ssh-add -h`) needs a real `ssh` connection to a host to exercise, which the test does not
run. Main part: the gating agent with a fake Touch ID gate in front of a real
OpenSSH `ssh-agent` started on a scratch socket with a scratch key (scratch `HOME`, never the
user's `~/.ssh` or agent): `ssh-add -l` lists the key through the gate without a prompt;
`ssh-keygen -Y sign` through the gate asks the gate once with the key's comment and fingerprint and
produces a signature `ssh-keygen -Y check-novalidate` accepts; a declined gate makes the signing
fail and the upstream agent is never asked to sign; `ssh-add` of another key through the gate is
refused; an oversized message closes the connection; the socket and folder modes; a loop to itself is
refused.

`tests/ssh-touch-id-agent-sshd-1316.test.ts` runs real SSH public-key authentication: OpenSSH `ssh`
with a scratch key, through the gating agent, to a real scratch `ssh-agent`, against an unprivileged
OpenSSH `sshd` listening on `127.0.0.1` at a random port with a scratch host key, a scratch
`AuthorizedKeysFile`, `UsePAM no` and `ForceCommand internal-sftp` (no user shell runs). The client
uses `-F /dev/null` and explicit scratch known-hosts and identity files, so the user's `~/.ssh` is
never read. A counting proxy between the gate and the agent records every forwarded
`SIGN_REQUEST`. It shows: an approved key authenticates; declined, unavailable (lockout) and
timed-out gates fail authentication with no signature forwarded; with scope `selected` an ordinary
key authenticates through the gate without the gate being asked while a listed key fails; a gate
closed while a signature waits fails that connection without forwarding, and a gate restarted on the
same path (including over the stale socket of a killed gate process) authenticates again. The Touch
ID decisions there come from a fake gate; `tests/ssh-touch-id-agent-policy-1316.test.ts` covers the
Main policy with a fake Touch ID port (unavailable at start still starts the gate, lockout after a
failed prompt is `unavailable`, no prompt while unavailable, key listing, scope changes).

Owner check (not run: it shows a Touch ID prompt): turn the setting on in the packaged app, set
`IdentityAgent`, run `ssh -T git@github.com`, and confirm the Touch ID sheet appears, an approval
signs and a decline fails the connection; with **Only the keys I choose**, confirm an unlisted key
signs without a prompt.
