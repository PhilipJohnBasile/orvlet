# Files folder (ledger row 2517)

Files an agent generates land in a visible Files folder whose location the user chooses, and the app lists them in place.

## Files folder

- Setting `filesFolder`: an absolute path (a leading `~` expands to the home folder). Empty or
  relative values mean the default `~/Documents/Orvlet Files`. `normalizeFilesFolderSetting` and
  `resolveFilesFolder` (`packages/services/src/files-folder/filesFolder.ts`) apply this; nothing
  else in the user's data is reset. The value is stored in the ordinary app settings file.
- `ensureFilesFolder` creates the folder on first use; it is a normal visible folder outside any
  workspace and is never deleted by the app.
- `listFilesFolder` lists regular files in place (no symlinks followed, hidden entries skipped,
  depth <= 6, <= 500 entries), newest first, with size and modified time. `isInsideFilesFolder`
  tells whether a path belongs to it.
- `resolveAndListFilesFolder(setting)` is the host operation behind the UI: it resolves the setting,
  creates the folder when missing and returns `{folder, files}`.

## Where the user sees it

- **Settings → Files folder** (`settings/FilesFolderSection.tsx`, section id `filesFolder`): the
  resolved absolute location, **Choose folder…** (the native directory picker writes the setting),
  **Use default**, **Open in Finder**, **Refresh**, and the folder's files listed in place with
  size, modified time, **Open** and **Reveal**. An empty folder has its own message.
- **Side panel landing → Files folder** (`app-shell/WorkbenchToolsLanding.tsx`): the first five
  files with "and N more"; a file opens in the side pane's code viewer, and **Open folder** reveals
  the folder. This is the same folder Settings chooses.
- **Outputs → Save to Files folder** (`deliverables/TaskOutputsDialog.tsx`): the agent's generated
  outputs of the open task are written into a task-named subfolder of the chosen Files folder
  through the existing `ITaskOutputService.saveTaskOutputsToFolder` path (the ordinary **Save to
  folder…** picker stays). The toast names the folder and offers **Reveal in Finder**.

## Host bridge

`IPlatformService.ensureFilesFolder(setting)` and `listFilesFolder(setting)` are desktop-only
optional methods, implemented by preload/IPC (`PlatformChannels.EnsureFilesFolder`,
`ListFilesFolder`) in Main with the service above. The web app omits them and says the Files folder
is available in the desktop app.

## Verification

`node --import tsx --test packages/services/test/filesFolder.test.ts`

Executed: `node --import tsx --test packages/services/test/filesFolder.test.ts` (3 pass);
the real-app run in `docs/parity-workstreams/receipts/w123-20261102/row2507/receipt.json`
(one fixture proves rows 2507, 2509 and 2517) chooses a folder, saves an agent's outputs there and
lists them in Settings and the side panel.
