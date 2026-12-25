# Open source licenses viewer (row 3130)

Settings → About (the "What's new" page) lists the third-party packages shipped with Orvlet so a user
can read each licence without leaving the app and without a network.

## Behavior

- Source: the generated `THIRD-PARTY-NOTICES.md` (`node scripts/licenses.mjs notices`). Packaged, it is
  `Contents/Resources/THIRD-PARTY-NOTICES.md` (`packages/desktop/electron-builder.config.js`);
  unpackaged, the repository root. Main reads and parses it once (`packages/desktop/src/main/openSourceLicenses.ts`,
  `packages/shared/src/open-source-licenses.ts`). No request is made.
- The list shows each npm package with its version and licence id, each copied source component with its
  licence, and each embedded native/WASM component ("See notice"), with the component kind. Entries are
  searchable (name, version, licence id, component; every word must match).
- Selecting an entry shows its full notice text(s) with the file each came from; an entry without a
  text says so. A missing, oversized or unreadable notices file gives an empty list, not an error dialog.
- The page keeps the first 200 matches visible and says so; searching narrows the list.

## Verification

- `packages/shared/test/open-source-licenses.test.ts`: parses the real generated notices file.
- `tests/fixtures/open-source-licenses-real-app.row3130.mjs`: real Electron window, search and detail view.
