import assert from "node:assert/strict";
import test from "node:test";
import {
  orvletChatTemplateEditSchema,
  orvletChatTemplateViewSchema,
  type OrvletChatTemplateView,
} from "../packages/shared/src/orvlet-engine-templates.ts";
import {
  chatTemplateDraft,
  chatTemplateEdit,
} from "../packages/ui/src/settings/model-library/chatTemplateEditorModel.ts";
import { createOrvletEngineMainBridge } from "../packages/desktop/src/host/orvletEngineMainBridge.ts";
import type { HostOrvletEngineRequest } from "../packages/shared/src/orvlet-engine.ts";

const view: OrvletChatTemplateView = {
  model: "orvlet/test",
  format: "mlx",
  revision: 2,
  baseFingerprint: "a".repeat(64),
  installed: { default: "installed", tool_use: "installed tools" },
  overrides: { default: "override" },
  savedDigest: "b".repeat(64),
  activeDigest: null,
  requiresReload: false,
  baseChanged: false,
};

test("template edits validate UTF-8 and encoded control limits, NUL, revision and unknown fields", () => {
  const base = {
    expectedRevision: 0,
    baseFingerprint: "a".repeat(64),
    overrides: { default: "{{ messages }}" },
  };
  assert.equal(orvletChatTemplateEditSchema.safeParse(base).success, true);
  for (const invalid of [
    { ...base, expectedRevision: -1 },
    { ...base, baseFingerprint: "bad" },
    { ...base, extra: "ignored" },
    { ...base, overrides: { default: "\0" } },
    { ...base, overrides: { default: "x".repeat(32_769) } },
    { ...base, overrides: { default: "✓".repeat(11_000) } },
    { ...base, overrides: { default: "\n".repeat(30_000) } },
    { ...base, overrides: { default: "x".repeat(30_000), tool_use: "y".repeat(30_000) } },
  ])
    assert.equal(orvletChatTemplateEditSchema.safeParse(invalid).success, false);
});

test("the editor retains installed tool variants and sends the read revision for CAS", () => {
  const draft = chatTemplateDraft(view);
  assert.deepEqual(draft, { default: "override", tool_use: "installed tools" });
  const edit = chatTemplateEdit(view, { ...draft, default: "new source" });
  assert.equal(edit.success, true);
  if (edit.success) {
    assert.equal(edit.data.expectedRevision, 2);
    assert.equal(edit.data.baseFingerprint, view.baseFingerprint);
    assert.equal(edit.data.overrides.tool_use, undefined);
  }
  assert.equal(
    orvletChatTemplateViewSchema.safeParse({ ...view, requiresReload: "yes" }).success,
    false,
  );
});

test("Host bridge routes all template actions and validates replies", async () => {
  const messages: HostOrvletEngineRequest[] = [];
  const bridge = createOrvletEngineMainBridge({
    postToMain: (message) => {
      messages.push(message);
    },
  });
  const mapping = {
    read: "chatTemplate",
    preview: "previewChatTemplate",
    save: "saveChatTemplate",
    reset: "resetChatTemplate",
    reload: "reloadChatTemplate",
  } as const;
  for (const action of Object.keys(mapping) as Array<keyof typeof mapping>) {
    const edit = { expectedRevision: 2, baseFingerprint: view.baseFingerprint, overrides: {} };
    const result = bridge.chatTemplate(action, view.model, edit);
    const message = messages.at(-1)!;
    assert.equal(message.operation, mapping[action]);
    assert.deepEqual(message.templateEdit, edit);
    bridge.handleResult({
      type: "orvlet-engine-result",
      requestId: message.requestId,
      ok: true,
      ...(action === "preview"
        ? {
            templatePreview: {
              prompt: "hello",
              tokens: 1,
              checks: [{ name: "User", tokens: 1 }],
              digest: "b",
            },
          }
        : { chatTemplate: view }),
    });
    assert.ok(await result);
  }
  const failure = bridge.chatTemplate("save", view.model);
  bridge.handleResult({
    type: "orvlet-engine-result",
    requestId: messages.at(-1)!.requestId,
    ok: false,
    error: "Conflict: refresh first.",
  });
  await assert.rejects(failure, /Conflict/);
  const pending = bridge.chatTemplate("read", view.model);
  bridge.dispose();
  await assert.rejects(pending);
  await assert.rejects(bridge.chatTemplate("read", view.model), /closing/);
});

// Swift Codable omits nil optional fields on the native wire. The service exposes explicit null.
test("a pending save accepts omitted native activeDigest and normalizes it to null", () => {
  const { activeDigest: _unused, ...pending } = view;
  const parsed = orvletChatTemplateViewSchema.parse({ ...pending, requiresReload: true });
  assert.equal(parsed.activeDigest, null);
  assert.equal(parsed.requiresReload, true);
  assert.equal(
    orvletChatTemplateViewSchema.safeParse({ ...pending, activeDigest: 42 }).success,
    false,
  );
});

test("unchanged large installed variants are not resubmitted as bounded edits", () => {
  for (const field of ["default", "tool_use"] as const) {
    const installed = {
      default: "installed",
      tool_use: "installed tools",
      [field]: "x".repeat(40_000),
    };
    const current = { ...view, installed, overrides: {} };
    const draft = chatTemplateDraft(current);
    const editedField = field === "default" ? "tool_use" : "default";
    draft[editedField] = "short actual override";
    const parsed = chatTemplateEdit(current, draft);
    assert.equal(parsed.success, true);
    if (parsed.success) {
      assert.equal(parsed.data.overrides[field], undefined);
      assert.equal(parsed.data.overrides[editedField], "short actual override");
    }
  }
  const retained = chatTemplateEdit(view, chatTemplateDraft(view));
  assert.equal(retained.success, true);
  if (retained.success) assert.equal(retained.data.overrides.default, "override");
});
