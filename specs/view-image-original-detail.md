# Original-detail image reads (row 1877)

`Read` on an image (the view-image path of row 879) downscales to at most 2000 px on the long side and
a token cap, so small text in a screenshot can become unreadable.

- `Read` takes an optional `detail`: `auto` (default) or `original`.
- A model declares support with the model property `originalImageDetail` (`true`), kept in the model
  configuration next to `editFormat`; absent means no. It can be set in the provider's model metadata or
  a manual model rule. Nothing infers support from a model name.
- `detail: "original"` on a supporting model reads the image with a long side up to 6000 px and without
  the tool token cap; the provider's 5 MB base64 size limit still applies, and the image is compressed
  only as far as that limit needs. The result records `detail: "original"`.
- On a model without the property, the usual downscaled image is returned and a text note says the model
  does not take original-detail images. `detail` is ignored for non-image files.

Tests: `apps/orvlet-cli/packages/core/test/read-image-original-detail.test.ts`.

# Image file paths in model context (row 1875)

An attached local image is projected with a `[Image: source: <path>]` line
(`runtime/helpers/media-attachment-path.ts`); a pasted or stored attachment gets the path of its
materialized artifact. A `GenerateImage` result names the saved file, relative and absolute, and says to
pass it as `source_path` for a later edit. Tests: `apps/orvlet-cli/packages/core/test/image-path-model-context.test.ts`.
