# External agent commands in the composer (row 3096)

## Goal

While a task is bound to an external agent, the composer shows the commands that agent announced in
its current ACP `available_commands_update`. Non-dollar commands appear in the `/` menu under the
agent's own title. Names beginning with `$` are skills and appear in the `$` skill menu. Choosing a
command inserts its text into the draft; it never sends a prompt and never executes anything. The
list is scoped to the task's current binding and disappears as soon as the binding changes.

This projection is observational. It does not start a provider merely because the composer mounted,
does not create another task owner or accepted queue, and does not change lease, permission, tool
approval or prompt-admission ordering.

## Ownership and path

One owner and one path:

1. The ACP session is the only owner of the announced list. `AcpSessionState` keeps the latest
   validated commands for the connection's open session.
2. `AcpExternalAgent` exposes that list through the existing
   `ExternalAgentOptionDiscovery.subscribeSessionOptions` contract; no second polling loop or
   parallel discovery request is added.
3. The task runtime is the only projection owner. It subscribes to the current port's option
   notifications, fences them by binding identity and generation, and appends a
   `ExternalAgentCommandsChanged` session event (or carries the current list in
   `ExternalAgentChanged` when a binding or turn publishes the binding).
4. The v4 conversation projection validates the event and writes
   `config.externalAgent.commands`. The conversation snapshot is the only public composer path.
5. The composer reads the snapshot through existing hooks/props. `SlashCommandPlugin` renders the
   agent group in the `/` panel and inserts raw `/name` text; `MentionPlugin` merges `$` names into
   the existing skill group and inserts raw `$name` text. The UI keeps no accepted command cache.

The task-stream `available_commands_update` type is not the composer authority: the v4 composer
does not consume the legacy task stream, and that event has no binding generation to fence a stale
list. It may be derived from the same session event for legacy consumers, but it is never written
back into the composer.

## Event order and binding generation

The runtime increments `externalAgentBindingGeneration` every time it installs a task binding,
including a switch to another agent, a switch back to Orvlet, a same-agent-id replacement port and
a replaced session. The generation belongs to the binding, not to the ACP process.

- `ExternalAgentChanged` carries the binding identity, the generation and the commands known at
  that moment. Its projection replaces the whole `config.externalAgent` value, so a change of
  generation removes the previous generation's commands even when the agent id and title are
  unchanged.
- `ExternalAgentCommandsChanged` carries `agentId`, `title`, `bindingGeneration` and the complete
  current list. The projection accepts it only when the current config has the same agent id and
  generation. A late event from an earlier binding, including an A → B → A switch that returns to
  the same id, is ignored.
- A commands list is replaced, never merged. An empty list clears the menu.
- Turn settlement may republish `ExternalAgentChanged` with updated timestamps; it carries the same
  generation and the current commands, so it does not erase the list.
- Choosing the agent already carrying out the task with the same durable binding is a re-selection,
  not a replacement: the incoming equivalent port is closed and the existing process and session
  remain. A new port that names a different session/thread/server, title, integration or worktree
  is a replacement; it starts a new generation and clears the old list immediately. An explicit incoming working directory or worktree is compared by its durable directory/path, branch and base commit. A normal menu re-selection omits those identities and keeps the existing binding; absence is not interpreted as a new directory.

The runtime queues all command-bearing publications in one binding order, including ready and turn-settlement binding snapshots. A ready snapshot cannot bypass a queued setup clear or earlier live announcement. Binding snapshots read the current owner only when their publication reaches that queue. A listener callback captures the port and
generation it was registered with; before appending it re-checks that the runtime still owns the
same port and generation and has not shut down. A delayed callback from an old port cannot repopulate
the current task. The projection applies the same id/generation rule again, so an already-persisted
stale event is harmless.

## Startup, reconnect and failure bounds

- A cold start shows the task's last recorded announcement for its current binding when the event
  journal has one; it is not a live query and is replaced by the session's own snapshot when it
  opens. A binding with no recorded announcement shows none. The persisted binding entry itself is
  not a command snapshot.
- `session/new` and `session/load` clear the previous session snapshot before they start. Setup
  notifications are buffered for the duration of that request only; the buffer is applied only for
  the session id the agent actually returned (for `session/load`, the id being loaded). Notifications
  for another session are discarded, before and after setup. A late notification for a closed or
  replaced session never changes the list.
- Opening a session announces its own list; a reconnect replaces the previous process's list with
  the new session's announcement. An idle process stop leaves the binding unchanged, so its last
  announced list remains until a replacement session announces or the binding changes.
- A malformed update, duplicate command name, oversized command list or disconnected agent yields
  no commands rather than a guessed list. The adapter accepts at most 256 commands per update and
  drops overlong names/descriptions/hints. The setup buffer is capped; excess buffered state updates
  are ignored.
- Failures to persist or project a command event are logged without private content and never fail
  the running turn. A missing, invalid or disconnected projection shows no external commands; a
  previous binding's list is never shown.

## Compatibility

Existing workspace slash commands, app commands, local skills and subagent suggestions keep their
current order and behavior. External agent entries are additional groups/items; a command name that
collides with a local catalog entry is deduplicated (the agent entry is not used to execute local
logic). An external entry stays visible while the local skill catalog is loading or has failed,
because it does not depend on that catalog. Every entry is plain inserted text, not a local command,
skill file or subagent invocation. While bound, an external slash entry owns a colliding command name: the matching local/app menu entry is omitted, so default keyboard selection inserts the agent command instead of invoking the local action. Non-colliding local entries keep their order and behavior. No migration is needed for existing tasks.

## Verification

- ACP adapter: a fake agent that announces commands before the `session/new` result, an unrelated
  session, session/load replay and a later live update; only the real session's list is applied.
- Runtime: the real runtime with a fake external port proves projection, same-agent-id rebind
  invalidation, stale-callback rejection and clearing when switching to Orvlet.
- Projection: `ExternalAgentChanged`/`ExternalAgentCommandsChanged` generation fencing and snapshot
  validation.
- Mounted composer: the real `ChatPromptEditor`/`SlashCommandPlugin`/`MentionPlugin` prove the agent
  heading, `/` and `$` grouping, raw insertion without sending, and clearing when the binding
  changes.
- A real-app run with the root-owned fake ACP peer proves the complete public UI path end to end.
  Source or unit evidence alone is not the real-app proof.

## Failed publication cleanup

After a switch detaches the previous port and installs the next binding, closing the previous port is guaranteed even when appending the binding event fails. The append failure still propagates through existing switch failure handling; cleanup neither conceals that failure nor leaves the old process detached.
