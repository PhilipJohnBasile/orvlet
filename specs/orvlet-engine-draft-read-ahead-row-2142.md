# Draft read-ahead of the message being typed (row 2142)

Ledger row 2142 (Kapitsa `POST /v1/draft`): *while the user types in the composer, the engine prefills
the draft up to the last whitespace through a local draft endpoint, and sending the message cuts time
to first token by at least 40% on a 2K-token draft versus no read-ahead.*

## What the row needs

A long message is a long prefill, and the user pays for it after pressing send. Everything the user has
already finished typing is *known* before send; only the word in progress is not. Kapitsa exposes a
draft route so a composer can hand that text to the engine while the user types.

## Rule

`POST /v1/draft` (loopback, the same token/`Host`/`Origin` checks as every route, body at most 8 MiB,
POST only):

- Body: the conversation in `messages` (the turns *before* the message being typed), the typed text in
  `draft` (at most 256 KiB, without `stream`), and the optional `model`, `prompt_cache_key`,
  `cache_salt`, `tools` and `chat_template_kwargs` a chat request takes. Unknown fields are refused by
  the ordinary parser (only `draft` is taken out before it).
- `EngineDraftPrefill.trimmed` cuts the draft at its **last whitespace** (trailing whitespace is
  ignored, the word in progress is left out). Fewer than 16 characters or no whitespace at all means
  nothing worth prefilling: the route answers `prefilled: false` and does nothing.
- The trimmed text is appended as a user message and prefilled through the engine's existing cache
  warming path (`NativeAPIGeneration.warm`): the same rendering, partition, reuse key, prefill chunk
  and staging as `/orvlet/cache/warm`, `allowsModelLoad = false`, background priority (it is never
  work the user is waiting on), and no token generated.
- Answer: `{object: "orvlet.draft", model, partition, prefilled, draft_characters, prompt_tokens,
  cached_tokens, kept_tokens, output_tokens: 0}`.
- Refusals are cache warming's: no loaded model or another model named (409), prompt reuse off, GGUF or
  a batched load (409), a prompt that does not fit the context (400), an image or audio turn (400), a
  resident MTP/DFlash/DSpark drafter (409).
- The composer is the caller: `ConversationComposer` debounces a draft (600 ms) through
  `useDraftReadAhead`, cuts it at the same last-whitespace rule, and posts it through the Host →
  Main → engine boundary (`draftReadAhead` / `draftOrvletEngineReadAhead`); sending cancels a
  read-ahead that has not started, a failure is ignored, and nothing but loopback is contacted. Main
  derives the conversation's `prompt_cache_key` from the task id exactly as the CLI does
  (`orvlet-` + the first 32 hex of sha256(session id)).
- **Exact prefix through the running agent (2026-11-02).** Main sees only the visible user and
  assistant text, which is not the prompt the agent sends (about 13.2K tokens of system prompt and
  tools in the measured app). The composer therefore asks the task's running agent first
  (`session/draftReadAhead`): the agent keeps the last agent-step body (`messages`, `tools`,
  `chat_template_kwargs`, `prompt_cache_key`, `system` when present), appends the stored assistant
  answer that the next turn will carry, and posts it to `POST /v1/draft` on the same engine instance
  with `add_generation_prompt: true` (the route validates the body before it appends the draft, so a
  body ending with the stored answer must mark it completed). The agent returns the receipt; Main's
  visible-text path is the fallback when the task has no last request. `ORVLET_READ_AHEAD=0` is
  honored in both paths.

## Acceptance

`Tests/OrvletEngineTests/EngineDraftReadAheadRow2142Tests.swift`

1. `EngineDraftPrefill.trimmed` without weights: cuts at the last whitespace inside the text (not the
   trailing run), leaves a partial word out, refuses text without whitespace, short text, empty text
   and text over 256 KiB; `isPrefix` holds for the trimmed text of the sent message.
2. With `ORVLET_ENGINE_TEST_MODEL_HOME` and Qwen3-0.6B-4bit (local), a ~2K-token draft over the real
   HTTP engine:
   - baseline: the message sent on a fresh partition (no read-ahead) — time to first token and
     `cached_tokens`;
   - read-ahead: `POST /v1/draft` first, then the same message on another fresh partition — time to
     first token and `cached_tokens`;
   - the read-ahead must cut time to first token by **at least 40%** and the sent turn must report the
     read-ahead's tokens as cached.

## Executed (2026-10-30, Apple M5 Max, Qwen3-1.7B-4bit, local)

```
node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --skip-build \
  --filter EngineDraftReadAheadRow2142Tests                                       # 2 tests passed
```

`[row 2142] 2K draft (2,101 prompt tokens): no read-ahead cached 0 in 213.7 ms; read-ahead kept 2,101,
cached 2,048 in 86.8 ms; ratio 0.406` — the sent turn reuses 2,048 of its 2,101 tokens and reaches its
first token **59% sooner** (the row asks 40%). The draft endpoint answered `prefilled: true` and
`kept_tokens: 2,101`; the trim unit test covers the cut (trailing whitespace keeps the finished word,
a word in progress stays out, no whitespace and over-long drafts are refused).

Earlier measurement on Qwen3-0.6B-4bit: 2,101 prompt tokens, 166.8 ms vs 110.0 ms (ratio 0.66) — at
that size the fixed rendering/tokenizing cost is most of the time to first token.

Composer wiring executed 2026-10-30:

```
pnpm exec tsx --test tests/draft-read-ahead-row2142.test.ts        # 3 tests passed
pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test \
  packages/ui/test/draftReadAheadComposer.row2142.test.tsx          # 5 tests passed
```

The service test proves the POST goes to `http://127.0.0.1:<port>/v1/draft` with the bearer token
and the task's derived `prompt_cache_key`; the DOM test proves the 600 ms debounce (two keystrokes
inside the window send one request), the cut at the last whitespace, cancel-on-send, and a rejected
read-ahead staying silent while the next keystroke still sends one.

## Executed in the app (2026-11-02, Apple M5 Max)

`tests/fixtures/draft-read-ahead-real-app.row2142.mjs` on the source Electron app with Qwen3-1.7B-4bit,
`ORVLET_READ_AHEAD=0` (control) and on (ahead). Each arm warms the task with one short turn, types a
~2.1K-token draft, waits 20 s in the ahead arm, sends, and reads the engine's per-request metrics file:

| arm | prompt tokens | cached tokens | time to first token |
| --- | --- | --- | --- |
| control (`ORVLET_READ_AHEAD=0`) | 17,531 | 13,214 | **1,570.1 ms** |
| ahead (agent prefix + draft) | 18,188 | **18,177** | **242.5 ms** |

The draft read-ahead completed and the sent turn reused **18,177 of 18,188** prompt tokens; time to
first token fell **84.6%** (242.5 / 1,570.1 = 0.154), above the row's 40%. The control arm logged no
`/v1/draft` request and cached only the 13.2K system/tools prefix. Receipts:
`docs/parity-workstreams/receipts/w98-20261030/2142/{control,ahead}/`.

## Limits

- The read-ahead is only as good as the cut: text with no whitespace (a long URL, a pasted blob) is not
  prefillable this way. A draft that changes before the last whitespace (editing in the middle) makes
  the prefilled prefix stale, and the next warm simply replaces the partition's entry.
- The route does not debounce, cancel or schedule itself: the composer decides when to call it. The
  engine's idle prefill (rows 2018/2169) is independent and may run between drafts.
- A read-ahead occupies the model for the prefill it does (background priority), so a fast typist who
  sends immediately waits for it like any other turn. Measured on Qwen3-0.6B-4bit; a larger model's
  prefill takes proportionally longer and the 40% figure is about the *fraction* of the prompt saved.
- Vision, audio, GGUF, batched and drafter-resident loads are refused by the warming path, not served
  differently.
- **Prefix scope.** The composer can send only the conversation it sees (user turns and assistant
  text). The real turn also carries the runtime's system prompt, tool definitions and context
  documents; when those change the token prefix, the warmed entry is not the sent turn's prefix and
  the gain is lost (the request still succeeds). The measured 40% above used a chat body whose system
  prompt was part of the warmed messages.
- **Cache generation.** A task whose prompt cache reset (`promptCacheGeneration > 0`) uses a
  `session#generation` key the renderer does not know; a read-ahead then warms the base partition and
  is wasted until a reset-free task types again.
- **First turn.** A task with no last agent request has no exact rendered prefix yet; the agent path
  answers `no_request` and the composer falls back to Main's visible-text read-ahead (which cannot
  reuse the draft). The measured gain is for the second and later turns.
- **App proof.** `tests/fixtures/draft-read-ahead-real-app.row2142.mjs` runs the packaged app on
  Qwen3-1.7B-4bit, warms the task, types a ~2.1K-token draft, and reads the engine's own metrics file
  (`orvletEngineMetricsFile`) for `time_to_first_token_ms` and `cached_prompt_tokens`.

