// Synthetic hook execution; installed Pi and source Electron are qualified separately.
import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
const permission = await import(process.env.ORVLET_TEST_PI_PERMISSION_SOURCE
  ? pathToFileURL(process.env.ORVLET_TEST_PI_PERMISSION_SOURCE).href
  : "../apps/orvlet-cli/packages/adapters/src/external-agent/pi-permission-extension.js");
async function hook(source: string) {
  assert.equal(typeof source, "string", "an enforced text-only extension must exist");
  const module = await import(`data:text/javascript,${encodeURIComponent(source)}`);
  let handler: (event: unknown, context: unknown) => Promise<unknown>;
  module.default({ registerCommand: () => {}, on: (name: string, fn: typeof handler) => { assert.equal(name, "tool_call"); handler = fn; } });
  return (name: string) => handler({ toolName: name, input: {} }, { ui: { confirm: () => { throw new Error("Text-only roles must never fall back to approval"); } } });
}
test("a text-only participant denies every agent tool including reads before execution", async () => {
  const call = await hook(permission.PI_TEXT_ONLY_EXTENSION);
  for (const name of ["read", "grep", "find", "ls", "bash", "edit", "write", "custom_tool"]) {
    assert.deepEqual(await call(name), { block: true, reason: "This participant is text-only. All tools are disabled." });
  }
});
test("ordinary Pi tasks retain their existing read-only permission behavior", async () => {
  const call = await hook(permission.PI_PERMISSION_EXTENSION);
  for (const name of ["read", "grep", "find", "ls"]) assert.equal(await call(name), undefined);
  await assert.rejects(call("bash"), /must never fall back/u);
});
