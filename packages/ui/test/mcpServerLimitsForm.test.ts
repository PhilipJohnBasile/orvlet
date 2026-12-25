import assert from "node:assert/strict";
import test from "node:test";
import { EMPTY_FORM, formToConfig, formToJsonDraft, jsonDraftToForm, serverToForm } from "../src/settings/mcpSettingsShared.js";
import { limitsFormError } from "../src/settings/mcpServerLimitsForm.js";
for (const type of ["stdio", "http", "sse", "streamableHttp"] as const) {
  test(`${type} preserves optional startup and output limits across settings edits`, () => {
    const form = { ...EMPTY_FORM, name: "notes", type, command: "notes", url: "https://example.test/mcp", optional: true, startupGraceMs: "0", maxOutputTokens: "500", toolMaxOutputTokens: '{"lookup":100}' };
    const config = formToConfig(form);
    const edited = serverToForm({ name: "notes", config, scope: "user" } as never);
    const roundtrip = formToConfig(jsonDraftToForm(formToJsonDraft(edited), EMPTY_FORM));
    assert.deepEqual(roundtrip, config);
    assert.equal(config.optional, true);
    assert.equal(config.startupGraceMs, 0);
    assert.deepEqual(config.toolMaxOutputTokens, { lookup: 100 });
  });
}
test("invalid new limits cannot silently disappear on JSON or form save", () => {
  for (const patch of [{startupGraceMs: "-1"}, {maxOutputTokens: "99"}, {toolMaxOutputTokens: "[]"}, {toolMaxOutputTokens: '{"lookup":1}'}, {maxOutputTokens: "1.5"}]) {
    assert.ok(limitsFormError({ ...EMPTY_FORM, ...patch }));
    assert.throws(() => formToConfig({ ...EMPTY_FORM, ...patch }));
  }
  assert.throws(() => jsonDraftToForm('{"notes":{"command":"notes","startupGraceMs":-1}}', EMPTY_FORM));
  assert.equal(formToConfig(EMPTY_FORM).maxOutputTokens, undefined);
});
