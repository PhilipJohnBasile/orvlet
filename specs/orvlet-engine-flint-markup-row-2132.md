# Orvlet Engine: Flint markup stays out of visible output (row 2132)

Rapid-MLX issue 5249 reported reasoning and tool markup leaking into a coding client's output. For Flint the Engine keeps
`<think>`/`</think>` out of `content` (reasoning goes to `reasoning_content`), turns `<tool_call>…<arg_key>…` into `tool_calls`
with JSON arguments, and stops at the end-of-turn tokens (`<|user|>`, `<|observation|>`) without printing them.

A defect found while proving this: the streaming route refused reasoning the request had not asked for ("The provider sent
reasoning that was not requested"), which Flint always produces. `LocalModelResponding.alwaysReasons(model:)` (default false;
`EngineModelHost` answers from the checkpoint's published defaults) lets the chat stream accept it as `reasoning_content`.
The Ollama-compatible stream keeps the stricter rule.

Executed (2026-10-26): `NativeFlintMarkupRow2132Tests` passed (127 s): four streamed conversations through the loopback server
with the real checkpoint (plain answer; weather tool call; a write-file call whose argument text itself contains
`<think>hi</think>`; a prompt asking the model to repeat markup). In all, `content` holds none of 17 structural markers; tool
arguments are JSON without `<arg_` tags; the first three have markup-free reasoning. Reasoning that quotes the user's own
markup text in the fourth is the model's text, not structure, and is not asserted. Also 16 related tests passed in the same run
(LocalModelServerTests, CacheAndReasoningModelTests, NativeFlintChatRow2038Tests).
Not run: the Ollama-compatible and Anthropic routes with Flint, non-streaming repeats of the markup prompts, a coding client.
