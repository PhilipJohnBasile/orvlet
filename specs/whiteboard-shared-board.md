# Shared editable canvas board (row 2370)

The user and the assistant edit one drawn board (`specs/whiteboard.md`), and the board exports to PNG, SVG and an editable file, all stored locally with the session.

## Board file

The editable file is JSON, `orvlet-whiteboard` version 1: `{ format, version, id, name, width, height, strokes[], shapes[], updatedAt }`. `strokes` are the existing pen and eraser strokes. `shapes` are what the assistant draws: `rect`, `ellipse`, `line`, `text` (position, size, colour, optional fill, text at most 500 characters). Limits: 2,000 strokes, 500 shapes, 20,000 points per stroke, 5 MiB file. Reading validates everything (`parseWhiteboardFile`) and refuses a file that is not one, never partially.

## Exports

- **PNG:** unchanged (Add to chat, 1280 by 800 on white).
- **SVG:** `whiteboardToSvg` writes a self-contained SVG of the same size: white background, one `polyline` per pen stroke (the eraser strokes as white polylines), then the shapes in order. Text is escaped; colours must be `#rgb` or `#rrggbb`.
- **Editable file:** the board file above; opening it restores the board for further editing.

## Assistant edits

The assistant edits through a list of operations applied atomically by `applyBoardOperations`: `addShape`, `updateShape`, `removeShape`, `clearShapes`. An operation that is invalid, out of the canvas or past a limit rejects the whole list with a sentence naming the first problem; nothing is half-applied. The user's strokes are never changed by the assistant. Each operation list is one undo step.

## Pieces

Pure module `packages/shared/src/whiteboardBoard.ts` (types, validation, SVG, file, operations), imported as `@orvlet/shared/whiteboard-board` by the pane, the store and the assistant tool. Not built here: the assistant tool that calls it, storing boards with the session on disk, the Export menu in the pane, and drawing shapes on the canvas.
