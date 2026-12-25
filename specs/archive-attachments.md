# Archive attachments (row 2503)

A zip attachment is inspected from its central directory without extracting anything (`packages/shared/src/archive-attachment-guard.ts`).
It is refused, with a plain message, when it is unreadable, holds more than 5,000 entries, expands past 512 MB, has an entry compressing
more than 200:1 (bomb), contains another archive, or has an entry path that is absolute or contains `..`. Otherwise the model receives a
listing of up to 200 entries with sizes.

Executed: `pnpm exec tsx --test packages/shared/test/archive-attachment-guard.row2503.test.ts` -> 5 pass (real `zip` and Python `zipfile` archives:
normal, 50 MB-of-zeros bomb, nested, `../evil.txt`, non-zip and entry cap).
The composer intake (attach button, paste, drop) now refuses unsafe zips with a toast naming the reason (useComposerAttachments.ts). Not done: giving the model the entry listing, folder attachments, and a real Electron run.

## Composer wiring (2026-11-02)

- The composer's file input takes a zip as **one attachment whose content is the entry listing** (`describeArchiveForAttachment`),
  not the archive bytes. `Add → Attach a folder…` opens Chromium's directory picker; the chosen folder becomes one attachment
  holding `listFolderForAttachment`'s listing (name, relative path and size per file, sorted, first 200 listed). Nothing is read
  from disk for either listing: the zip central directory and Chromium's file metadata supply it.
- Refusals keep their reason in a composer toast: an archive bomb, a nested archive, a path outside the folder, more than 5,000
  entries, more than 512 MB expanded (zip) or on disk (folder), and a non-zip file that is not readable. A refused pick adds no chip.
- The model sees the listing in the attachment text; the real-app fixture checks the next request's messages for the zip and
  folder entry names.

Executed: `node --import tsx tests/fixtures/composer-archive-folder-real-app.row2503.mjs` in the source Electron app on a
disposable profile (receipt in `docs/parity-workstreams/receipts/w131-20261102/2503/`).
