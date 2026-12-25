# Orvlet Engine: grammar-constrained Flint tool calls (row 2041)

rec builds a JSON-schema grammar (xgrammar) from the offered tools. The Engine already constrains the `json`, `qwen3_5` and
`xml_function` call formats with byte-level envelopes over its token vocabulary (`specs/orvlet-engine-structured-output.md`).
Flint's format is `<tool_call>NAME<arg_key>K</arg_key><arg_value>V</arg_value>…</tool_call>`, and all four argument tags
are dedicated tokens with no bytes. This row adds:

- `StructuredOutputVocabulary` gives those four added tokens the reserved bytes 0xF8 to 0xFB (no UTF-8 text holds them;
  ordinary tokens containing such bytes are removed) when a tokenizer defines all four (`hasStructuralMarkers`).
- `ToolCallFlintEnvelope`: tool name from the offered names; parameters from the tool's schema in any order, each at most
  once, required ones before the closer; string parameters free text up to the value-close tag; string enums as literal
  tries; every other value JSON matching its schema; open tools take any key and free text; no whitespace inside a call.
- It is selected under the parser id `flint-glm4` (Flint's reasoning protocol plus the `glm4` format) so other `glm4` models,
  which write newlines between elements, keep validation only. A request falls back to validation only when the vocabulary
  has no markers or a tool has more than 64 parameters.

Malformed JSON, an undeclared tool or parameter, a non-integer where an integer is declared, or an enum outside its set
cannot be emitted: the logit mask removes those tokens.

Executed (2026-10-26): `NativeFlintGrammarRow2041Tests` 5 passed, with the real tokenizer and checkpoint: envelope accepts/refuses
(valid calls, missing and repeated parameters, bad integers, enums, whitespace, stray tags); the real vocabulary maps 150012 to 150015 to the reserved bytes and keeps `<tool_call>` and
`</tool_call>` dedicated; the processor allows the model's own tokenized call token by token and, after the opener, none of an
argument tag, the closer or a digit, inside the integer only digit tokens; the Engine builds the processor for a loaded Flint
request; 12 of 12 calls sampled at temperature 1.0 (top-p 0.95, top-k 20, `tool_choice` required) satisfied the schema.
Also passed: 34 existing tool-call and structured-output tests. Not run: an unconstrained baseline count of malformed calls
(the 12 sampled calls would also be valid if the model never errs), parallel calls in one turn, schemas outside the supported
subset (those become any-object per existing behavior).

## Reporting why the grammar was not armed (row 2226)

Product rule: a request that offers tools is told whether its tool grammar was armed. State is owned by
`ToolCallConstraint.decide`, which returns `.fallback(cause:message:)`; the generation path copies the result onto the
completion and nothing else decides it.

- `usage.tool_grammar` in the response (and `, tool grammar <status>` in the `[orvlet-engine] request:` log line) is
  `armed`, `armed:schema_outside_subset` (armed, but at least one tool schema is outside the supported subset and is
  constrained as any-object) or `skipped:<cause>`. Causes: `no_argument_markers` (the argument tags are not dedicated
  tokens), `no_call_markers` (opener/closer not dedicated), `too_many_parameters` (a tool over 64 parameters),
  `vocabulary_unreadable`, `no_envelope` (parser family has no envelope), `no_tools`, `disabled` (raw prompt,
  qualification input or comparison switch). Requests with no tools carry no field.
- `usage.undeclared_tool_names` lists tool names the model emitted that the request did not declare (also in the log line)
  when the turn still produces a response. Such a call is still refused by `validateCompletion`; that refusal's wire error
  carries the same names in a `undeclared_tool_names` field (row 2226), so a client and the log both name what the model
  tried without exposing the call. The names are recorded before that check.
- Counts and names of tools only; no prompt or argument content is logged.

Acceptance: a Flint request offering a 65-parameter tool answers with `usage.tool_grammar == "skipped:too_many_parameters"`;
a refusal for an undeclared call carries `error.undeclared_tool_names` (and the same names in the log line).
