# Effort slider with cost-toned levels (row 2103)

The composer's thinking-level control (`ThoughtLevelCycleControl`) offers a slider over the selected model's
declared reasoning levels. The levels still come only from the model (`resolveModelThoughtOption`); nothing is
offered that the model does not declare, and choosing a level uses the same `onSelectThought` call as before.

## Behaviour

- **Slider** (`interactionMode="slider"`, used by the composer toolbar; Settings pages keep their select):
  clicking the control opens a popover with a range input (one step per declared level, keyboard arrows move
  it, `aria-valuetext` is the level name), the level's name beside the title, and every level labelled under
  the track.
- **Costly levels** (`effortSliderModel.ts`): a level named `xhigh`, `extra high`, `max` or `ultra`, or the
  top level of a scale with three or more thinking levels. While the slider is on a costly level its name and
  the track take the warm tone and a caption says "Higher effort uses more tokens and takes longer."; the
  labels of the costly levels are warm all the time. "Off" and "no thinking" levels are never costly.
- **Reset to default**: a footer button selects the model's default level (the level a newly selected model
  starts on, its highest declared level, or a level named `default`); it is disabled while that level is
  already selected, and absent when the model has no such level.
- **Bars on the pill**: the control's pill shows one bar per thinking level, lit up to the current one (none
  for off or no choice), in the warm tone on a costly level (`data-effort-bars="2/3"`). The bars replace the
  single progress bar the pill had.
- The cycle shortcut (`cycleThoughtLevel`) and the other places that use the control are unchanged.

## Not in this build

- The bars are on the thinking-level pill beside the model name, not on the model name button itself.

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2103/README.md`.
Not run: a real Electron window.
