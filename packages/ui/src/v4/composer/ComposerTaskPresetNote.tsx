// Row 2927 (specs/task-knob-tuning.md): the composer names the preset this draft will apply and
// lists every changed knob with its measured effect. "Use model defaults" is for this message only.
// It is the control of the "Task preset" row in the composer's Options panel
// (specs/composer-controls.md, "Control grouping"), so it carries no box of its own.
import type { ComposerTaskKnobView } from "./composerTaskPreset.js";

export function ComposerTaskPresetNote(props: {
  presetName: string;
  knobs: readonly ComposerTaskKnobView[];
  usingDefaults: boolean;
  onUseModelDefaults: () => void;
  onUseTunedPreset: () => void;
}) {
  return (
    <div
      data-testid="composer-task-preset"
      data-using-defaults={props.usingDefaults ? "true" : "false"}
      className="flex min-w-0 max-w-52 flex-col items-end gap-0.5 py-0.5 text-right text-ui-sm text-foreground-subtle"
    >
      <span className="font-medium text-foreground">
        {props.usingDefaults ? "Model card defaults" : props.presetName}
      </span>
      {props.usingDefaults ? null : (
        <ul className="m-0 list-none space-y-0.5 p-0">
          {props.knobs.map((knob) => (
            <li key={knob.knob} data-testid={`composer-task-knob-${knob.knob}`}>
              {`${knob.label} ${knob.valueText}: ${knob.effectText}`}
            </li>
          ))}
        </ul>
      )}
      <button
        type="button"
        data-testid="composer-task-preset-choice"
        className="w-fit text-right text-foreground underline-offset-2 hover:underline"
        onClick={props.usingDefaults ? props.onUseTunedPreset : props.onUseModelDefaults}
      >
        {props.usingDefaults ? "Use tuned preset" : "Use model defaults"}
      </button>
    </div>
  );
}
