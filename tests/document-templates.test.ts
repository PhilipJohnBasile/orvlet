// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/document-templates.test.ts
// specs/document-template-gallery.md: built-in templates, file name rules, the first message that
// asks the agent to create the file with CreateDocument, custom templates in settings, and the
// command palette entry.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILT_IN_DOCUMENT_TEMPLATES,
  buildDocumentTemplatePrompt,
  customDocumentTemplatesSchema,
  defaultTemplateFileName,
  listDocumentTemplates,
  newCustomTemplateId,
  normalizeTemplateFileName,
} from "../packages/shared/src/document-templates.ts";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { createQuickPickCommands } from "../packages/ui/src/quickpick/quickPickCommands.ts";
import enUS from "../packages/ui/src/i18n/locales/en-US.ts";

test("the gallery has Word, PowerPoint, Excel and PDF templates with unique ids", () => {
  const formats = new Set(BUILT_IN_DOCUMENT_TEMPLATES.map((template) => template.format));
  assert.deepEqual([...formats].sort(), ["docx", "pdf", "pptx", "xlsx"]);
  const ids = BUILT_IN_DOCUMENT_TEMPLATES.map((template) => template.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(defaultTemplateFileName({ title: "Meeting notes", format: "docx" }), "meeting-notes.docx");
});

test("file names stay inside the project and get the extension", () => {
  assert.deepEqual(normalizeTemplateFileName("docs/q3 budget", "xlsx"), { ok: true, fileName: "docs/q3 budget.xlsx" });
  assert.deepEqual(normalizeTemplateFileName("deck.PPTX", "pptx"), { ok: true, fileName: "deck.PPTX" });
  for (const bad of ["", "/etc/x", "~/x", "C:\\x", "../x", "a//b", "a/../b", "a\u0000b"]) {
    assert.equal(normalizeTemplateFileName(bad, "docx").ok, false, bad);
  }
});

test("the first message names the tool, file, template contents and the safety rules", () => {
  const budget = BUILT_IN_DOCUMENT_TEMPLATES.find((template) => template.id === "budget")!;
  const prompt = buildDocumentTemplatePrompt(budget, { fileName: "budget.xlsx", topic: "  Team offsite, 12 people  " });
  assert.match(prompt, /Create the Excel workbook `budget\.xlsx` in this project with the CreateDocument tool, from the "Budget" template\./u);
  assert.match(prompt, /=Actual-Planned/u);
  assert.match(prompt, /Topic and details:\nTeam offsite, 12 people\n/u);
  assert.match(prompt, /Do not overwrite an existing file/u);
  assert.match(prompt, /Do not invent facts/u);
  const noTopic = buildDocumentTemplatePrompt(budget, { fileName: "b.xlsx" });
  assert.match(noTopic, /ask me what the document is about before creating it/u);
});

test("custom templates: ids, list order and the settings schema", () => {
  const custom = [{ id: "custom-weekly-report", title: "Weekly report", format: "docx" as const, instructions: "Wins, Metrics, Plans." }];
  const all = listDocumentTemplates(custom);
  assert.equal(all.length, BUILT_IN_DOCUMENT_TEMPLATES.length + 1);
  assert.equal(all.at(-1)?.builtIn, false);
  assert.equal(newCustomTemplateId("Weekly report", all), "custom-weekly-report-2");
  assert.equal(newCustomTemplateId("Brand new!", all), "custom-brand-new");
  assert.deepEqual(appSettingsSchema.parse({ documentTemplates: custom }).documentTemplates, custom);
  assert.equal(appSettingsSchema.parse({ documentTemplates: [{ id: "x" }] }).documentTemplates, undefined);
  assert.equal(appSettingsPatchSchema.safeParse({ documentTemplates: [{ ...custom[0], format: "odt" }] }).success, false);
  assert.equal(customDocumentTemplatesSchema.safeParse(Array.from({ length: 51 }, () => custom[0])).success, false);
  assert.equal(listDocumentTemplates([{ id: "bad" } as never]).length, BUILT_IN_DOCUMENT_TEMPLATES.length);
});

test("the command palette offers New document from template only with a handler", () => {
  const noop = () => {};
  const base = {
    allowOpenWorkspace: true,
    isSidebarVisible: true,
    themeTarget: "dark" as const,
    shortcuts: {},
    handlers: { createTask: noop, openWorkspace: noop, openSettings: noop, switchTheme: noop, toggleSidebar: noop, toggleTerminal: noop },
  };
  assert.equal(createQuickPickCommands(base as never).some((command) => command.id === "new-document-from-template"), false);
  let opened = 0;
  const commands = createQuickPickCommands({ ...base, handlers: { ...base.handlers, newDocumentFromTemplate: () => (opened += 1) } } as never);
  const command = commands.find((item) => item.id === "new-document-from-template");
  assert.ok(command);
  assert.equal((enUS as Record<string, string>)[command.titleId], "New document from template…");
  void command.run();
  assert.equal(opened, 1);
});
