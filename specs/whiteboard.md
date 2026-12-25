# Whiteboard

## Goal

A user can sketch in a side-pane whiteboard and hand the sketch to the agent as an image, the same
way as an attached screenshot. Nothing is uploaded except as part of the model request the user
sends.

## Behavior

- **Open.** The side pane's **+** menu and its empty "Open a tab" launcher have **Whiteboard**
  (`data-side-pane-add-item="whiteboard"`, `data-side-pane-open-tab-item="whiteboard"`). Each
  choice creates a new board named "Whiteboard N" (the first unused number in the workspace) and
  opens it as a tab (`openWhiteboardSidePane`). Before 2026-09-29 both entries were commented out,
  so no board could be created.
- **Draw.** A 1280×800 white canvas with a pen (six colors and a width) and an eraser, Undo, Redo
  and Clear; the board can be renamed. Strokes are recorded as points and redrawn at the display's
  pixel ratio.
- **Add to chat.** **Add to chat** exports the board as a PNG (`<board name>.png`, drawn at 1280×800
  on a white background) and adds it to the composer of the workspace that owns the board
  (`orvlet:add-whiteboard-to-chat`, matched by `workspaceIdentity?.trim() || workspacePath`, so a
  board never lands in another workspace's composer). `@` in the composer also lists the
  workspace's boards and attaches the chosen one the same way. The image is sent with the next
  message like any other image attachment.
- **Ownership.** Boards live in the renderer's `useWhiteboardStore`, keyed by workspace; they are
  kept while the window is open and are not written to disk. The composer owns the attachment once
  added.

## Verification

- `tests/fixtures/onboarding-whiteboard-ui.mjs` (real app, isolated profile, scripted
  model on 127.0.0.1): open a board from the side pane, draw a stroke with the mouse, **Add to
  chat**, send; the model request carries a PNG image whose pixels contain the stroke.
