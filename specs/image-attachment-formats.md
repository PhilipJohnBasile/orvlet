# Image attachment formats (row 1938, extends row 851)

PNG, JPEG, GIF and WebP are the image formats a task accepts as attachments, by paste, drop or the
attach button (`packages/ui/src/v4/composer/useComposerAttachments.ts`) and by local path in the
runtime (`runtime/helpers/attachment-media-resolver.ts`, `inline-media-resolver.ts`).

- `imageAttachmentFormatProblem` in `@orvlet/shared` (`imageAttachmentFormats.ts`) returns one English
  sentence for an image-like file in any other format (SVG, BMP, TIFF, HEIC/HEIF, AVIF, ICO, JPEG XL,
  Photoshop, or an unknown `image/*` type with no supported extension), naming the format and the four
  that work, or `undefined`.
- The composer refuses such a file before it is added: no chip is created, the object URL is revoked and
  the sentence is shown in the attachment error line and as a warning toast.
- A runtime attachment of an unsupported image format (a CLI or API caller, or a path that reached the
  runtime another way) is not sent as bytes: the model gets the text block `[Attachment not sent: <sentence>]`
  and the attachment metadata records `errorCode: "attachment_image_format_unsupported"`.
- GIF and WebP go through the same resize/compress path as PNG and JPEG; animated images are sent as
  the provider receives them.

Tests: `apps/orvlet-cli/packages/core/test/image-attachment-formats.row1938.test.ts`.
