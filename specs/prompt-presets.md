# Prompt presets (`/presets`)

Ten numbered slots that hold reusable prompts or slash commands, inserted into the composer from a
keyboard menu or by number. Local only: nothing is sent to a model or a service when a preset is
saved, opened or inserted.

## Orvlet favorites

**Find a 10× improvement** is built in. Open `/presets` and choose it above the ten personal
slots, or select or submit `/10x` in the composer. The slash menu replaces only its command
token. The dialog appends the favorite to any existing draft on a new line. All paths leave
the text editable and unsent. Inserting either command works before a provider is ready.
Submitting `/10x` with extra instructions keeps those instructions below the question.
The editor represents a single newline as a line break and a blank line as a paragraph
boundary. The draft keeps those breaks when it is edited and sent.
No slot is reserved, initialized or changed. A CLI, custom command or bound agent that owns
`10x` takes precedence in the menu and on submit, regardless of case. Only a command
from the active session can take over the shortcut. The favorite stays in the dialog without
the shortcut badge. Press Up from slot 1 to reach the favorite, then Enter to insert it.

The prompt preserves the original question about an engineer friend and asks the agent
to investigate without assuming where the improvement lies. It asks for a measurement,
an experiment and tradeoffs, and allows an honest result below 10×. The text is available
even with the built-in working method disabled.

## Storage (one owner)

- The slots are an application setting, `promptPresets` (`AppSettings`, the settings file the
  setting service owns): an array of exactly ten entries, slot 1 first, each a string or `null` for
  an empty slot. `normalizePromptPresets` (`packages/shared/src/prompt-presets.ts`) reads any stored
  value into that shape: a missing, malformed or wrong-length value becomes ten empty slots plus
  whatever valid strings it held at their positions; text is cut to 8,000 characters
  (`PROMPT_PRESET_MAX_CHARS`); text that is only whitespace is an empty slot.
- Every change writes the whole ten-slot array through `useSettings().update({ promptPresets })`;
  the renderer keeps no second copy. Absent means ten empty slots. Rolling back to an older build
  ignores the key.

## Inserting

- `/presets` (the composer's `/` menu, "Insert a saved prompt from your ten numbered presets")
  opens the **Prompt presets** dialog, a list of slots 1 to 10 (shown as `1` … `9`, `0` for slot 10)
  with the first line of each saved text.
  - Keyboard: Up and Down (or Tab) move between slots; Enter inserts the selected slot; the digit
    keys `1` to `9` insert slots 1 to 9 and `0` inserts slot 10; Escape closes. An empty slot cannot
    be inserted ("Slot N is empty").
  - Each row also has **Insert**, **Save draft here** (stores the composer's current text in that
    slot, replacing what it held; disabled while the composer is empty), **Edit** (an inline text
    area with Save and Cancel) and **Clear**.
- `/presets <n>` sent from the composer (n from 1 to 10) inserts slot n without opening the dialog.
  Any other argument shows "Usage: /presets [1-10]" and nothing changes. An empty slot shows "Preset
  N is empty. Open /presets to save one." and the composer keeps the command.
- **Insert** replaces an empty composer with the preset text; when the composer already holds text,
  the preset is added on a new line after it. The text is inserted, never sent: a preset that is a
  slash command (for example `/review`) runs only when the user sends it, through the ordinary
  command path. The composer is focused afterwards.
- A same-named CLI or custom command (`presets`) wins, as for every app command.

## Verification

- `packages/shared/test/promptPresets.row1753.test.ts`: normalization (shape, length, cut, blank
  slots), slot keys (`1`…`9`, `0`), setting and clearing a slot, the insert composition, and the
  `/presets` argument parser.
- `packages/ui/test/promptPresetsPanel.row1753.test.tsx` (jsdom): the panel lists ten slots, digit
  keys and Enter insert, an empty slot refuses, Save draft here stores the composer text, Edit and
  Clear write the ten-slot array, and the settings schema keeps the array across a parse.

## Real-app proof (row 2421)

Row 2421 (ten numbered reusable prompt and slash-command presets opened from a keyboard menu) is the behaviour
this spec already describes (row 1753), so it is closed by an audit plus a run in the source app. Clause map:

| Row text | Where |
| --- | --- |
| Ten numbered slots | `PROMPT_PRESET_SLOT_COUNT` and the slot list in `packages/ui/src/prompt-presets/PromptPresetsDialog.tsx`; shape in `packages/shared/src/prompt-presets.ts` |
| Hold reusable prompts or slash commands | any text up to 8,000 characters; a text such as `/review ...` is inserted, never run |
| Open from a keyboard menu | `/presets` in the composer's `/` menu (`usePromptPresetCommands.tsx`), Up/Down/Enter, digits `1` to `9` and `0`, `/presets <n>` |

Executed: `tests/fixtures/prompt-presets-real-app.row2421.mjs` in the source Electron app on a disposable profile with a
scripted loopback model: the menu lists ten slots keyed 1 to 9 then 0; a slash command is saved in slot 1 and a plain
prompt in slot 10 and both reach the settings file; Arrow Down then Enter on an empty slot says so; pressing `0` inserts
slot 10 and closes the menu without sending; `/presets 1` inserts the slash command without running it; the inserted
prompt is sent only when the user sends it; the slots survive a full restart. Not covered: slots synced between
machines (they are local settings).
