# Native image helper (row 2835)

Owner priority: closer to the metal. Image resize, compress and background removal run in a native Swift helper
on macOS instead of jimp (pure JavaScript). Jimp stays as the fallback.

## Helper

`packages/desktop/native/image` builds `orvlet-image` (`pnpm --dir packages/desktop prepare:image`, macOS only,
needs a Swift toolchain). Sources: `Protocol.swift` (request validation, budget rule), `Ladder.swift` (compression
ladder, no imaging imports so it is unit tested), `Raster.swift` (ImageIO decode/encode, vImage Lanczos resize),
`Background.swift` (Vision `VNGenerateForegroundInstanceMaskRequest`, Core Image composite and PNG encode).

Protocol, one request per process: the whole of stdin is a JSON object; stdout is one JSON line.
- `prepare`: `data` (base64), `mediaType`, `maxDimension`, `maxBase64Bytes`, `maxRawBytes`, optional `maxTokens`,
  `tokenToBase64CharRatio`. Answer: `data`, `mediaType`, `width`, `height`, `originalWidth/Height`,
  `originalSizeBytes`, `transformedSizeBytes`, `resized`, `compressed`, `strategy`.
- `resize`: `data`, `mediaType`, `maxDimension`.
- `removeBackground`: `data` (PNG or JPEG). Answer: PNG with alpha, same pixel size as the input.
- `capabilities`.
- Errors: `{"ok":false,"code":"empty|invalid_request|processing_failed|too_large|unsupported|no_foreground","error":"..."}`.
Numbers must be positive and finite, the data must be valid non-empty base64, unknown ops are refused.

## Behavior kept from the jimp adapter

- Limits: `maxDimension`, `maxBase64Bytes`, `maxRawBytes`, and `maxTokens` are applied with the same rule
  (`fitsImageBudget`). An image already within them is returned byte for byte (`strategy: original`).
- Ladder order is the jimp one: format-preserving attempt, resize to `maxDimension`, JPEG quality 80/60/40/20, scale
  factors 0.75/0.5/0.25, aggressive JPEG edges 1000..200 at quality 20. Transparency is flattened on white for JPEG.
- Dimensions rule: the longest edge becomes `maxDimension` exactly, the other edge is rounded, aspect kept.
- EXIF orientation is applied at decode (jimp does not rotate), so rotated photos keep their displayed orientation.

## TypeScript side

`apps/orvlet-cli/packages/adapters/src/image`: `native-image-helper.ts` (spawn, 60 s timeout, abort, runtime-validated
answers), `native-processor.ts` (`ImageProcessorPort`), `index.ts` (`createImageProcessorAdapter`, `removeBackground`).
- The helper is used only on macOS when `ORVLET_IMAGE_HELPER_PATH` names an executable file. Main sets it for the
  Host from `resources/image/orvlet-image` (packaged: `Resources/image`).
- The adapter re-checks every answer against the request (budget and `maxDimension`). A violating, malformed,
  failing or missing helper falls back to jimp for that call. Empty input and invalid limits throw before the helper.
  WebP, unknown types and `inspectImage` stay on jimp.
- Background removal prefers Vision's foreground cut-out; with no helper, no foreground, or an answer that is not a PNG
  of the input size, `removeUniformBackground` (jimp, border flood fill) runs and keeps raising
  `BackgroundNotUniformError`. The two differ: Vision cuts out the subject, jimp removes a plain border colour.

## Not done

Core Image on the GPU is used only for the cut-out composite and PNG encode; resize and compress use vImage because
the measured paths are decode- and encode-bound. No persistent helper process: each call spawns one (about 10 ms).

## Verification

Swift: `swiftc ... Protocol.swift Ladder.swift protocol-tests.swift` (command in the test file header).
TypeScript: `pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/native-image-helper.row2835.test.ts`.
Real run: `scripts/bench-hardware-paths.mts` plus `scripts/verify-native-image-helper.mts`, receipt in
`docs/parity-workstreams/receipts/n5-20261031/2835/`.
