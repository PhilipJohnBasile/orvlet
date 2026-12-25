# Per-model prompt cache time-to-live (row 2695)

What: a model's request controls (`ModelRequestControls.promptCacheRetention`, `standard` or `extended`) override the provider's `promptCacheRetention`. `mapProviderRequestOptions` uses the model's value first, so the Anthropic `cache_control` marks get `ttl` 5m (standard) or 1h (extended); OpenAI's own host gets `in_memory` or `24h`. Hosts that accept no retention (local servers, gateways, Bedrock/Vertex) ignore it with the existing "Not sent" note. The model editor shows the "Prompt cache time-to-live" choice only when the provider base URL is api.openai.com or api.anthropic.com, and the "On this provider" line reports what is sent. See `specs/provider-cache-controls.md`, "Retention".

## Executed
- `pnpm exec tsx --test tests/prompt-cache-ttl-row2695.test.ts tests/provider-cache-retention-row1500.test.ts`: 11 pass.
- Real Electron app (build 438962df), disposable profile: the model was added in Settings → Models →
  Connections with Prompt cache time-to-live = Extended; the "On this provider" line said
  `Sent: prompt_cache_retention = 24h`; the choice was stored on the model; a real
  `POST https://api.openai.com/v1/chat/completions` carried `"prompt_cache_retention":"24h"` as read
  by the last-request inspector (`tests/fixtures/prompt-cache-ttl-real-app.row2695.mjs`, passed).
- `pnpm lint`, `pnpm check:english`, `pnpm architecture:check`, `pnpm typecheck`: clean.

## Not run
- The provider's answer: the fixture key is deliberately invalid, so the request is captured and then
  rejected. Reading whether the provider honoured the cache is out of scope for this row.
