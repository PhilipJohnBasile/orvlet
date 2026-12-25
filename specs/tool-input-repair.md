# Tool-call argument repair (row 2398)

When a model's streamed tool call ends mid-JSON (token limit, dropped stream), the adapter handles it in
`apps/orvlet-cli/packages/adapters/src/model/tool-input-normalization.ts`:

- **Repaired** when unambiguous: the text ends inside a string value (not inside a property name or an escape) or after
  a complete value, and only closing quotes, brackets and braces are missing. `repairTruncatedToolJson` adds exactly
  those and parses the result.
- **Not repaired** when the text stops after a key, a colon or a comma, inside an escape, or inside a number or
  `true`/`false`/`null`, because several completions are possible. The adapter then returns `{}` tagged with the
  non-enumerable `UNPARSED_TOOL_INPUT` symbol (`markUnparsedToolInput` / `readUnparsedToolInput` in
  `@orvlet/contracts`, `apps/orvlet-cli/packages/contracts/src/model/unparsed-tool-input.ts`), carrying the first 200
  UTF-16 code units (`preview`, dropping a trailing lone high surrogate), total UTF-16 `length`, and a bounded,
  single-line `parseError` reason (at most 200 UTF-16 code units, surrogate-safe) extracted from the JSON parse error
  without leaking large payloads.
  Because the marker is a symbol, JSON serialization, provider history, persistence, model-io, and protocol events see
  `{}` and never serialize raw malformed input text.
- **Whitespace and JSON `null`:** whitespace-only strings return `{}` without warning (same as empty string). Raw
  `null` or JSON `"null"` warns once (`recovery: "empty_object"`) and returns plain `{}`, letting the tool's normal
  schema validation decide.
- The tool executor (`call-runner.ts` / `validation.ts`) checks `createUnparsedToolInputError` (and legacy
  `MALFORMED_TOOL_INPUT_KEY` callers for backward compatibility) before input preparation, schema validation,
  `validateInput`, hooks, and permission checks: the tool does not run, not even with empty arguments. UI/log receives
  `"Tool input could not be parsed as JSON"` and the model receives a `<tool_use_error>InputValidationError: …` result
  with the bounded `JSON parse error:` reason (when present), the raw preview, length, common causes (unescaped
  backslashes, control characters, truncation), and instruction that the tool was not run and to retry with valid JSON.

Previously every unparsable input became `{}` and the tool ran with empty arguments if its schema allowed it.

## Structured input validation and Edit/Write error hygiene (row 3314)

- **Nested unexpected-key paths and fuzzy parameter suggestions**
  (`apps/orvlet-cli/packages/core/src/tool/input-validation-model-content.ts`, `levenshtein.ts`):
  - `unrecognized_keys` issues preserve their full parent path (`items[0].nestedExtra`, `outer.extra`) rather than
    reporting only the bare leaf key.
  - When the tool's JSON Schema declares object `properties` at the issue path, unexpected keys within a tight
    case-insensitive edit-distance cutoff (`levenshteinDistance` <= 3 and <= 40% of the longer name, exact case-folded
    match only for single-character names), deterministically sorted by case-insensitive distance, case-sensitive
    distance, and lexicographical name order, receive a fuzzy suggestion:
    ``An unexpected parameter `<path>` was provided (did you mean `<suggestedPath>`?)``. Unrelated keys receive no
    suggestion.
- **Retaining non-parameter issues alongside parameter issues**:
  - When missing, unexpected, or wrong-type parameter issues are present, non-parameter issues (enum `invalid_value`,
    range/length `too_small`/`too_big`, `invalid_format` regex/URL, `custom`, `invalid_union`) are appended after them
    instead of being dropped, including runtime-only Zod 4 issues. At most 20 non-parameter lines are listed (with
    500-code-unit surrogate-safe message truncation) and any remainder is summarized as
    `(<n> more issue(s) not listed)`.
- **Edit and Write failure hygiene** (`apps/orvlet-cli/packages/core/src/tool/handlers/edit.ts`, `write.ts`):
  - `Edit` formats oversized-file rejections using the actual file size and configured `MAX_EDIT_FILE_SIZE_BYTES` via
    `formatFileSize` (showing exact bytes when the rounded display matches the limit), removes the stale
    `"Use NotebookEdit to edit this file."` text in favor of an explicit `.ipynb` refusal message, adds a `\uXXXX`
    escape hint on `OLD_STRING_NOT_FOUND` when `old_string` contains a Unicode escape, and reuses the shared
    `levenshteinDistance` helper.
  - `Write` returns structured `ToolHandlerFailure` results (wrapped by the executor in `<tool_use_error>…</tool_use_error>`
    for the model while preserving plain messages and numeric codes `2` unread, `3` stale, `17` directory, `18`
    non-regular file for UI/logs) instead of throwing raw errors for unread files, stale files, `is_directory`, and
    `not_file`. The binary-file guard (`write_file_binary`) and empty-file update behavior remain intact.

## Executed
- `pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/tool-input-repair-row2398.test.ts` 3/3
- `pnpm exec tsx --test apps/orvlet-cli/packages/core/test/malformed-tool-input-row2398.test.ts` 2/2 (tool not run; normal and empty calls still run)
- `pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/truncated-tool-call-row2398.test.ts` 2/2 through the built `orvlet exec` and a loopback model streaming truncated arguments
- 13 adapter tool/stream suites 80/80, 12 core executor/validation suites 46/46

## Not run
- A real hosted or local model producing a truncated call; no packaged-app run.
