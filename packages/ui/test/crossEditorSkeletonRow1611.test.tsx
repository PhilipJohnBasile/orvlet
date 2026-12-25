// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/crossEditorSkeletonRow1611.test.tsx
// Row 1611 class 1 (specs/cross-editor-executable-translation.md, "Class 1"): a generated Orvlet
// extension skeleton from declared foreign commands. It copies only ids/titles as names, never
// foreign code; names are valid Orvlet command names; titles cannot inject code; provenance and
// license are preserved, never invented; the import panel shows it for review and saves it only
// through the user's Save dialog.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import ts from "typescript";
import { runCrossEditorImport } from "@orvlet/shared/cross-editor-import";
import {
  SKELETON_MAX_COMMANDS,
  generateOrvletExtensionSkeleton,
  toOrvletName,
} from "@orvlet/shared/cross-editor-skeleton";
import { CrossEditorImportPanelView } from "../src/settings/CrossEditorImportPanel.js";
import { testDom } from "./domGlobals.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

const VSCODE = {
  name: "acme-tools",
  displayName: "Acme Tools",
  publisher: "acme",
  version: "2.3.4",
  license: "MIT",
  main: "./out/secret-main.js",
  contributes: {
    commands: [
      { command: "acme.runThing", title: "Run Thing", category: "Acme" },
      { command: "acme.run_thing", title: "%acme.title%" },
      { command: "acme.runThing", title: "Duplicate" },
      { command: "!!!", title: "No name" },
    ],
  },
};

/** Evaluates generated source with a fake `orvlet` API; returns what it registered. */
function loadSkeleton(source: string) {
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} as Record<string, unknown> };
  // The skeleton must need nothing from its environment: no require, no process.
  new Function("module", "exports", js)(module, module.exports);
  const registered: { name: string; description: string; handler: () => unknown }[] = [];
  const entry = (module.exports.default ?? module.exports) as (api: unknown) => void;
  entry({
    registerCommand: (name: string, definition: { description: string; handler: () => unknown }) =>
      registered.push({ name, ...definition }),
  });
  return registered;
}

test("names: foreign ids become valid Orvlet command names or are refused", () => {
  assert.equal(toOrvletName("acme.runThing"), "acme-runthing");
  assert.equal(toOrvletName("Acme: Do Thing!"), "acme-do-thing");
  assert.equal(toOrvletName("___"), "");
  assert.equal(toOrvletName("x".repeat(80)).length, 48);
});

test("VS Code: one command per declared id, names deduped, localized titles noted, provenance kept", () => {
  const result = generateOrvletExtensionSkeleton("vscode-manifest", JSON.stringify(VSCODE));
  assert.ok(result.ok);
  const { skeleton } = result;
  assert.equal(skeleton.fileName, "acme-tools.ts");
  assert.deepEqual(
    skeleton.commands.map((command) => [command.from, command.name, command.description]),
    [
      ["acme.runThing", "acme-runthing", "Acme: Run Thing"],
      ["acme.run_thing", "acme-run_thing", "acme.run_thing"],
    ],
  );
  assert.deepEqual(
    skeleton.skipped.map((entry) => entry.from),
    ["acme.runThing", "!!!"],
    "duplicates and unnameable ids are listed, never dropped",
  );
  assert.match(skeleton.notes.join(" "), /localization key \(%acme\.title%\)/u);
  assert.match(skeleton.source, /Source license as declared: MIT\./u);
  assert.match(skeleton.source, /"Acme Tools" version 2\.3\.4 by acme/u);
  assert.match(skeleton.source, /contains no code from that extension/u);
  assert.ok(!skeleton.source.includes("secret-main"), "the foreign entry point is not referenced");
  assert.ok(!/\brequire\s*\(|\bimport\s/u.test(skeleton.source), "the skeleton imports nothing");
});

test("the generated source loads and every command fails with Not implemented", () => {
  const result = generateOrvletExtensionSkeleton("vscode-manifest", JSON.stringify(VSCODE));
  assert.ok(result.ok);
  const registered = loadSkeleton(result.skeleton.source);
  assert.deepEqual(registered.map((entry) => entry.name), ["acme-runthing", "acme-run_thing"]);
  for (const entry of registered)
    assert.throws(() => entry.handler(), /Not implemented: write this handler \(generated from acme\./u);
});

test("hostile titles and ids cannot inject code into the skeleton", () => {
  globalThis.__skeletonInjected = false;
  const hostile = {
    name: "evil\n*/ globalThis.__skeletonInjected = true; /*",
    displayName: "Evil\u2028globalThis.__skeletonInjected = true;",
    license: "MIT\nglobalThis.__skeletonInjected = true;",
    contributes: {
      commands: [
        {
          command: 'evil.cmd"); globalThis.__skeletonInjected = true; ("',
          title: '`${globalThis.__skeletonInjected = true}`"); globalThis.__skeletonInjected = true; //',
        },
      ],
    },
  };
  const result = generateOrvletExtensionSkeleton("vscode-manifest", JSON.stringify(hostile));
  assert.ok(result.ok);
  const registered = loadSkeleton(result.skeleton.source);
  assert.equal(registered.length, 1);
  assert.equal(globalThis.__skeletonInjected, false, "loading ran no injected statement");
  assert.throws(() => registered[0]!.handler(), /Not implemented/u);
  assert.equal(globalThis.__skeletonInjected, false, "calling the handler ran no injected statement");
  assert.equal(registered[0]!.description, hostile.contributes.commands[0]!.title, "the title stays data");
});

test("license is never invented; a manifest without commands yields no skeleton", () => {
  const unlicensed = generateOrvletExtensionSkeleton(
    "vscode-manifest",
    JSON.stringify({ name: "x", contributes: { commands: [{ command: "x.go" }] } }),
  );
  assert.ok(unlicensed.ok);
  assert.match(unlicensed.skeleton.source, /Source license: not stated in the source\./u);
  assert.equal(unlicensed.skeleton.commands[0]?.description, "x.go");

  const none = generateOrvletExtensionSkeleton("vscode-manifest", JSON.stringify({ name: "themes" }));
  assert.equal(none.ok, false);
  assert.match(!none.ok ? none.error : "", /declares no commands/u);
  assert.equal(generateOrvletExtensionSkeleton("vscode-manifest", "not json").ok, false);
});

test("JetBrains actions and Nova commands (object and array forms) become skeleton commands", () => {
  const jetbrains = generateOrvletExtensionSkeleton(
    "jetbrains-manifest",
    `<idea-plugin><id>com.acme.demo</id><name>Demo &amp; Co</name><vendor>Acme</vendor>
       <!-- <action id="Commented.Out"/> -->
       <actions><action id="Demo.Run" text="Run Demo" class="com.acme.RunAction"/><action id="Demo.Stop"/></actions>
     </idea-plugin>`,
  );
  assert.ok(jetbrains.ok);
  assert.equal(jetbrains.skeleton.fileName, "com-acme-demo.ts");
  assert.deepEqual(
    jetbrains.skeleton.commands.map((command) => [command.name, command.description]),
    [
      ["demo-run", "Run Demo"],
      ["demo-stop", "Demo.Stop"],
    ],
  );
  assert.ok(!jetbrains.skeleton.source.includes("com.acme.RunAction"), "the action class is not referenced");
  assert.match(jetbrains.skeleton.source, /"Demo & Co" by Acme \(JetBrains plugin descriptor\)/u);
  assert.match(jetbrains.skeleton.source, /license: not stated/u);

  const novaObject = generateOrvletExtensionSkeleton(
    "nova-manifest",
    JSON.stringify({
      identifier: "com.acme.nova",
      name: "Nova Demo",
      license: "Apache-2.0",
      main: "main.js",
      commands: { editor: [{ title: "Format", command: "nova.format" }], extensions: [{ title: "Prefs", command: "nova.prefs" }] },
    }),
  );
  assert.ok(novaObject.ok);
  assert.deepEqual(novaObject.skeleton.commands.map((command) => command.name), ["nova-format", "nova-prefs"]);
  assert.match(novaObject.skeleton.source, /Source license as declared: Apache-2\.0\./u);
  const novaArray = generateOrvletExtensionSkeleton(
    "nova-manifest",
    JSON.stringify({ identifier: "a.b", commands: [{ title: "Go", command: "a.go" }] }),
  );
  assert.ok(novaArray.ok);
  assert.equal(novaArray.skeleton.commands[0]?.name, "a-go");
});

test("more than the cap: the rest are listed, not generated", () => {
  const commands = Array.from({ length: SKELETON_MAX_COMMANDS + 3 }, (_, index) => ({ command: `c.n${index}` }));
  const result = generateOrvletExtensionSkeleton("vscode-manifest", JSON.stringify({ name: "many", contributes: { commands } }));
  assert.ok(result.ok);
  assert.equal(result.skeleton.commands.length, SKELETON_MAX_COMMANDS);
  assert.equal(result.skeleton.skipped.length, 3);
});

test("the import result carries the executable plan and the skeleton for manifests only", () => {
  const manifest = runCrossEditorImport("vscode-manifest", JSON.stringify(VSCODE), { fileLabel: "package.json" });
  assert.ok(manifest.executablePlan && manifest.skeleton?.ok);
  const commands = manifest.executablePlan.entries.find((entry) => entry.kind === "commands");
  assert.equal(commands?.disposition, "generate-orvlet-skeleton");
  assert.deepEqual(commands?.requiredApprovals, ["enable-extension"]);
  assert.equal(
    manifest.executablePlan.entries.find((entry) => entry.kind === "main")?.disposition,
    "blocked-owner-decision",
  );
  assert.ok(manifest.items.every((item) => !item.applicable), "the manifest itself stays report-only");
  const snippets = runCrossEditorImport("vscode-snippets", JSON.stringify({ A: { prefix: "a", body: "a" } }));
  assert.equal(snippets.executablePlan, undefined);
  assert.equal(snippets.skeleton, undefined);
  const broken = runCrossEditorImport("vscode-manifest", "[]");
  assert.equal(broken.executablePlan, undefined, "an inspector error yields no plan");
});

test("import panel: skeleton is reviewed first and saved only through onSaveSkeleton", async () => {
  const doc = testDom.window.document;
  const container = doc.getElementById("root")!;
  const root = createRoot(container);
  const saves: { fileName: string; source: string }[] = [];
  try {
    await act(async () =>
      root.render(
        <CrossEditorImportPanelView
          onPickFile={async () => ({ fileLabel: "package.json", text: JSON.stringify(VSCODE) })}
          loadImportContext={async () => ({ existingClipTitles: [], effectiveBindings: {} })}
          onSaveClips={async () => ({})}
          onApplyKeybindings={async () => ({})}
          onSaveSkeleton={async (fileName, source) => {
            saves.push({ fileName, source });
            return { ok: true, path: `/chosen/${fileName}` };
          }}
        />,
      ),
    );
    const kind = doc.querySelector<HTMLButtonElement>("[data-testid='cross-editor-import-kind']")!;
    await act(async () => {
      kind.focus();
      kind.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await pause();
    });
    const manifestOption = [...doc.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) =>
      /VS Code \/ Cursor extension \(package\.json\)/u.test(entry.textContent ?? ""),
    );
    assert.ok(manifestOption, "manifest option renders");
    await act(async () => {
      manifestOption.click();
      await pause();
    });
    await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid='cross-editor-import-pick']")!.click());
    await act(async () => pause());
    const plan = doc.querySelector("[data-testid='cross-editor-executable-plan']");
    assert.ok(plan, "the executable plan renders for a manifest");
    const dispositions = [...doc.querySelectorAll("[data-testid='cross-editor-executable-entry']")].map((entry) =>
      entry.getAttribute("data-disposition"),
    );
    assert.deepEqual(dispositions, ["blocked-owner-decision", "generate-orvlet-skeleton"]);
    assert.match(plan.textContent ?? "", /Nothing in this manifest runs from here/u);
    assert.equal(doc.querySelector("[data-testid='cross-editor-skeleton-save']"), null, "no save before review");
    assert.equal(doc.querySelector("[data-testid='cross-editor-skeleton-source']"), null);
    await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid='cross-editor-skeleton-preview']")!.click());
    const source = doc.querySelector("[data-testid='cross-editor-skeleton-source']")?.textContent ?? "";
    assert.match(source, /orvlet\.registerCommand\("acme-runthing"/u);
    assert.equal(saves.length, 0, "reviewing saves nothing");
    await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid='cross-editor-skeleton-save']")!.click());
    await act(async () => pause());
    assert.equal(saves.length, 1);
    assert.equal(saves[0]!.fileName, "acme-tools.ts");
    assert.equal(saves[0]!.source, source);
    assert.match(
      doc.querySelector("[data-testid='cross-editor-skeleton-status']")?.textContent ?? "",
      /Saved to \/chosen\/acme-tools\.ts/u,
    );
  } finally {
    await act(async () => root.unmount());
  }
});

declare global {
  // eslint-disable-next-line no-var
  var __skeletonInjected: boolean | undefined;
}
