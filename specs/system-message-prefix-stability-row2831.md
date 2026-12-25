# Later system messages keep the cached prompt prefix byte-identical

Row 2831 (Splash 1.5.0). Agents inject a system or developer message in the middle of a conversation (a reminder,
a changed rule). The engine's prompt cache matches the new prompt against earlier prompts token by token, so the
text rendered for every earlier message must be exactly what it was when those messages were last the whole prompt.

## Vocabulary

- Leading system run: the system messages before the first non-system message. They belong at the top of every
  chat template and may be joined by the policy instruction (unchanged behaviour).
- Later system message: a system (or `developer`, which the API layer already maps to system) message that comes
  after the first non-system message.

## Rule

1. The engine renders the conversation as sent first. Templates that accept a later system message (Qwen3, ChatML
   family) therefore already render it in place, and the earlier text is untouched.
2. If the template rejects the conversation, the engine retries with every later system message converted IN PLACE
   to a `user` message whose text is `<system-notice>` + the original text + `</system-notice>`. Nothing is moved,
   so the rendered text of every earlier message is unchanged. Only after that, and only if the template still
   rejects, adjacent same-role messages are merged (the existing role-alternation fallback; that step can touch
   the message before the converted one and is the last resort).
3. A later system message is never hoisted into the leading run and never merged backwards into an earlier
   system message by this rule.
4. Harmony (gpt-oss) prompts, which the engine renders itself, write a later system or developer message in place
   as a `developer` message at its position. Only the leading run goes into the first developer message.
5. The GGUF path applies the same conversion to the request JSON before the merge fallback.

## Proof

- Unit: with a template that raises on a later system message, render turn1+turn2 and turn1+turn2+later; after the
  engine's rewrite the earlier rendered text is a byte-identical prefix of the longer render. Harmony likewise.
- Real model (lane.sh gpu, `$ORVLET_LOCAL_MODELS_DIR`): request A is system+turns; request B appends an assistant
  reply, a later system message and a user turn. B reports `prompt_tokens_details.cached_tokens` covering the
  complete chunks of A's prompt. Run on Qwen3-0.6B (template accepts in place) and on Qwen3.5-0.8B (template
  rejects a later system message, so the conversion is exercised).

Not claimed: the converted message is a user turn, so the model sees it with user authority; templates that
accept a system role mid-conversation keep the system role.
