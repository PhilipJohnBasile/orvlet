# Hover-warm and idle preload of the editor (row 2110)

`editorWarm.ts` shares one memoized import of the lazy file editor chunk with `PreviewPane`
(`loadFileEditorModule`). Resting the pointer on a file row for 150 ms, or focusing it, starts that
import (`createHoverWarm`; directories and deleted rows do not warm). The file tree schedules an idle-time preload
(`scheduleShellPreload`, `requestIdleCallback` with a 4 s timeout, or a 1 s timer) only after
its first root listing has finished, so the tree's first paint is not blocked. Failures are
ignored; the real open reports them.

## Executed
- `cd packages/ui && pnpm exec tsx --test test/editorWarm.row2110.test.ts` (3 pass: 150 ms rest, focus, idle preload after the first listing)
- Real Electron: `tests/fixtures/preview-polish-real-app.row2079.mjs`: the editor chunk was not requested before the tree existed and was requested after its first listing (request events watched from outside).

## Not run
- The 150 ms hover timer was not observed in the app (the idle preload usually runs first); it is covered by the unit test.
