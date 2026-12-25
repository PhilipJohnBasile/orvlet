# Orvlet Engine: deferred tools (row 2545)

Chat requests (`/v1/chat/completions`, `/v1/messages`) may declare tools with `defer_loading: true`
(on the tool item, or inside the OpenAI `function` object). A deferred tool is validated like any other
but its schema is not given to the chat template. A `tool_reference` part (`{"type":"tool_reference","tool_name":"x"}`;
`name` is also read) in user content or inside tool-result content expands the named tool with its full
schema for that request.

- Unreferenced deferred tools are absent from the rendered `tools`; referenced ones are present in declared order.
- A reference to a name not declared in `tools` is refused with a 400 naming the tool.
- A reference to a non-deferred tool is accepted and changes nothing.
- Each reference part is replaced in the history by the text `Tool loaded: <name>`; nothing is dropped silently.
- `tool_choice` naming a deferred tool that is not referenced is refused ("not defined in tools").
- Only references present in the request count; the engine keeps no state between requests.

Proof: `DeferredToolsRow2545Tests` (40-tool set, both routes) compares the template `tools` payload size.
