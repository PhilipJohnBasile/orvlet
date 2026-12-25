# MiniCPM5 tool calls (row 2551)

MiniCPM5's chat template asks the model to call tools as `<function name="NAME"><param name="KEY">VALUE</param></function>`
(a value containing `<`, `&` or a newline is wrapped in `<![CDATA[…]]>`). llama.cpp leaves that spelling in the reply
content, so the engine reads it (`MiniCPMToolCalls`, `MiniCPMToolCallFilter`):

- Non-streaming: after a GGUF turn with tools offered and no call parsed by llama.cpp, every complete span becomes a
  structured call; values take the type of the declared parameter schema; the text outside the spans is the content.
  A span that is unterminated, malformed or names an undeclared tool fails the turn with the standard malformed-call
  error and nothing is dispatched.
- Streaming: snapshots shown to the client stop before the first opener and never end in a partial opener.

Executed / Not run: see the row's receipt.

## Executed
- `swift test --filter MiniCPMToolCallsRow2551Tests` 5/5 (typed + CDATA parameters, several calls, undeclared tool refused, unterminated call malformed, streaming filter holds split markers).
- `lane.sh gpu n8 ... test --filter MiniCPMToolCallsRow2551ModelTests` with the real `openbmb/MiniCPM5-2B-GGUF` Q8_0: non-streaming turn returned `finish_reason: tool_calls`, `get_weather {"city":"Paris"}`; streaming turn emitted a tool-call delta, finish `tool_calls`, no `<function`/`<param` markup in content (2/2, 8.5 s).
## Not run
The MLX path (no MiniCPM5 MLX weights here). Whether llama.cpp alone would have parsed the real turn was not isolated.
