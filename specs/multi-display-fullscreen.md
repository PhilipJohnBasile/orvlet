# Multiple displays and full-screen control

This behavior is specified in `specs/computer-use.md`:

- **Displays**: `listDisplays` and `moveWindowToDisplay` (tools `computer_use_list_displays` and
  `computer_use_move_to_display`).
- **Full screen**: `setFullScreen` (tool `computer_use_set_full_screen`, helper protocol 3), which
  sets the window's `AXFullScreen` attribute.
- **Drag bounds**: "Drag bounds" (a drag must start inside the target window and end on a display).

Verification with the real helper, a second display and a real window:
`tests/computer-use-real-full-screen.test.ts` (see `specs/computer-use.md`, verification item 11).

Virtual displays and control while the screen is locked are not supported; see
`specs/locked-screen-computer-use.md`. The earlier work-in-progress simulation this file described
was removed on 2026-09-29.
