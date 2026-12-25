import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  detectLocale,
  getOrvletCopy,
  resolveLocale,
  SUPPORTED_LOCALES,
} from "../apps/orvlet-cli/packages/i18n/src/index.js";
import { parseSlashCommand } from "../apps/orvlet-cli/packages/cli/src/command-center/slash-commands.js";
import {
  normalizeFeedbackTicketModule,
  normalizeFeedbackTicketSeverity,
  normalizeFeedbackTicketStatus,
} from "../packages/shared/src/feedback.js";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
  localeSchema,
} from "../packages/shared/src/validationAppSettings.js";
import { BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES } from "../packages/shared/src/orvlet-slash-command-help.js";
import enUS from "../packages/ui/src/i18n/locales/en-US.js";
import { formatCompactTokenNumber } from "../packages/ui/src/lib/tokenNumberFormat.js";
import { formatMemoryUpdatedAt } from "../packages/ui/src/settings/memoryUpdatedAt.js";

const file = (path: string) => new URL(`../${path}`, import.meta.url);
const han = /\p{Script=Han}/u;

test("legacy language preferences normalize without resetting unrelated settings", () => {
  for (const preference of ["zh-CN", "system", "en-US"]) {
    const previous = {
      locale: "zh-CN",
      localePreference: preference,
      recentProjects: ["/work/private-project"],
      dataBaseDir: "/data/original-profile",
      memoryEnabled: true,
      embeddedBrowserAllowInsecureCertificates: false,
      taskAutoArchiveEnabled: false,
      computerUseComposerEntryHidden: false,
      lastActiveTaskByWorkspace: { "/work/private-project": "task-existing" },
    };
    const next = appSettingsSchema.parse(previous);
    assert.equal(next.locale, "en-US");
    assert.equal(next.localePreference, "en-US");
    assert.deepEqual(next.recentProjects, previous.recentProjects);
    assert.equal(next.dataBaseDir, previous.dataBaseDir);
    assert.equal(next.memoryEnabled, true);
    assert.equal(next.embeddedBrowserAllowInsecureCertificates, false);
    assert.equal(next.taskAutoArchiveEnabled, false);
    assert.equal(next.computerUseComposerEntryHidden, false);
    assert.deepEqual(next.lastActiveTaskByWorkspace, previous.lastActiveTaskByWorkspace);
    assert.deepEqual(
      appSettingsPatchSchema.parse({ locale: "zh-CN", localePreference: preference }),
      {
        locale: "en-US",
        localePreference: "en-US",
      },
    );
  }
  assert.equal(localeSchema.parse("zh-CN"), "en-US");
  assert.equal(localeSchema.safeParse("invalid-locale").success, false);
});

test("CLI language inputs and environment detection always select the English catalog", () => {
  assert.deepEqual(SUPPORTED_LOCALES, ["en-US"]);
  const english = getOrvletCopy("en-US");
  for (const requested of ["zh-CN", "zh", "zh-TW", "zh_CN.UTF-8", "auto", "en-US", undefined]) {
    assert.equal(resolveLocale(requested, "zh-CN"), "en-US");
    assert.equal(getOrvletCopy(requested, "zh-CN"), english);
    assert.equal(han.test(JSON.stringify(getOrvletCopy(requested, "zh-CN"))), false);
  }
  assert.equal(detectLocale({ env: { LANG: "zh_CN.UTF-8" } }), "en-US");
  assert.equal(detectLocale({ env: { LANGUAGE: "zh_CN:en_US" } }), "en-US");
});

test("the English catalog keeps only issue-draft feedback keys and no untranslated text", () => {
  // Keys leave the catalog only when their feature is deliberately retired: hosted conversation
  // publishing, hosted idle-time dispatch, the renamed keep-awake banner, the vendor plan-entry
  // action, the hosted feedback ticket form (including its severity labels), the role
  // questionnaire, and the vendor suggested-prompt surfaces; on 2026-09-25 about 650 ids that no
  // source referenced (literally, by template or by prefix) were pruned. Retired sources are recorded in
  // tests/vendor-removal-manifest.json. A fixed key count would make every legitimate retirement
  // edit this test, so this test guards what it can actually see.
  const feedbackKeys = Object.keys(enUS).filter((key) => key.startsWith("feedback."));
  assert.ok(feedbackKeys.length > 0, "issue-draft template keys are still used");
  for (const key of feedbackKeys) {
    assert.ok(key.startsWith("feedback.submit.template.section."), key);
  }
  for (const [key, value] of Object.entries(enUS)) assert.equal(han.test(value), false, key);
});

test("Chinese catalogs are absent rather than retained as translated duplicates", async () => {
  for (const path of [
    "packages/ui/src/i18n/locales/zh-CN.ts",
    "apps/orvlet-cli/packages/i18n/src/locales/zh-CN.ts",
  ]) {
    await assert.rejects(
      access(file(path)),
      (error: NodeJS.ErrnoException) => error.code === "ENOENT",
    );
  }
  for (const path of [
    "packages/ui/src/settingsPageHelpers.tsx",
    "packages/ui/src/WorkspaceSidebarFooter.tsx",
  ]) {
    const source = await readFile(file(path), "utf8");
    assert.ok(!/value=["']zh-CN["']/.test(source), path);
  }
});

test("there is no locale slash command; the stored preference still normalizes", () => {
  for (const entry of BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES) {
    assert.notEqual(entry.name, "locale");
    assert.ok(!entry.aliases?.includes("language"), entry.name);
    assert.equal(/zh-CN|\blocale\b/i.test(JSON.stringify(entry)), false, entry.name);
  }
  for (const input of ["/locale", "/locale zh-CN", "/language en-US"]) {
    assert.equal(parseSlashCommand(input)?.type, "unknown", input);
  }
  assert.equal(localeSchema.parse("zh-CN"), "en-US");
});

test("English date formatting is unaffected by an old locale argument", () => {
  const formatMessage = ({ id }: { id: string }, values?: Record<string, string | number>) => {
    let text: string = enUS[id as keyof typeof enUS] ?? id;
    for (const [key, value] of Object.entries(values ?? {}))
      text = text.replaceAll(`{${key}}`, String(value));
    return text;
  };
  const now = new Date(2026, 8, 21, 12).getTime();
  for (const age of [1, 10, 90, 1500, 5000, 500000]) {
    const options = { formatMessage, now, updatedAt: now - age * 60000 };
    const english = formatMemoryUpdatedAt({ ...options, locale: "en-US" });
    assert.equal(formatMemoryUpdatedAt({ ...options, locale: "zh-CN" }), english);
    assert.equal(han.test(english), false);
  }
});

test("source fixtures keep numerical Unicode ranges rather than narrowing text support", async () => {
  const path = "apps/orvlet-cli/packages/core/src/context/utils.ts";
  const source = await readFile(file(path), "utf8");
  const ast = ts.createSourceFile(fileURLToPath(file(path)), source, ts.ScriptTarget.Latest, true);
  let matched = false;
  function visit(node: ts.Node) {
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      const text = node.getText(ast);
      if (text.includes("\\u4e00-\\u9fff")) matched = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.equal(matched, true);
});

test("legacy feedback metadata preserves meaning while producing English labels", () => {
  const cases: [number[], string][] = [
    [[0x5df2, 0x63d0, 0x4ea4], "submitted"],
    [[0x4fe1, 0x606f, 0x4e0d, 0x8db3], "needs_info"],
    [[0x5df2, 0x91c7, 0x7eb3], "accepted"],
    [[0x7b54, 0x590d, 0x5173, 0x95ed], "closed_by_reply"],
    [[0x5df2, 0x5f52, 0x6863], "archived"],
    [[0x5df2, 0x62d2, 0x7edd], "rejected"],
    [[0x5f00, 0x53d1, 0x4e2d], "in_development"],
    [[0x5df2, 0x89e3, 0x51b3], "resolved"],
    [[0x5df2, 0x4e0a, 0x7ebf], "released"],
    [[0x5f85, 0x8bc4, 0x4f30], "submitted"],
  ];
  for (const [points, expected] of cases) {
    assert.equal(normalizeFeedbackTicketStatus(String.fromCodePoint(...points)), expected);
    assert.equal(normalizeFeedbackTicketStatus(expected), expected);
  }
  assert.equal(normalizeFeedbackTicketStatus("closed"), "archived");
  assert.equal(normalizeFeedbackTicketSeverity("P1-" + String.fromCodePoint(0x9ad8)), "P1-high");
  assert.equal(normalizeFeedbackTicketSeverity("P2-" + String.fromCodePoint(0x4e2d)), "P2-medium");
  assert.equal(normalizeFeedbackTicketSeverity("P3-" + String.fromCodePoint(0x4f4e)), "P3-low");
  assert.equal(normalizeFeedbackTicketModule(String.fromCodePoint(0x5176, 0x5b83)), "Other");
});

test("English token units do not depend on a legacy locale argument", () => {
  for (const n of [0, 12, 1200, 12000, 1200000, 1200000000, -120000]) {
    assert.equal(formatCompactTokenNumber("zh-CN", n), formatCompactTokenNumber("en-US", n));
    assert.equal(han.test(formatCompactTokenNumber("zh-CN", n)), false);
  }
});
