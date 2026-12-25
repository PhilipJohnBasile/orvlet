# Forked subagents

A subagent profile can ask to run as a **fork** of the task that starts it: the child's requests
begin with exactly what the parent's last agent step sent (its system prompt, its tool definitions
and its conversation), followed by the child's own messages. The child therefore reads the parent's
prompt cache instead of evaluating the whole prefix again, and it knows everything the parent knew
when it delegated.

This extends `specs/subagent-prompt-cache-sharing.md` (siblings) and `specs/agent-profiles.md`.

## Opt-in

- A profile's front matter `fork: true` makes it a fork profile (`AgentProfile.fork`). Profiles
  without the key are unchanged, and the Agent tool has no fork parameter.
- **The built-in `fork` agent type.** Besides `general-purpose` and `Explore`, every task offers a
  built-in profile named `fork` (`FORK_AGENT_TYPE`, `createBuiltInForkAgentProfile`): `fork: true`,
  `background: true`, every tool the ordinary subagent ceiling allows (`tools: ["*"]`), no prompt of
  its own and no model of its own. The model hands a side task to it with
  `Agent({ subagent_type: "fork", prompt, description })`: the child starts with the task's whole
  conversation and its prompt cache (sections 1 to 4), runs in the background, and its final message
  comes back to the parent as the ordinary background completion notification
  (`formatLocalAgentTaskNotification`). The child's working steps (its tool calls and results) stay
  in the child's own session and never enter the parent's conversation; only that final message
  does. The subagent role default model (Settings → Models → Roles) is not applied to it, because
  another model would make it start fresh; it always runs on the parent's model. A user, plugin or
  trusted project profile named `fork` replaces the built-in one, as for the other built-ins. The
  Agent tool's description says that this type, unlike the others, does not need a self-contained
  prompt.
- **User profiles** (`<storage root>/agents/*.md`) and plugin profiles, which the user installed,
  fork as written.
- **Project profiles** (`<project>/.orvlet/agents/*.md`) come with the repository, and `fork: true`
  there would let a repository decide that a child sees the whole task conversation. It is honored
  only in a folder the user explicitly trusted (folder trust, `specs/tool-approvals.md` "Folder
  trust"): that is the user's one confirmation per project, the same decision that allows project
  hooks and project stream rules. Like language servers (`specs/lsp.md`), it fails closed: an
  undecided folder, a host never migrated to folder trust and an unreadable trust file all mean
  no. The runtime reads it when a task's runtime starts
  (`RuntimeConfig.forkProjectProfilesAllowed`, set by `loadAgentCustomization`). In an untrusted or
  undecided folder the key is ignored: the child runs as an ordinary subagent and the runtime logs
  `subagent.fork.project_untrusted`.
- **No shadowing.** A project profile never replaces a user profile of the same `name`: the user
  profile wins, the project file is skipped, and the skip is a profile diagnostic
  (`agent_project_shadowed`, logged by `loadOrvletAgentProfiles` and returned with the other
  profile diagnostics). This applies to every profile, not only fork profiles
  (`specs/agent-profiles.md`).
- **Same model only.** The seed is sent only when the child runs on exactly the provider and model
  that sent the parent's request. A child whose profile, role default or launch names another model
  starts fresh as an ordinary subagent (its first message says so) and the runtime logs
  `subagent.fork.model_mismatch`: another model would get the task's whole conversation and would
  gain nothing from the parent's cache. The parent's prompt cache key therefore never goes to a
  different provider or model.
- A fork needs the parent request that made the Agent call (section 1). When there is none, the
  child runs as an ordinary subagent and its first message says so.

## 1. The history seed (hidden)

- **Capture.** Each agent step of a task's own main session (`runModelTextRequest`, operation
  `agent_step`) keeps the request it sends (messages, tools, provider and model) in memory on the
  runtime (`forkStepSnapshot`), together with the ids of the tool calls that request produced,
  recorded as each call arrives in the stream and before it can start. The provider-reported input
  tokens of that request are added when the step finishes. The next step replaces the snapshot, and
  it is cleared when the turn ends. Nothing is written anywhere.
- **Seed.** When a fork profile launches from an Agent call, the runtime takes the snapshot whose
  tool call ids include that call (`parentToolCallId`): the child starts from exactly the request
  that made the call, however long the launch waits (approvals, isolation). It gives the snapshot to
  the child as `forkPrefix`. Every agent step of the child is sent as the snapshot's messages
  followed by the child's own messages (`applyForkPrefix`, `runtime/fork-prefix.ts`).
- **Hidden.** The seed exists only in the requests: it is not written to the child's session, not an
  event, not a fork (`SessionForked` is not emitted). The child's transcript, the sidebar, the
  checkpoint tree and the branch tree show only the child's own conversation, as for any subagent.
  A child revived later from its stored transcript (roster Revive, SendMessage) resumes without the
  seed.
- **Private rows.** The snapshot is what the parent sent to its model, so private `!!` commands and
  their output (`specs/composer-context-references.md`), which never reach a model, are never in it.
- **Media.** The seed goes through the same input-format projection as the child's own messages
  (`projectMessagesForInputFormat` with the child model's effective input format). With the same
  model this changes nothing, except that a model this child saw reject images is sent text notes
  instead of the seed's images (`specs/provider-neutral-models.md` "Images a model rejects").

## 2. The system prompt (byte-identical)

- A fork child's requests begin with the parent's leading system messages exactly as the parent
  sent them (same text, same order, same cache markers). The child does not rebuild them: the
  parent's rendered system prompt passes through inside the snapshot.
- The child's own leading system messages (its profile prompt and subagent notes) are not dropped:
  they follow the parent's conversation as one user message that starts with
  `FORK_INSTRUCTIONS_HEADER` ("You are now a forked subagent of the conversation above..."), then
  the child's task. System messages the child's loop adds later in its conversation stay where they
  are.
- Consequence: the child's instructions are a user message rather than a system message. That is
  the cost of a byte-identical prefix; a profile that needs its instructions as system text should
  not be a fork profile.

## 3. The tool list (parity for the cache, not for running)

- A fork child's requests carry the parent's tool definitions exactly as the parent sent them (same
  names, descriptions, schemas and order), because the tool list is part of the cached prefix.
- **The child's own tools stay.** Tools the child has and the parent's list lacks (the coordinator
  reply tool `RespondToCoordinator`, tools of the profile's own `mcpServers`, tools the child's
  ToolSearch loads later) follow the parent's list, in the child's order. They are recomputed each
  step, so a tool loaded later is appended the same way; the parent's part never changes.
- **What can run is unchanged.** The offered-tools gate (`specs/tool-approvals.md` "Only offered
  tools run") takes its set from the child's own tool list, computed per step by the turn loop
  (`resolveOfferedToolNames` in `runtime/methods/turn-loop.ts`) before the request is rewritten.
  The child's ceiling is the ordinary subagent ceiling: `Agent`, `TeamDispatch`, `ListAgents`, the
  advisor and every other tool a subagent is not given stay out of that set. A child call of such a
  tool is refused in the tool executor before hooks, permission checks, approvals and the handler:
  a tool the child's registry does not hold at all (`Agent`, `TeamDispatch`, and tools outside the
  profile's `tools` allowlist: subagents are built without them) fails the lookup with "Tool not
  found: X" (`tool.call.not_found`); a registered tool outside the child's offered set fails the
  gate with "Tool X is not available in this session." (`tool.call.not_offered`). Nothing runs and
  nothing is asked.
- **The trade-off.** For fork children only, the list the model sees is larger than the list that
  can run; everywhere else they stay equal. The gate is not weakened (every call it refused before
  is still refused, and nothing new can run); the cost is that the model can waste a step naming a
  tool it cannot use. To keep that rare, the child's instructions message (section 2) ends with the
  names of the listed tools it cannot use: "These tools are listed above but are not available to
  you: ...". That line comes after the shared prefix, so it does not affect the cache.
- Approvals, the secret guard, the sandbox, plan mode and read-only profile enforcement apply to the
  child's calls exactly as for any subagent.

## 4. The prompt cache key

- On a provider whose runtime takes a key that names a cache partition (`promptCacheKeyMode:
  "prompt_cache_key"`, `specs/provider-neutral-models.md` "Prompt cache keys"), a fork child's agent
  steps and compactions carry the **parent's** key: the fork's family scope is the parent's prompt
  cache scope (`promptCacheScopeFor(parent session, parent cache generation)`, captured when the
  fork launches), and the family key is derived from it exactly as the parent's session key is. The
  child's first request therefore carries the same key and the same prefix as the parent's last.
- On a provider whose key picks a slot or a session (`llama-cpp-slot`, `mtplx-session-header`) the
  child keeps its own session key, as every subagent does (`selectPromptCacheKey` uses a family key
  only for `prompt_cache_key`). Sharing the parent's slot would make the child and the parent wait
  for, and overwrite, one another's slot state.
- Other purposes (titles, memory extraction) keep their own keys, as for every session. Providers
  without a key mode send no key.
- This replaces the sibling family key (`<parent>\u0000subagent\u0000<agent type>`) for fork
  children only; ordinary subagents keep it.
- A `/reset-cache` of the parent after the fork does not change a running child's key.

## 5. The context window

- The seed counts toward the child's context, but the child's compaction only ever compacts the
  child's own messages. Before each agent step of a fork child the runtime counts the request as the
  rest of the runtime counts real requests:
  - after the child's first step, the child's own provider-reported usage plus an estimate of what
    was added since (`estimateCurrentModelInputTokens`); that usage already includes the seed;
  - before it, the seed's size plus the child's own messages (`estimateMessageTokens`) and its extra
    tools (`estimateToolSchemaTokens`). The seed's size is the provider-reported input tokens of the
    parent's request when the parent's step has reported them, otherwise the same estimators over
    the seed's messages and tools.
- When the count exceeds 85% of the model's context window (`FORK_PREFIX_MAX_WINDOW_SHARE`), the
  child drops the seed for that step and every later one: requests go out as an ordinary subagent's
  would, and the runtime logs `subagent.fork.prefix_dropped`. The child keeps its own conversation;
  the cache benefit is lost, a context-overflow failure is avoided.
- The child's first-step output limit (`resolveModelStepMaxOutputTokens`) counts the seed in its
  input estimate, so the output budget leaves room for the parent's conversation.

## 6. Model-inheriting children (known limits)

- A subagent that inherits its parent's model wraps the parent's already-layered model. The
  runtime layer of the runtime making the call wins for the cache scopes (section 4 and
  `specs/subagent-prompt-cache-sharing.md`) and for `requestTokenConfidence`: a child never asks for
  token log-probabilities because its parent's task routing does
  (`specs/confidence-aware-handoff.md`).
- The privacy filter layer is not changed: a model-inheriting child's calls keep the parent's
  privacy filter scope, which is the task's mapping a child joins anyway (`specs/privacy-filter.md`),
  and their redaction counts are reported to the parent's runtime. Not addressed in this change.

## Verification

- `tests/fork-prefix.test.ts`: the pure request rewrite (the parent's tools first, the child's extra
  tools after them), the key selection (the parent's key for `prompt_cache_key`, the child's own for
  `llama-cpp-slot`, `mtplx-session-header` and no mode), the seed count (reported tokens preferred,
  the runtime's estimators otherwise), media projection of the seed, and the runtime layer keeping
  the caller's cache scopes and token-confidence setting.
- `apps/orvlet-cli/packages/bootstrap/test/v4-forked-subagent.test.ts`: the real protocol agent and a
  scripted OpenAI-compatible model on 127.0.0.1, with a user profile (or a project profile in a
  trusted folder):
  - a task with a private `!!` command starts a fork profile; the child's first request starts with
    the parent's last request's conversation; reviving the ended child sends no seed; the parent's
    checkpoint tree lists no fork; no request contains the private command;
  - the child's leading system messages are byte-identical to the parent's and its own instructions
    follow as one user message;
  - the child's tool definitions start with the parent's, byte for byte, and the child's own
    `RespondToCoordinator`-style extra tools follow; it is told which listed tools it cannot use;
    its `Agent` call is refused and starts no nested subagent; a tool outside the profile's `tools`
    allowlist is listed but refused and writes nothing;
  - on a `prompt_cache_key` provider the child's first request carries the parent's
    `prompt_cache_key` and starts with every message of the parent's last request, byte for byte;
  - on a `llama-cpp-slot` provider each `id_slot` is the slot of that session's own key
    (`llamaCppSlotForKey` of the session's derived key), for the fork child and for an ordinary
    child;
  - a fork profile naming another model sends the child no parent message and not the parent's key;
  - a project fork profile in an untrusted folder is an ordinary subagent; in a trusted folder it
    forks; a project profile with a user profile's name is skipped and the user profile runs;
  - with windows of 64k (65,536, the smallest known window that may use Full), 96k and 128k tokens
    and a full prompt profile, a parent request at about 55% of the window (asserted between 50% and
    60%) is still seeded, and the padded request keeps the full tool set; the unpadded Full request
    itself must fit under 55% of the window for this to be measurable (2026-10-24: 132,318 serialized
    characters, about 33,080 tokens, after the specialised built-in families were deferred behind
    ToolSearch; 235,310 before);
  - a profile without `fork: true` gets no parent conversation.
- `apps/orvlet-cli/packages/bootstrap/test/v4-builtin-fork-subagent.row1755.test.ts`: the real
  protocol agent and a scripted model, with no profile file: the parent's Agent call with
  `subagent_type: "fork"` launches in the background (the tool result says so), the child's first
  request starts with the parent's conversation and carries the parent's `prompt_cache_key`, the
  child runs a Bash step, and the parent's next request carries the child's final message in the
  completion notification but none of the child's tool calls or their output.
- Not exercised: an MTPLX server (its key travels in a header the scripted server does not record;
  the selection is the same function as for llama.cpp), a real provider's cache hit rate, and the
  desktop app (a fork profile is an ordinary agent file; no UI changed).
