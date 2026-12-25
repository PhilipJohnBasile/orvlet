# Add a skill from a folder, zip or URL (row 2623)

**Settings → Skills → Add from folder, zip or URL…** adds one skill to the user skills folder
(`~/.orvlet/skills/<name>`) after a review. Orvlet ships no skill catalog and contacts no host unless the
user types a URL.

## Sources

- **Folder**: a folder that holds `SKILL.md` at its top (or exactly one sub-folder that does).
- **Zip file**: a local `.zip` with the same layout. Entry names are checked before extraction (no absolute
  path, no `..`, no symbolic link); extraction goes to a private temporary folder.
- **GitHub folder URL** `https://github.com/<owner>/<repo>/tree/<ref>/<folder>`: the repository archive for
  that ref is downloaded once (single attempt, no retry, 50 MB cap, 120 s timeout), then only `<folder>` is used.
- **https link to a `.zip`**: same download rules. Only `https`; credentials in the URL, loopback, IP-literal,
  `.local` and `.internal` hosts are refused; a redirect away from `https` fails.

## Review before anything is written

`inspectSkillImport` (Local Host, `ISkillsService`) stages the files in a temporary folder and returns the
skill name and description (front matter of `SKILL.md`; the name must match `[a-z0-9][a-z0-9._-]{0,63}`), every
file with its size, the **commands** it contains, warnings and whether a skill with that name already exists.
Commands are: script files (by extension or executable bit), files starting with `#!`, and every non-empty line of
a shell code block in a Markdown file. Limits: 500 files, 2 MB per scanned file, 20 MB in total; symbolic links
anywhere refuse the import. Inspection writes nothing to the skills folder.

The dialog shows the commands and the files; **Install skill** (or **Replace skill** when the name exists, with a
visible notice) calls `installSkillImport`, which copies the staged folder next to the target and renames it
into place. **Cancel** or closing the dialog discards the staging folder. A review that is no longer staged
fails with "no longer available".

## Not covered

Plugin-provided skills, workspace-scope install, and remote Hosts (the button is hidden for a remote
workspace). Skills are not run or trusted by being imported: the usual tool approvals still apply.

## Verification

- `packages/services/test/skillImport.test.ts`: pure rules, folder review then install, replace, zip and GitHub
  URL (fake download), links, missing `SKILL.md`, bad names and non-https refusals.
- `tests/fixtures/skill-import-real-app.row2623.mjs`: real Electron app, folder source, review then install.

## Copy a discovered project skill

Skills settings can copy a discovered workspace skill into the same project's common
`.orvlet/skills` directory. The action shows the exact source and destination and sends the
original skill ID and workspace identity to the selected Host's skills service. The Host owns the
write and refuses an existing destination. Settings refreshes that workspace's catalog after success.
