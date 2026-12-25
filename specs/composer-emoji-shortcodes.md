# Composer emoji shortcodes (row 1914)

- Typing a completed `:name:` at the caret in the composer replaces it with the emoji
  (`registerEmojiShortcodeReplacement`, a Lexical text-node transform in
  `packages/ui/src/prompt-editor/EmojiShortcodePlugin.tsx`). The shortcode must start the text or follow
  whitespace or an opening bracket or quote, so `http://x:80:` and `10:30:` are untouched, and the name
  must be one of the built-in shortcodes (`packages/shared/src/emojiShortcodes.ts`, about 300 common
  names such as `heart`, `rocket`, `tada`, `+1`).
- A partial `:he` (two or more name characters after a word-start colon) opens a suggestion list above
  the composer: prefix matches first (an exact name leads), then names that contain the text, at most
  eight. Arrow keys move, Enter or Tab inserts the emoji in place of the partial text, Escape closes,
  a click inserts. With the list closed those keys keep their usual meaning, so Enter still sends.
- Setting `composerEmojiShortcodes` (Settings, General, Tasks: **Emoji shortcodes**, default on). Off
  disables both the replacement and the list; a failed write leaves the draft and the stored value
  unchanged.
- Nothing is sent to another host; the table is local.

Tests: `packages/ui/test/emojiShortcodes.row1914.test.ts` (shortcode parsing, suggestions, the transform
in a headless Lexical editor, the settings schema). The popup and settings row are not covered by a
mounted-DOM test.
