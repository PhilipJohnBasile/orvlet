# Frontier family parameters (ledger row 2993)

Current closed model families work through a provider the user configures (their own key, base URL and API format).
Orvlet ships no catalog entry, no key and sends nothing before the user sets the provider up. What differs between
families is the wire format and the reasoning-effort field; both are the user's model settings, never defaults of ours.

| Family | API format | Option map the user sets for reasoning |
| --- | --- | --- |
| GPT-5.x and 6.x | `openai-responses` | `{"reasoning": {"effort": reasoningLevel}}` |
| Claude 4.x and 5.x including Fable | `anthropic-messages` | `{"thinking": {"type": "adaptive"}, "output_config": {"effort": reasoningLevel}}` |
| Gemini 3.x and 4 | `openai-chat-completions` (Gemini's OpenAI-compatible endpoint) | `{"reasoning_effort": reasoningLevel}` |
| Kimi K3.x | `openai-chat-completions` | `{"thinking": {"type": reasoningLevel}}` (`enabled` or `disabled`) |
| Qwen Max and Plus | `openai-chat-completions` | `{"enable_thinking": reasoningLevel}` |
| Mistral Large 4 and Medium 3.5 | `openai-chat-completions` | `{"reasoning_effort": reasoningLevel}` |
| Meta Muse | `openai-chat-completions` | `{"reasoning_effort": reasoningLevel}` |

Tools go out in the format's own shape: function `parameters` on the Responses and Chat Completions formats, `input_schema`
on Anthropic Messages. A refused request reaches the user as a plain sentence ("Provider authentication failed.", the
rate-limit wording) without the key text.

## Proof and status
`apps/orvlet-cli/packages/adapters/test/frontier-families-wire.row2993.test.ts` sends one tool-carrying turn per family
through the real model adapter with a recording transport (no network, no key) and checks the effort field, the tool
shape, the endpoint path and the plain errors for 401 and 429. This proves the wire shape against stubs only. The parameter
names are the ones the vendors document as of the owner's 2026-11-01 list and were not checked against a live endpoint.
The row stays **Blocked on owner**: a real chat turn and tool-calling turn per family needs the owner's own key for each
vendor.
