// Row 3245: with no chosen spoken language the setup reads the OS's preferred-language list (in the user's order),
// independently of the English interface; invalid entries are skipped and an empty list stays unavailable.
// Run: cd packages/ui && TSX_TSCONFIG_PATH=./tsconfig.json node --import tsx --test test/localTranscriptionPreferences.row3245.test.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { registerLocalTranscriptionIpc } from "../../desktop/src/main/voice/localTranscriptionIpc.js";

async function preferencesFor(systemLanguages?: () => readonly string[]): Promise<unknown> {
  let handler!: (event: { sender: unknown }, payload: unknown) => Promise<unknown>;
  const sender = { id: 1, isDestroyed: () => false, once: () => undefined, on: () => undefined };
  registerLocalTranscriptionIpc(
    { handle: (_channel, callback) => { handler = callback as typeof handler; } },
    Promise.resolve({ getStatus: async () => ({}), listLanguages: async () => [], installLanguage: async () => ({ ok: true }), recentDictations: () => [] }) as never,
    { get: async () => ({}) as never, update: async () => undefined },
    systemLanguages,
  );
  const ownerKey = randomUUID();
  await handler({ sender }, { kind: "open", ownerKey, operationId: randomUUID() });
  return handler({ sender }, { kind: "preferences", ownerKey, operationId: randomUUID() });
}

test("OS preferred languages are returned in order as canonical tags, capped and de-duplicated", async () => {
  assert.deepEqual(await preferencesFor(() => ["de_DE", "en-US", "de-DE", "not a tag!", "fr"]), ["de-DE", "en-US", "fr"]);
  assert.equal(((await preferencesFor(() => Array.from({ length: 20 }, (_, i) => `x${String.fromCharCode(97 + i)}`))) as string[]).length, 8);
});

test("an empty or absent OS list stays empty so the setup says preferences are unavailable (control: no guessing)", async () => {
  assert.deepEqual(await preferencesFor(() => []), []);
  assert.deepEqual(await preferencesFor(), []);
});
