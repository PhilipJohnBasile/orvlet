# Structured JSON Schema Grammars with Constrained Decoding

Ledger row 1096. Constrained decoding itself — compiling a JSON Schema into a token-level
constraint (MLX token masks, GGUF grammars) so every generated token keeps the output a prefix
of a document the schema accepts — is owned by the Orvlet Engine and specified in
`specs/orvlet-engine-structured-output.md`. A TypeScript caller cannot constrain another
process's sampler token by token; what it can do honestly is compile the same kind of schema
into a validator that judges candidate JSON text (complete or still arriving) before it is
trusted. That validation half is what this document specifies.

An earlier work-in-progress simulation of this feature was removed on 2026-09-29 because it
returned invented results. Nothing below describes a simulation: the shared module either
validates against the real schema subset or refuses the schema by naming the unsupported
keyword.

## Ownership

- `packages/shared/src/jsonSchemaGrammar.ts` is the single owner of schema compilation and
  validation. Its position-tracking JSON parser (`jsonValueParser.ts`) and the JSON prefix
  scanner (`jsonTextPrefix.ts`, re-exported from the grammar module) are siblings in the
  same package. All are pure and in-memory: no I/O, no network, no external dependency.
- There is no service and no dialog in this change. Callers import the shared functions
  directly; a settings UI for trying schemas is future work and is not claimed here.
- The engine remains the only constrained-decoding owner. This module never calls a model
  and never claims an output was constrained; it only reports whether given text conforms.

## Behavior

- `compileJsonSchema(schema)` validates the schema itself and returns a compiled validator.
  Supported keywords: `type` (`object`, `array`, `string`, `number`, `integer`, `boolean`,
  `null`), `properties`, `required`, `additionalProperties` (`false` or a subschema), `items`,
  `minItems`, `maxItems`, `minLength`, `maxLength`, `pattern`, `minimum`, `maximum`,
  `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `enum`, `const`, `anyOf`, `oneOf`,
  `allOf`, `$defs`/`definitions` with local `$ref` (`#/$defs/…`, `#/definitions/…`, `#`).
  Any other keyword, a non-local `$ref`, or a malformed schema value is refused with an error
  naming it — never silently ignored, because an ignored keyword would overclaim strictness.
- `validateJsonText(compiled, text)` parses the text with a position-tracking JSON parser and
  checks the value against the schema. The result is either valid, or a list of issues, each
  with a JSON path (`$.a[0]`), the character offset of the offending value in the text, and a
  message naming what was expected. Text that is not JSON at all reports the parse offset and
  the token category expected there. Trailing characters after the root value are an issue.
- `checkJsonPrefix(text)` judges still-arriving text: it reports whether the text is a prefix
  of some JSON document, and when it is not, the offset where it stopped being one and the
  token categories that could legally appear there (for example `object key`, `, or }`,
  `value`). This is a JSON-syntax judgment only; it does not claim the finished document
  will satisfy any schema.

## Invariants

1. A violation is always reported with a character offset and what was expected; a schema the
   compiler cannot honor exactly is refused, never approximated.
2. Compilation and validation are pure functions of their inputs (the `pattern` keyword uses
   the host `RegExp`, unanchored, as JSON Schema defines it).

## Verification

- `tests/json-schema-grammars.test.ts`: schema compilation refusals, valid/invalid documents
  with exact offsets, `$ref` resolution, and prefix judgments (viable, complete, broken).
- Engine-side constrained decoding keeps its own verification
  (`StructuredOutputTests.swift`; `specs/orvlet-engine-structured-output.md`).
- Architecture governance: `pnpm architecture:check`.
