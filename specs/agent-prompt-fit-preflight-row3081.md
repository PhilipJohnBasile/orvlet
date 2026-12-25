# Agent prompt-fit preflight (row 3081)

Status: built 2026-11-05 (row 3081); see "Built" below. Intake from Nearloop 3.3 (formerly Kapitsa Library), checked 2026-11-03 against
the upstream README and the v3.3 release notes. Nearloop itself was not downloaded or run.

## Behavior

Before Settings → Coding agents launches an installed external agent (Claude Code, OpenCode, Codex
CLI, Pi) against a local model, Orvlet shows how much of the loaded model's usable context that
agent's startup prompt (instructions plus tool definitions) takes:

- Each agent row shows its measured or estimated startup-prompt tokens beside the loaded model's
  usable context, with a tight-fit warning before the user launches.
- When the prompt cannot fit at all, Launch asks first instead of starting a session that fails or
  truncates silently.
- Sizes start as estimates and are replaced by the size measured on this Mac at each agent's first
  real launch (the exact prompt the installed version sends, counted with the model's tokenizer).
  Measurements are stored per agent and per agent version; an agent update re-measures.
- Claude Code gets an explicit note when the loaded model holds under 100K tokens, because it only
  compacts conversations at 100K. Launching Claude Code loads a 128K context when the model
  supports it and the user has not pinned a smaller context.

## Ownership

- Measurement and storage: the agent-launchers service
  (`packages/services/src/agent-launchers/`), beside the existing launch preparation; token counting
  through the engine's existing count path for the selected model.
- Surface: `packages/ui/src/settings/AgentLaunchersSection.tsx` (per-agent fit line and the
  launch-confirmation prompt). No new settings section.

## Acceptance

- With a small-context local model loaded, an agent whose measured startup prompt exceeds the usable
  context shows the won't-fit state and Launch asks before starting; cancelling starts nothing.
- First launch of each installed agent records a measured size that replaces the estimate on the
  next view; the recorded value names the agent version it was measured from.
- Existing launcher behavior (rows 355, 498, 563, 600, 630) is unchanged when no model is loaded:
  the fit line says no model is loaded instead of guessing.

## Built (2026-11-05)

- `packages/shared/src/agentPromptFit.ts` (pure): estimates (Claude Code 24K, OpenCode 12.1K, Codex 9K, Pi 5.6K; labelled
  "About"), fit states (`no-model`, `fits`, `tight` at 50% of the context, `wont-fit` at 100%), the Claude Code note under
  100K, and `claudeCodeLaunchContext` (128K when the model allows and nothing smaller is pinned).
- The agent-launchers Check proxy records the size of the first matching inference request, which is the installed agent's own
  startup prompt. `check` converts it to tokens (characters / 3.6 after removing the check sentence) and stores
  `prompt-fit.json` beside `checks.json`, one entry per agent and `--version` output. `list()` returns it as
  `promptMeasurement`, so a newer agent version shows the estimate again until it is checked.
- Settings → Coding agents: each installed agent shows "About N tokens..." or "Measured N tokens (version X)...", the share of the
  chosen model's context (when the provider states one), a tight-fit line, the Claude Code note, and "No model context is known" when
  no context is stated. Launch asks first ("Launch anyway") when the prompt does not fit.
## Launch-time measurement, model tokenizer and the 128K context (2026-11-09)

- **Counted by the model.** The size is the prompt-token count the model server reports for the real request (OpenAI
  `usage.prompt_tokens`, Anthropic `usage.input_tokens`: the loaded model's tokenizer with its chat template applied),
  read by `promptTokensFromResponseText`. Check subtracts its own fixed sentence (a few tokens, estimated). Only when the
  server reports no count is the size characters / 3.6; the stored measurement says which (`source`) and Settings shows
  "counted by the model" or "estimated from characters".
- **First launch.** `prepareLaunch` measures an agent version whose stored size was not counted by a model tokenizer. The launch
  is pointed at a transparent loopback forwarder (`agentLauncherMeasureProxy.ts`) that sends every request unchanged
  (headers, body, streaming, every route) to the endpoint the launch would have used; it only reads the size of the first four
  inference requests (the largest is the startup prompt; small title or quota calls come first) and the count in their
  responses. It closes when the launch ends (or after 12 hours). Pi and OpenCode take the forwarder through their Orvlet-owned
  harness folders; Claude Code and Codex through their launch environment and arguments. A forwarder that cannot start
  launches the agent directly, unmeasured. Check still measures too (it is the only way for an agent that needs the user's own
  set-up file).
- **Claude Code context.** Launching Claude Code against the Orvlet Engine loads a 128K context (`claudeCodeLaunchContext`) when
  the model's longest context allows it and no smaller context is pinned (`request.contextTokens`); a model that is already
  loaded with at least that much is left alone, a model with less than 128K gets its own maximum, and a load that fails
  (memory) is reported in `contextNote` without blocking the launch. Other agents leave the Engine as it is.

- Tests: `packages/shared/test/agentPromptFit.test.ts`, `packages/services/test/agentLauncherPromptFitLaunchRow3081.test.ts`; real agents: `packages/services/test/agentPromptFitRealRow3081.test.ts`
  (`ORVLET_TEST_PROMPT_FIT=1`).
