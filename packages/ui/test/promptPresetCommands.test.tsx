import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { TENFOLD_PROMPT } from "@orvlet/shared/prompt-presets";
import type { PromptPresetsPanelProps } from "../src/prompt-presets/PromptPresetsDialog.js";

const slots = Array.from({ length: 10 }, (_, i) => "Saved prompt " + (i + 1));
mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: { useSettings: () => ({ settings: { promptPresets: slots }, update: () => assert.fail("unexpected write") }) },
});
const { usePromptPresetCommands } = await import("../src/prompt-presets/usePromptPresetCommands.js");

test("favorite expands locally, keeps context and yields to bound commands even on submit", () => {
  const root = createRoot(testDom.window.document.createElement("div"));
  let current!: ReturnType<typeof usePromptPresetCommands>;
  const edits: string[] = [];
  function Probe({ cli, external }: { cli: string[]; external: string[] }) {
    current = usePromptPresetCommands({
      cliSlashCommandNames: new Set(cli),
      externalCommands: external.map((name) => ({ name })),
      draftText: "Current draft",
      setComposerText: (text) => edits.push(text),
    });
    return null;
  }
  function bind(cli: string[], external: string[]) {
    act(() => root.render(createElement(Probe, { cli, external })));
    return (current.dialog as ReactElement<PromptPresetsPanelProps>).props;
  }
  try {
    const initial = bind([], ["$10x"]);
    assert.equal(initial.showFavoriteShortcut, true);
    assert.equal(current.isLocalCommand("/presets"), true);
    assert.equal(current.isLocalCommand("/10x"), true);
    assert.equal(current.isLocalCommand("/10xyz"), false);
    assert.equal(current.appCommands.find((c) => c.value === "10x")?.insertText, TENFOLD_PROMPT.text);
    const cmd = current.handleCommandText("/10X Check startup.");
    assert.ok(cmd && typeof cmd === "object" && cmd.kind === "local");
    assert.deepEqual(edits, []);
    act(() => cmd.run());
    assert.deepEqual(edits, [TENFOLD_PROMPT.text + "\nCheck startup."]);
    for (const props of [() => bind(["10x"], []), () => bind([], ["/10x"]), () => bind([], ["10X"])]) {
      const dialog = props();
      assert.equal(dialog.showFavoriteShortcut, false);
      assert.equal(current.appCommands.some((c) => c.value === "10x"), false);
      assert.equal(current.isLocalCommand("/10x "), false);
      assert.equal(current.handleCommandText("/10x "), null);
      act(() => dialog.onInsertFavorite!(TENFOLD_PROMPT.text));
      assert.equal(edits.at(-1), "Current draft\n" + TENFOLD_PROMPT.text);
    }
    bind([], ["presets"]);
    assert.equal(current.handleCommandText("/presets"), null);
    assert.equal(current.isLocalCommand("/10x"), true);
  } finally {
    act(() => root.unmount());
  }
});
