// Effort slider with cost-toned levels (specs/effort-slider.md, row 2103): the model, the slider popover and
// the composer's thinking-level control in slider mode. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/effortSlider.row2103.test.tsx
import { testDom } from "./domGlobals.js";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletConfigOption } from "@orvlet/shared";
import { buildEffortStops, effortBars, resetValue } from "../src/chat-input-toolbar/effortSliderModel.js";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const labelled = (...values: string[]) => values.map((value) => ({ value, label: value[0]!.toUpperCase() + value.slice(1) }));

test("the top level of a scale of three or more, and xhigh, max and ultra, are costly; off never is", () => {
  assert.deepEqual(buildEffortStops(labelled("low", "medium", "high")).map((stop) => stop.costly), [false, false, true]);
  assert.deepEqual(buildEffortStops(labelled("off", "low", "medium", "high", "xhigh")).map((stop) => stop.costly), [false, false, false, false, true]);
  assert.deepEqual(buildEffortStops(labelled("low", "max")).map((stop) => stop.costly), [false, true], "max is costly even on a short scale");
  assert.deepEqual(buildEffortStops(labelled("on", "off")).map((stop) => stop.costly), [false, false], "a two-level scale has no costly top");
});

test("bars count the thinking levels up to the current one; off, unknown and empty are zero", () => {
  const stops = buildEffortStops(labelled("off", "low", "medium", "high"));
  assert.deepEqual(effortBars(stops, "medium"), { lit: 2, total: 3 });
  assert.deepEqual(effortBars(stops, "high"), { lit: 3, total: 3 });
  assert.deepEqual(effortBars(stops, "off"), { lit: 0, total: 3 });
  assert.deepEqual(effortBars(stops, ""), { lit: 0, total: 3 });
});

test("reset goes to the model's default level when it is a stop, else to a 'default' stop, else nowhere", () => {
  const stops = buildEffortStops(labelled("low", "medium", "high"));
  assert.equal(resetValue(stops, "high"), "high");
  assert.equal(resetValue(stops, "bogus"), undefined);
  assert.equal(resetValue(buildEffortStops(labelled("default", "low", "high")), undefined), "default");
});

const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.tsx");
const { ThoughtLevelCycleControl } = await import("../src/chat-input-toolbar/ThoughtLevelCycleControl.js");

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const doc = testDom.window.document;

function option(current: string): OrvletConfigOption {
  return {
    id: "thought_level",
    name: "Thought Level",
    category: "thought_level",
    type: "select",
    currentValue: current,
    options: ["low", "medium", "high"].map((value) => ({ value, name: value })),
  };
}

test("the composer control as a slider: labelled stops, a warm tone and caption on the costliest level, and reset", async () => {
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const { useOrvletIntl } = await import("../src/i18n/IntlProvider.tsx");
  const changes: string[] = [];
  const root = createRoot(doc.getElementById("root")!);
  function Control() {
    const { intl } = useOrvletIntl();
    const [value, setValue] = React.useState("medium");
    return (
      <ThoughtLevelCycleControl
        interactionMode="slider"
        option={option(value)}
        intl={intl}
        triggerRef={{ current: null }}
        modelDefaultLevel="high"
        onValueChange={(next) => {
          changes.push(next);
          setValue(next);
        }}
      />
    );
  }
  const move = async (slider: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(slider, value);
      slider.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
      slider.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
    });
    await flush();
  };
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <TooltipProvider>
            <Control />
          </TooltipProvider>
        </OrvletIntlProvider>,
      ),
    );
    await flush();
    const trigger = doc.querySelector<HTMLElement>("[data-testid='chat-thought-level-select-trigger']")!;
    assert.ok(trigger, "the trigger keeps its test id");
    assert.equal(trigger.querySelector("[data-effort-bars]")?.getAttribute("data-effort-bars"), "2/3", "the pill's bars show medium of three");
    await act(async () => trigger.click());
    await flush();
    const slider = doc.querySelector<HTMLInputElement>("[data-testid='effort-slider'] input[type='range']")!;
    assert.ok(slider);
    assert.equal(slider.max, "2");
    assert.equal(slider.value, "1");
    assert.equal(doc.querySelector("[data-testid='effort-slider-cost']"), null, "no caption on a cheap level");
    assert.deepEqual([...doc.querySelectorAll("[data-testid='effort-slider'] ol li")].map((node) => node.textContent), ["Low", "Medium", "High"]);
    await move(slider, "2");
    assert.deepEqual(changes, ["high"]);
    const litBars = [...trigger.querySelectorAll("[data-effort-bars] > span")].map((bar) => bar.className);
    assert.equal(litBars.length, 3);
    assert.ok(litBars.every((className) => className.includes("bg-warning")), "all three bars are warm at the costliest level");
    assert.match(doc.querySelector("[data-testid='effort-slider-cost']")?.textContent ?? "", /more tokens/);
    assert.match(doc.querySelector("[data-testid='effort-slider-value']")?.className ?? "", /text-warning/);
    await move(slider, "0");
    await act(async () => doc.querySelector<HTMLElement>("[data-testid='effort-slider-reset']")!.click());
    await flush();
    assert.deepEqual(changes, ["high", "low", "high"]);
  } finally {
    await act(async () => root.unmount());
  }
});
