# Service-tier compatibility checks

The session-fast-mode behavior is specified in [session-fast-mode.md](session-fast-mode.md). These checks cover its interaction with the existing provider-level speed settings in [cloud-provider-credentials.md](cloud-provider-credentials.md).

## Request contract

- With fast mode off, the provider's saved `serviceTier` stays authoritative. The adapter maps saved `default`, `flex`, and `priority` through the same endpoint-specific mapper used by provider settings.
- With fast mode on, the runtime supplies a request-scoped `priority` override. The adapter resolves that override through the same provider and endpoint mapping, without changing the saved provider configuration.
- The override is scoped to the current request context. A following request with fast mode off returns to the saved provider tier; it does not inherit the previous request's priority value.
- The override changes only the saved provider `serviceTier` option. Saved answer verbosity and reasoning-summary options remain active. A field already written by a model's own option map keeps the precedence defined in `cloud-provider-credentials.md`.
- An endpoint that does not accept the requested tier receives no invented field or alternate authentication behavior.

## Verification

Focused tests exercise `default`, `flex`, and `priority` provider settings through a local fake HTTP endpoint, request-scoped `priority` over a saved non-priority tier, no cross-request bleed, and session fast-mode draft/runtime context ownership. They verify request construction only; they do not establish account eligibility, provider capacity, pricing, or faster live responses.
