# Image attachment guards (row 2083)

Image attachments should never be able to break a task. Orvlet already protects the request in the agent;
this adds the check before the image joins the composer.

## Before send (new)

When files are added to the composer (picker, drag and drop, paste), every image is checked first
(`lib/imageAttachmentGuard.ts`, `lib/imageAttachmentFiles.ts`, `addAttachmentFiles`):

- **Too large**: more than the user's limit is refused: "<name> is 24 MB, more than the 10 MB limit for images. Change the limit in Settings."
  The limit is **Settings → General → Largest image attachment (MB)** (`imageAttachmentMaxMb`, whole number 1 to 100, 10 unless set,
  row 2574), separate from other attachments. A limit above the agent's 20 MB inline media limit
  (`INLINE_MEDIA_ATTACHMENT_MAX_BYTES`) still ends in the agent's `image_too_large` placeholder at send.
- **Unsupported type**: an image that is not a PNG, JPEG, GIF or WebP (TIFF, BMP, HEIC, SVG, ...) is refused:
  "<name> is not a PNG, JPEG, GIF or WebP image, which are the types models read."
- **Not a readable image**: a file of a supported type whose first 64 KB hold no valid header or a zero size,
  an empty file, or one that cannot be read, is refused: "<name> could not be read as an image. The file may
  be damaged."
- Each refusal is a visible toast; the other files of the same drop are still added, in their original order.
  Files that are not images are not delayed. Images added by local path (the picker with paths) are not
  read by the renderer; the agent applies the checks below to them.

## Already in the agent (unchanged)

- **Downscale**: an attached image is resized so that neither side exceeds the long-edge bound and compressed
  under the 5 MiB base64 limit before the model sees it (`prepareImageDataUrl` ->
  `ImageProcessorPort.prepareForModel`). The bound is **1,568 px by default** (the size vision models document as
  their native ceiling; default since 2026-10-26); **Settings -> General -> Keep original image quality**
  raises it to 2,000 px. The Host passes it to each agent it starts as `ORVLET_IMAGE_MAX_EDGE`
  (`imageAttachmentMaxEdge` setting: `default` or `original`), so a change applies to agents started afterwards.
  Images are never scaled up.
- **At send**: an image larger than the inline limit, one that cannot be resized, or one that is not a valid
  image is replaced by a text placeholder naming the reason (`image_too_large`,
  `attachment_image_resize_failed`, `attachment_image_invalid`) instead of failing the turn.
- **A model that rejects images**: the request is repeated once without them, with text notes in their place
  (`specs/provider-neutral-models.md`, "Images a model rejects").

## Retried turns

A retried turn does not duplicate the prompt or the reply: `tests/fixtures/retry-no-duplicate-real-app.row2083.mjs` (real app: the provider fails once, the retried request carries the prompt once, the reply shows once).

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2083/README.md`.
Real Electron: `tests/fixtures/image-downscale-real-app.row2083.mjs` (default 1568 px, and with
`ORVLET_FIXTURE_ORIGINAL=1` 2000 px; a 1000x600 image arrives unchanged; the Settings switch is saved), plus the
earlier `image-guard-real-app` and `retry-no-duplicate-real-app` fixtures.
