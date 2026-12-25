# WebSearch routing and live model alias routing (rows 3384, 3388)

## Gates

- 3384: Claude Code pointing at Orvlet's local Anthropic API completes
  WebSearch tool calls via Orvlet's search provider without hitting
  `api.anthropic.com`, and page fetch works with configured fake-IP proxies
  while still blocking loopback/link-local/RFC1918 targets.
- 3388: Switching the active local model routes subsequent Codex / Codex
  Desktop turns to the newly selected local model with zero Codex restart
  and clean prompt-cache isolation.

## Pure-CPU phase (verified 2026-12-20)

- `packages/services/src/council-runtime/webSearchBridgeService.ts`:
  `WebSearchBridgeService` enforces a fail-closed fake-IP TUN
  `198.18.0.0/15` SSRF guard and routes local Anthropic WebSearch over
  mock HTTP.
- `packages/services/src/model-provider/liveModelAliasRouter.ts`:
  `LiveModelAliasRouter` hot-swaps models without relaunch, isolates
  workspace + remoteSessionId, emits typed events, and enforces
  generation/revision guards. It is wired into
  `PowerFleetAndRoutingService`.
- Verified by re-running
  `packages/services/test/council-r12-seat4-services-wiring.test.ts`:
  4 tests, 4 pass, 0 fail, including the #3384 and #3388 tests.

## Live phases (open)

Real Claude Code / Codex sessions against the local API, and live
AC/battery qualification for the related #3406 power adapter, remain open
until the real app lane runs. These rows stay open until those receipts
exist.
