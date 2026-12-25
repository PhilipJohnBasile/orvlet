// Row 1357 (specs/model-cost-and-budgets.md, "/session"; specs/offline-mode.md, "Private inference on
// this Mac"): the panel names the model the server reported it served, with the configured model as
// the secondary line, and shows a path-like or hidden-character value from an older or remote host as
// an unknown model; the "On" encryption text states what is and is not encrypted; and the field-by-field
// comparison of an export with the rendered panel (tests/fixtures/session-export-agreement.mjs, run on
// the real app by tests/fixtures/offline-private-inference-real-app.mjs) can fail on each field.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sessionDisclosureExportAgreement.row1357.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletTaskTokenUsageResult } from "@orvlet/shared";
import { orvletTaskTokenUsageResultSchema } from "@orvlet/shared";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SessionInfoDetails } from "../src/task-cost/SessionInfoDialog.js";
import { buildTaskBundleFromRows } from "../src/lib/taskBundleExport.js";
import { buildConversationExport } from "../src/lib/conversationExport.js";
import type { SessionStorageFacts } from "../src/task-cost/sessionStorageDisclosure.js";
import type { EndpointProviderFacts } from "../src/lib/servingModelEndpoints.js";
import {
  compareExportWithSessionDisclosure,
  readSessionDisclosure,
} from "../../../tests/fixtures/session-export-agreement.mjs";

const PORT = 52011;
const GGUF = "Llama-3.2-1B-Instruct-Q4_K_M.gguf";
const providers: EndpointProviderFacts[] = [
  { providerId: "fixture", providerName: "Fixture", config: { api: { baseUrl: `http://127.0.0.1:${PORT}/v1` } } },
];
const plaintext: SessionStorageFacts = {
  temporary: false,
  autoArchiveDays: null,
  modelIoFullRetention: false,
  encryption: { mode: "plaintext", encryptTitles: false, keyAvailable: true, conversion: null },
};
const encryptedOn: SessionStorageFacts = {
  ...plaintext,
  encryption: { mode: "encrypted", encryptTitles: false, keyAvailable: true, conversion: null },
};

function usageFor(servedModelIds?: string[]): OrvletTaskTokenUsageResult {
  return {
    sessionId: "sess_scoped",
    totalTokens: 90,
    inputTokens: 80,
    outputTokens: 10,
    reasoningTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    modelRequestCount: 1,
    modelErrorCount: 0,
    inputBaselineBySource: {},
    models: [
      {
        providerId: "fixture",
        modelId: "fixture-model",
        requestCount: 1,
        inputTokens: 80,
        cacheReadTokens: 0,
        outputTokens: 10,
        costUsd: null,
        unpricedTokens: 90,
        ...(servedModelIds ? { servedModelIds } : {}),
      },
    ],
    messageCounts: { user: 1, assistant: 1 },
    storagePath: "/Users/me/.orvlet/cli/sessions.sqlite",
  };
}

async function renderPanel(props: Partial<React.ComponentProps<typeof SessionInfoDetails>>) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <SessionInfoDetails
          taskId="sess_scoped"
          usage={usageFor()}
          summary={null}
          loading={false}
          error={null}
          providers={providers}
          workOffline
          storage={plaintext}
          {...props}
        />
      </OrvletIntlProvider>,
    ),
  );
  return { container, unmount: () => act(async () => root.unmount()) };
}

test("the usage protocol carries the served models and refuses unbounded values", () => {
  const usage = usageFor([GGUF]);
  assert.deepEqual(orvletTaskTokenUsageResultSchema.parse(usage).models?.[0]?.servedModelIds, [GGUF]);
  const tooMany = usageFor(["a", "b", "c", "d", "e"]);
  assert.equal(orvletTaskTokenUsageResultSchema.safeParse(tooMany).success, false);
  assert.equal(orvletTaskTokenUsageResultSchema.safeParse(usageFor([""])).success, false);
  assert.equal(orvletTaskTokenUsageResultSchema.safeParse(usageFor(["x".repeat(201)])).success, false);
});

test("Model requests names the served model, with the configured model as the secondary line", async () => {
  const { container, unmount } = await renderPanel({ usage: usageFor([GGUF]) });
  try {
    const line = container.querySelector("[data-session-info-model]")!;
    assert.equal(line.getAttribute("data-model-id"), "fixture-model");
    assert.equal(line.getAttribute("data-served-model-ids"), JSON.stringify([GGUF]));
    assert.equal(
      line.textContent,
      `Fixture · ${GGUF} · 1 requestConfigured as fixture-modelOn this Mac (127.0.0.1:${PORT})`,
    );
    assert.equal(line.querySelector("[data-session-info-configured-model]")?.textContent, "Configured as fixture-model");
  } finally {
    await unmount();
  }

  // Several reported models for one configured model are all named.
  const several = await renderPanel({ usage: usageFor([GGUF, "other.gguf"]) });
  try {
    assert.match(several.container.querySelector("[data-session-info-model]")?.textContent ?? "", new RegExp(`^Fixture · ${GGUF}, other\\.gguf · 1 requestConfigured as fixture-model`, "u"));
  } finally {
    await several.unmount();
  }

  // The server reported the configured ID, or reported nothing (an older host, another provider kind):
  // the configured ID alone, with no secondary line.
  for (const served of [["fixture-model"], undefined]) {
    const plain = await renderPanel({ usage: usageFor(served) });
    try {
      const line = plain.container.querySelector("[data-session-info-model]")!;
      assert.equal(line.textContent, `Fixture · fixture-model · 1 requestOn this Mac (127.0.0.1:${PORT})`);
      assert.equal(line.querySelector("[data-session-info-configured-model]"), null);
      assert.equal(line.getAttribute("data-served-model-ids"), served ? JSON.stringify(["fixture-model"]) : null);
    } finally {
      await plain.unmount();
    }
  }
});

test("a path, home folder or hidden characters from an older or remote host show as an unknown model", async () => {
  // Values an older CLI or another host could have stored before the agent reduced them; the
  // protocol still accepts them (1-200 characters), so the panel guards what it shows.
  const unsafe = [
    "/Users/testuser/.cache/secret/x.gguf",
    "file:///Users/testuser/models/x.gguf",
    "../../Users/testuser/models/x.gguf",
    "Users/user/models/x.gguf",
    "~alice/models/x.gguf",
    "$HOME/models/x.gguf",
    "%USERPROFILE%\\models\\x.gguf",
    "/Users/testuser/",
    "C:\\Users\\user",
    "gemma\u202E.gguf",
    "qwen\u0085",
  ];
  for (const value of unsafe) {
    assert.equal(orvletTaskTokenUsageResultSchema.safeParse(usageFor([value])).success, true, "the protocol accepts it");
    const { container, unmount } = await renderPanel({ usage: usageFor([value]) });
    try {
      const line = container.querySelector("[data-session-info-model]")!;
      const text = line.textContent ?? "";
      assert.ok(text.startsWith("Fixture · unknown model · 1 requestConfigured as fixture-model"), `${JSON.stringify(value)}: ${text}`);
      assert.ok(!/user|alice|Users|HOME|USERPROFILE|x\.gguf|\u202E|\u0085/u.test(line.outerHTML), `${JSON.stringify(value)} is not in the panel: ${line.outerHTML}`);
      assert.deepEqual(readSessionDisclosure(container).models[0]?.servedModelIds, [null]);
    } finally {
      await unmount();
    }
  }
  // An unsafe value beside a plain one: the plain one is named, the other is unknown.
  const mixed = await renderPanel({ usage: usageFor([GGUF, "/Users/testuser/other.gguf"]) });
  try {
    assert.match(mixed.container.querySelector("[data-session-info-model]")?.textContent ?? "", new RegExp(`^Fixture · ${GGUF}, unknown model · 1 request`, "u"));
  } finally {
    await mixed.unmount();
  }
});

test("a served ID with a comma stays one ID in the panel's attribute", async () => {
  const { container, unmount } = await renderPanel({ usage: usageFor(["model,v2", GGUF]) });
  try {
    assert.deepEqual(readSessionDisclosure(container).models[0]?.servedModelIds, ["model,v2", GGUF]);
  } finally {
    await unmount();
  }
});

test("Encryption On states what is encrypted and the plaintext stores specs/encrypted-storage.md lists", async () => {
  const { container, unmount } = await renderPanel({ storage: encryptedOn });
  try {
    const text = container.querySelector('[data-session-info-value="encryption"]')?.textContent ?? "";
    // Never the unqualified claim the row used to make.
    assert.doesNotMatch(text, /Transcripts and attachments are encrypted/u);
    assert.match(text, /^On\. In the task database at its default location, messages, tool calls and results, prompt history, queued input and to-dos are encrypted on this Mac/u);
    for (const limit of [
      "IDs, dates, workspace paths, model and provider names, token usage, settings, collections and permission rules",
      "goals, code change summaries (diffs), subagent labels, automations and their prompts, workflow journals and runs, model rooms",
      "task outputs and publishing records, suggested tasks, chapter pins and historical off-peak task prompts, project memories and logs",
      "the artifact version store and review comments unless Encrypt artifacts and review comments is on",
      "large tool outputs the model reads by path",
      "cached copies of image, PDF and video attachments, which user-started storage cleanup removes after 24 hours",
      "a task database at a custom location, which is not converted",
      "Model input/output records are not encrypted.",
    ]) {
      assert.ok(text.includes(limit), `the On text names: ${limit}`);
    }
  } finally {
    await unmount();
  }
});

test("the comparison helper checks each field of both export formats and can fail on each", async () => {
  // The real-app run (tests/fixtures/offline-private-inference-real-app.mjs) compares the Export…
  // dialog's saved JSON with the panel of the same task on a real local model; this test shows
  // that each field of that comparison detects a disagreement.
  const syntheticKey = "sk-proj-synthetic1357ABCDEFGHIJKLMNOPQRSTUV0123456789";
  const syntheticPath = "/Users/synthetic-1357/private/notes.txt";
  const prompt = `Reference canary-1357 (synthetic test key ${syntheticKey}, file ${syntheticPath}) what color is a clear daytime sky?`;
  const rows = [
    { rowId: 1, kind: "userInput", origin: "realUser", text: prompt, createdAt: 1_000 },
    { rowId: 2, kind: "assistantText", state: "complete", text: "The clear daytime sky is blue.", createdAt: 2_000 },
  ] as unknown as ConversationRow[];
  const settings = { provider: "fixture", model: "fixture-model", thoughtLevel: "off", mode: "build" };
  const exportedAt = new Date("2026-10-11T00:00:00Z");
  const bundle = buildTaskBundleFromRows(rows, { title: "Reference canary-1357", exportedAt, settings, workspaceRoot: "/Users/me/notes" });
  const jsonText = buildConversationExport(rows, { format: "json", title: "Reference canary-1357", exportedAt });
  const exports = [
    { document: bundle.bundle as unknown, text: bundle.text },
    { document: JSON.parse(jsonText) as unknown, text: jsonText },
  ];
  const WARNING = "Encrypted storage is on, but the exported file is not encrypted.";
  const observed = { endpoints: [`127.0.0.1:${PORT}`], servedModelIds: [GGUF], storagePathExists: true };

  for (const exported of exports) {
    for (const [storage, notEncryptedWarning] of [[plaintext, null], [encryptedOn, WARNING]] as const) {
      const { container, unmount } = await renderPanel({ usage: usageFor([GGUF]), storage });
      try {
        const disclosure = readSessionDisclosure(container);
        const fields = compareExportWithSessionDisclosure({
          disclosure,
          exported: { ...exported, notEncryptedWarning },
          redactedValues: [syntheticKey, syntheticPath],
          observed,
        });
        assert.deepEqual(
          fields.map((field) => field.field),
          ["provider", "model", "servedModel", "userPrompts", "assistantAnswers", "redaction", "encryption", "hostedGuarantees", "endpoint", "servedModelObserved", "storage"],
        );
        assert.deepEqual(fields.filter((field) => !field.agrees), [], JSON.stringify(fields, null, 1));
        assert.ok(exported.text.includes("canary-1357"), "the export keeps the scoped request");
      } finally {
        await unmount();
      }
    }
  }

  const { container, unmount } = await renderPanel({ usage: usageFor([GGUF]) });
  try {
    const disclosure = readSessionDisclosure(container);
    const disagreeing = (
      exported: { document: unknown; text: string; notEncryptedWarning: string | null },
      options: { values?: string[]; seen?: typeof observed } = {},
    ) =>
      compareExportWithSessionDisclosure({ disclosure, exported, redactedValues: options.values ?? [syntheticKey], observed: options.seen ?? observed })
        .filter((field) => !field.agrees)
        .map((field) => field.field);
    const [bundleExport, jsonExport] = exports as [{ document: { settings: object; entries: unknown[] } & Record<string, unknown>; text: string }, { document: { entries: unknown[] } & Record<string, unknown>; text: string }];
    const plain = (exported: { document: unknown; text: string }) => ({ ...exported, notEncryptedWarning: null });
    assert.deepEqual(disagreeing(plain({ ...bundleExport, document: { ...bundleExport.document, settings: { ...settings, model: "other-model" } } })), ["model"]);
    assert.deepEqual(disagreeing(plain({ ...bundleExport, document: { ...bundleExport.document, settings: { ...settings, provider: "cloud" } } })), ["provider"]);
    for (const exported of [bundleExport, jsonExport]) {
      assert.deepEqual(disagreeing(plain({ ...exported, text: `${exported.text}${syntheticKey}` })), ["redaction"]);
      assert.deepEqual(disagreeing({ ...exported, notEncryptedWarning: WARNING }), ["encryption"], "a warning while the panel says Off");
      assert.deepEqual(
        disagreeing(plain({ ...exported, document: { ...exported.document, entries: [...exported.document.entries, exported.document.entries[0]] } })),
        ["userPrompts"],
      );
      assert.deepEqual(disagreeing(plain({ ...exported, document: { ...exported.document, title: "Zero data retention guaranteed" } })), ["hostedGuarantees"]);
      assert.deepEqual(disagreeing(plain(exported), { seen: { ...observed, endpoints: ["127.0.0.1:1"] } }), ["endpoint"]);
      assert.deepEqual(disagreeing(plain(exported), { seen: { ...observed, servedModelIds: ["other.gguf"] } }), ["servedModelObserved"]);
      assert.deepEqual(disagreeing(plain(exported), { seen: { ...observed, storagePathExists: false } }), ["storage"]);
    }
    assert.deepEqual(disagreeing(plain({ ...jsonExport, document: { ...jsonExport.document, redacted: false } })), ["redaction"]);
  } finally {
    await unmount();
  }
  // Encryption on in the panel but no warning in the dialog.
  const on = await renderPanel({ usage: usageFor([GGUF]), storage: encryptedOn });
  try {
    const fields = compareExportWithSessionDisclosure({ disclosure: readSessionDisclosure(on.container), exported: { ...exports[1]!, notEncryptedWarning: null }, observed });
    assert.deepEqual(fields.filter((field) => !field.agrees).map((field) => field.field), ["encryption"]);
  } finally {
    await on.unmount();
  }
});

test("the redaction count the dialog showed must be the number of markers in the saved file", async () => {
  const rows = [
    { rowId: 1, kind: "userInput", origin: "realUser", text: "key sk-proj-synthetic1357ABCDEFGHIJKLMNOPQRSTUV0123456789", createdAt: 1 },
    { rowId: 2, kind: "assistantText", state: "complete", text: "Blue.", createdAt: 2 },
  ] as unknown as ConversationRow[];
  const text = buildConversationExport(rows, { format: "json", title: "t", exportedAt: new Date(0) });
  const { container, unmount } = await renderPanel({ usage: usageFor([GGUF]) });
  try {
    const disclosure = readSessionDisclosure(container);
    const redaction = (redactionCountShown: number) =>
      compareExportWithSessionDisclosure({ disclosure, exported: { document: JSON.parse(text), text, notEncryptedWarning: null, redactionCountShown } })
        .find((field) => field.field === "redaction")?.agrees;
    assert.equal(redaction(1), true);
    assert.equal(redaction(2), false);
  } finally {
    await unmount();
  }
});
