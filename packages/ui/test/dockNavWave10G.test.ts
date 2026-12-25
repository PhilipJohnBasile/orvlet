import assert from "node:assert/strict";
import test from "node:test";
import { describeAppSettingFields } from "@orvlet/shared/validationAppSettings";
import { buildSettingsSearchEntries, searchSettingsEntries } from "../src/lib/settingsSearch.js";
import { createSettingsPageConfig } from "../src/settings/settingsPageConfig.js";
import {
  filterSettingsNavGroups,
  resolveSidebarShortcutIndex,
  settingsSearchSections,
} from "../src/settings/settingsSidebarFilter.js";
import {
  CODING_TOOL_IDS,
  buildCodingToolRecipe,
} from "../src/settings/engine-api/CodingToolIntegrationsCard.js";
import enUS from "../src/i18n/locales/en-US.js";

const messages = enUS as Record<string, string>;
const label = (id: string) => messages[id] ?? id;

const sampleModelGroups = [
  {
    id: "models-core",
    titleId: "settings.sidebar.group.modelsCore",
    sections: [
      { id: "localModels" as const, titleId: "settings.localModels.title" },
      { id: "modelLibrary" as const, titleId: "settings.modelLibrary.title" },
      { id: "modelProvider" as const, titleId: "settings.modelProviderTitle" },
    ],
  },
  {
    id: "models-engine",
    titleId: "settings.sidebar.group.modelsEngine",
    sections: [
      { id: "modelEngine" as const, titleId: "settings.modelEngine.title" },
      { id: "engineApi" as const, titleId: "settings.engineApi.title" },
      { id: "modelMedia" as const, titleId: "settings.modelMedia.title" },
      { id: "modelLab" as const, titleId: "settings.modelLab.title" },
      { id: "weightSpace" as const, titleId: "settings.weightSpace.title" },
    ],
  },
  {
    id: "models-benchmarks",
    titleId: "settings.sidebar.group.modelsBenchmarks",
    sections: [
      { id: "modelComparisons" as const, titleId: "settings.modelComparisons.title" },
      { id: "evaluations" as const, titleId: "settings.evaluations.title" },
    ],
  },
];

test("sidebar quick-filter matches parent labels and inner sub-tab keywords", () => {
  assert.equal(filterSettingsNavGroups(sampleModelGroups, "", label).length, 3);
  const lora = filterSettingsNavGroups(sampleModelGroups, "lora", label);
  assert.deepEqual(lora.flatMap((g) => g.sections.map((s) => s.id)), ["modelLab"]);

  const claude = filterSettingsNavGroups(sampleModelGroups, "claude", label);
  assert.deepEqual(claude.flatMap((g) => g.sections.map((s) => s.id)), ["engineApi"]);

  const media3d = filterSettingsNavGroups(sampleModelGroups, "3d", label);
  assert.deepEqual(media3d.flatMap((g) => g.sections.map((s) => s.id)), ["modelMedia"]);

  assert.deepEqual(filterSettingsNavGroups(sampleModelGroups, "zzzz-no-match", label), []);
});

test("sidebar quick-filter finds the headline features by what they do", () => {
  const { settingsSectionGroups } = createSettingsPageConfig({ isDesktop: true });
  const ids = (query: string) =>
    filterSettingsNavGroups(settingsSectionGroups, query, label).flatMap((g) => g.sections.map((s) => s.id));
  assert.ok(ids("accessibility").includes("computerUse"), "accessibility finds Computer Use");
  assert.ok(ids("dictation").includes("voice"), "dictation finds Voice");
  assert.ok(ids("chrome").includes("browser"));
  assert.ok(ids("embeddings").includes("knowledge"));
  assert.ok(ids("tailscale").includes("remoteControl"));
  assert.ok(ids("proxy").includes("privacy"));
  assert.ok(ids("searxng").includes("webSearch"));
});

test("the palette's settings pages carry the same search terms: hugging face finds Model library", () => {
  const sections = settingsSearchSections(createSettingsPageConfig({ isDesktop: true }).settingsSections, label);
  const entries = buildSettingsSearchEntries(describeAppSettingFields(), sections);
  const found = searchSettingsEntries(entries, "hugging face", 6).map((entry) => entry.id);
  assert.ok(found.includes("section:modelLibrary"), found.join(", "));
  assert.ok(searchSettingsEntries(entries, "dictation", 6).some((entry) => entry.id === "section:voice"));
  // Every Models page still matches "models".
  assert.ok(sections.find((section) => section.id === "localModels")?.keywords?.split(" ").includes("models"));
});

test("resolveSidebarShortcutIndex maps Cmd+1..9 on macOS and Ctrl+1..9 elsewhere", () => {
  assert.equal(resolveSidebarShortcutIndex({ key: "1", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, true), 0);
  assert.equal(resolveSidebarShortcutIndex({ key: "9", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, true), 8);
  assert.equal(resolveSidebarShortcutIndex({ key: "1", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, true), null);
  assert.equal(resolveSidebarShortcutIndex({ key: "2", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, false), 1);
  assert.equal(resolveSidebarShortcutIndex({ key: "1", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false }, true), null);
  assert.equal(resolveSidebarShortcutIndex({ key: "0", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, true), null);
});

test("buildCodingToolRecipe covers all 5 CLIs with $ORVLET_API_KEY env-var contract", () => {
  for (const id of CODING_TOOL_IDS) {
    const recipe = buildCodingToolRecipe(id, "http://127.0.0.1:43123/", "mlx-community/Qwen3-8B-4bit");
    assert.ok(recipe.command.includes("$ORVLET_API_KEY"), `${id} must reference $ORVLET_API_KEY`);
    assert.ok(!recipe.command.includes("sk-"), `${id} must never embed raw keys`);
    assert.ok(recipe.command.includes("127.0.0.1:43123"), `${id} must include live origin`);
  }
  const claude = buildCodingToolRecipe("claude", "http://127.0.0.1:43123", "mlx/qwen");
  assert.equal(claude.wireLabel, "Anthropic wire");
  assert.match(claude.command, /ANTHROPIC_BASE_URL='http:\/\/127\.0\.0\.1:43123'/u);
  const codex = buildCodingToolRecipe("codex", "http://127.0.0.1:43123", "mlx/qwen");
  assert.equal(codex.wireLabel, "OpenAI wire");
  assert.match(codex.command, /OPENAI_BASE_URL='http:\/\/127\.0\.0\.1:43123\/v1'/u);
});
