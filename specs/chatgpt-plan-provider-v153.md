# ChatGPT plan provider

## Goal

An Orvlet user may choose a ChatGPT plan as an OpenAI Responses model provider after explicitly connecting an eligible ChatGPT account. Ordinary local providers remain selectable alongside it. This is a user-authorized OAuth integration for an open-source local app, not a ChatGPT product login, a hosted relay, API-key conversion, Codex backend API, or access to ChatGPT conversations.

This capability uses OpenAI's documented Sign in with ChatGPT flow for open-source clients. Its dynamic client registration starts with `dynamic_agent_client`; OpenAI returns the client ID for the user's approved registration. Orvlet does not invent a registered OAuth client ID, client secret, token, entitlement, or account permission. See OpenAI's [open-source sign-in flow](https://developers.openai.com/siwc/token-sharing-open-source/sign-in), [account/session requirements](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions), [models and inference contract](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference), and [preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations), reviewed 2026-09-30.

## Ownership and state

- The Local Host that owns local provider settings owns the stable `ext_agent_host_id`, pending OAuth attempts, account registrations, and token-refresh serialization. Main continues to own native windows and process lifecycle only.
- The renderer receives safe account/profile status and model catalog entries, never the PKCE verifier or ID/access/refresh tokens. It opens only the returned, validated authorization URL with the platform browser service. That URL necessarily carries one-time `state` and OIDC `nonce`; do not log or persist the full URL.
- A persistent host ID identifies one local Host and is reused across app restarts and account registrations. Each ChatGPT account/workspace registration retains its own issued `client_id`, validated issuer and subject, granted scopes, and protected credential record. Equal email addresses do not merge registrations.
- Provider credentials stay in the existing OS-backed credential store. Public account metadata and provider files do not contain OAuth tokens. OAuth credentials are not copied to remote workspace hosts; remote inference fails closed until that host has its own supported authorization.

## Authorization and inference

1. On an explicit user action, start an HTTP listener on `127.0.0.1` and an ephemeral port with the documented `/auth/callback` path. Create a fresh state, OIDC nonce, and PKCE verifier for this attempt and retain them only until one callback succeeds, is rejected, or expires. OpenAI's documented callback uses `127.0.0.1`, not `localhost`.
2. Open the system browser with OpenAI's authorization endpoint, `resource=https://api.openai.com/v1`, identity scopes `openid profile email`, and plan scopes `offline_access resource.invoke chatgpt.tokens.use.direct`. First registration uses `dynamic_agent_client`, Orvlet's real app name as `agent_name_hint`, and the stable host ID. Later sign-ins reuse that account registration's issued client ID.
3. Accept one callback only from the loopback listener. Validate state before handling success or error. Require the issued client ID on initial registration; reject a callback that changes a returning profile's registration. Exchange the code with the same exact redirect URI, client ID, resource, and PKCE verifier.
4. Verify the ID-token signature using OpenAI's published JWKS and check issuer, audience, expiry and nonce. For a reconnect, require the verified subject to match the selected profile. Persist the returned identity and client ID with the token record only after validation, and enable plan inference only if the returned scopes include `chatgpt.tokens.use.direct`.
5. Refresh tokens through the documented token endpoint under a per-profile single-flight lock. Persist replacement access token, expiry, and rotating refresh token as one protected update before using the new access token. Revoking/signing out stops requests, attempts documented remote revocation, and clears tokens locally; a revocation network failure is reported honestly and the user is shown ChatGPT's usage/access settings.
6. Model discovery and inference use only `https://api.openai.com/v1/models` and `/v1/responses` with the active profile's bearer token. The renderer shows only models returned for that profile. Every Responses request sets `store:false`, `stream:true`, sends the full required conversation history, and is accepted only after `response.completed`. OAuth permission is checked separately from identity sign-in.

## Request compatibility

This path follows OpenAI's current preview limitations for ChatGPT plan usage. It must omit unsupported Responses fields including `max_output_tokens`, `temperature`, `top_p`, `previous_response_id`, `conversation`, and other fields listed in the OpenAI limitations page. It uses only supported function/custom tool calls; it does not request hosted MCP, file search, image generation, Code Interpreter, native computer use, or tool search. A ChatGPT-plan model's request builder must not silently change the API-key provider's established request behavior.

The settings UI identifies when a request will use the ChatGPT plan and links to ChatGPT Settings → Usage. Usage-limit errors keep the provider's request failure visible and link to that settings page; Orvlet does not retry under another account, switch to another provider, or change tool permissions automatically.

## Invariants and failure handling

- The PKCE verifier and authorization code remain Host-owned and one-use. The callback is bound to the selected profile and exact loopback origin/path/port. Do not log callback URLs, since they contain the code and state. A state mismatch, denial, invalid token, missing plan scope, mismatched account, failed token write, and expired/revoked refresh token fail closed without overwriting a previous profile.
- The provider request uses only the user-selected profile. It cannot silently fall back to an API key, another ChatGPT account, local model, or different provider. Local/cloud mixing remains the user's existing per-task model choice.
- ID, access, and refresh tokens never enter provider JSON, settings events, renderer RPC payloads, request diagnostics, task history, model I/O capture, or logs. Only the selected access token may enter the active model request through a Host-owned path that never exposes it to the renderer.
- This feature does not grant identity to other Orvlet services, product-account login, ChatGPT conversation history, API Platform keys, or OpenAI backend endpoints.

## Verification and external gates

Focused behavior tests must cover PKCE/state/nonce binding, exact redirect matching, callback one-use/expiry, denial handling, dynamic and returning client IDs, token endpoint form fields, JWT signature/issuer/audience/expiry/nonce checks, granted-scope gating, profile isolation, token refresh serialization/rotation, atomic credential replacement, sign-out/revocation failures, safe renderer projections, endpoint restriction, stateless streamed request fields, unsupported request-option omission, function tool compatibility, and completed-stream acceptance.

Local fixture tests do not qualify a real sign-in or plan entitlement. End-to-end acceptance requires a user-authorized eligible ChatGPT account and a real completed Responses request; the user must grant plan-usage consent in OpenAI's system-browser screen. The OpenAI integration is currently documented as preview and supports only the model/features listed in its current limitation page. External plan eligibility, selected workspace policy, available models, limits, and request behavior remain owned by OpenAI and the user.
