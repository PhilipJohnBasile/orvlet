# Attachments of any file type (row 2510)

The composer accepts a file of any type, up to **20 MB** (`FILE_ATTACHMENT_MAX_BYTES`, `lib/fileAttachmentGuard.ts`).
A larger file is refused with a toast: "<name> is 24 MB, more than the 20 MB limit for attachments."; the rest of the
same drop still attaches. A file type the model cannot read inline is not refused: it joins the message as a file
reference carrying its local path (`attachmentRef.ref`), so the agent can open it with its tools. Images and zip
files keep their stricter checks (`specs/image-attachment-guard.md`, `specs/archive-attachments.md`).
Files chosen by the native path picker are referenced by path and are not read by the renderer.

Executed: real Electron run 2026-11-01 (`tests/fixtures/attachment-any-type-limit.row2510.mjs`, receipt `docs/parity-workstreams/receipts/p4-spec-20261030/row2510`): a 21 MB file is refused with the limit toast, 1 MB and 3 MB files attach and reach the model.
