# What's new

## Goal

Show the installed version, its build and the release notes for that version, from a file bundled
with the app. Reference: the upstream product's update status and release notes view. Opening the page never checks for,
downloads or installs updates and never forces one; a manual check of the signed release feed runs when the user clicks
**Check for updates**, and the app also checks on a schedule unless the user turns that off or works offline
(`specs/manual-in-app-updates.md`, row 2609).

## Behavior

- **Where:** Settings → **What's new** (`whatsNew`, desktop only, last in the Data group). Help →
  **What's New** opens this page in the window (it used to open the online release list).
- **Version and build:** from the About snapshot (`createAboutSnapshot`): version, build commit (first
  12 characters), build time, Electron, Chromium and Node.js versions. Unknown values are left out.
- **Release notes:** `packages/desktop/release-notes/RELEASE-NOTES.md`, bundled at
  `Contents/Resources/release-notes/RELEASE-NOTES.md` (development builds read the source file).
  Sections start with `## <version>` (an optional `v` is ignored); HTML comments are ignored; the
  newest version comes first. The page shows the section for the installed version; when there is
  none, it shows the newest section and says the installed version has no notes in this build.
  Files over 512 KiB, missing or unreadable files, or files without version sections are reported
  in one sentence instead. Rendering uses the conversation Markdown renderer (remote images are
  click-to-load there).
- **Updates:** **Check for updates** (one signed-feed check per click; `specs/manual-in-app-updates.md`)
  and **All releases…**, which opens the project's release page in the browser only when clicked.
  `WhatsNewInfo.updates` stays `"none"`: reading this page never checks anything.
- **No network when the page opens:** Main reads one local file (`packages/desktop/src/main/whatsNew.ts`) on request
  over `orvlet:whats-new-get`. Nothing is fetched at startup or when the page opens.

## Release notes discipline

Each release adds a section for its version before it is packaged. Notes describe what the release
contains; nothing is claimed that was not built and verified. `pnpm run test:release` runs
`tests/whats-new.test.ts`, which fails when the bundled file has no section for the version in
`package.json`, so a version bump cannot be packaged ahead of its notes.

## Verification

- `tests/whats-new.test.ts` (runs in `pnpm run test:release`): section parsing, choosing the
  installed version or the newest marked as not matching, the bundled file has a section for the
  version in `package.json`, missing / empty / oversized files, unknown build facts left out,
  packaged and development paths.
- `packages/ui/test/settingsStructure.test.ts`: the section's place and desktop-only visibility.
- Real app (isolated profile): Settings → What's new shows the version and the notes.
