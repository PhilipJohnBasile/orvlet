// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/output-style-protocol.test.ts
// Output styles (specs/personalization.md): `session/setOutputStyle` updates an open runtime's config
// (and the record a fork inherits), clears it with null, and reports a session that is not open.
import assert from "node:assert/strict";
import test from "node:test";
import { setOutputStyle } from "../src/orvlet-protocol/server-operations.ts";

function contextWith(sessionId: string) {
  const patches: unknown[] = [];
  const record: Record<string, unknown> = {
    app: { runtime: { updateConfig: (patch: unknown) => patches.push(patch) } },
  };
  const context = { sessions: new Map([[sessionId, record]]), logger: undefined } as never;
  return { context, record, patches };
}

test("an open session gets the style; null returns it to Default", async () => {
  const { context, record, patches } = contextWith("sess_1");
  const style = { id: "learning", name: "Learning", prompt: "Teach as you go." };
  assert.deepEqual(await setOutputStyle(context, { sessionId: "sess_1", outputStyle: style }), { applied: true });
  assert.deepEqual(patches[0], { outputStyle: { name: "Learning", prompt: "Teach as you go." } });
  assert.deepEqual(record.outputStyle, style);
  assert.deepEqual(await setOutputStyle(context, { sessionId: "sess_1", outputStyle: null }), { applied: true });
  assert.deepEqual(patches[1], { outputStyle: undefined });
  assert.equal(record.outputStyle, undefined);
});

test("a session that is not open is reported, and invalid params are refused", async () => {
  const { context } = contextWith("sess_1");
  assert.deepEqual(await setOutputStyle(context, { sessionId: "other", outputStyle: null }), { applied: false });
  await assert.rejects(setOutputStyle(context, { sessionId: "sess_1", outputStyle: { id: "x", name: "", prompt: "p" } }));
  await assert.rejects(setOutputStyle(context, { sessionId: "sess_1" }));
});

test("a style's reminder text reaches the runtime config and the per-turn reminder", async () => {
  const { buildRuntimeOutputStyleReminderBody } = await import("../../core/src/runtime/helpers/runtime-reminders.ts");
  const { context, patches } = contextWith("sess_1");
  const style = { id: "study", name: "Study", prompt: "Act as a tutor.", reminder: "The learner's corrections apply:\n- Practice x on both sides." };
  assert.deepEqual(await setOutputStyle(context, { sessionId: "sess_1", outputStyle: style }), { applied: true });
  assert.deepEqual(patches[0], { outputStyle: { name: "Study", prompt: "Act as a tutor.", reminder: style.reminder } });
  assert.equal(
    buildRuntimeOutputStyleReminderBody((patches[0] as { outputStyle: never }).outputStyle),
    `Study output style is active. Remember to follow the specific guidelines for this style.\n${style.reminder}`,
  );
  assert.equal(
    buildRuntimeOutputStyleReminderBody({ name: "Concise", prompt: "Short." }),
    "Concise output style is active. Remember to follow the specific guidelines for this style.",
  );
  await assert.rejects(setOutputStyle(context, { sessionId: "sess_1", outputStyle: { ...style, reminder: "r".repeat(4_001) } }));
});
