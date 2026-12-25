// Run with: pnpm exec tsx --test packages/shared/test/pasted-secrets.row2619.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  extractPastedSecrets,
  fillPastedSecrets,
  maskPastedSecrets,
  pastedSecretIdsIn,
  pastedSecretPlaceholder,
} from "../src/pasted-secrets.ts";

const KEY = "sk-proj-abcdEFGH1234ijklMNOP5678qrstUVWX";

test("a pasted key becomes a placeholder and its value is returned for the store", () => {
  const out = extractPastedSecrets(`use this key ${KEY} for the call`);
  assert.equal(out.secrets.length, 1);
  assert.equal(out.secrets[0]!.value, KEY);
  assert.ok(!out.text.includes(KEY));
  assert.equal(out.text, `use this key ${pastedSecretPlaceholder(out.secrets[0]!.id)} for the call`);
});

test("the same key gives the same id; text without a secret is unchanged", () => {
  const a = extractPastedSecrets(`${KEY} and again ${KEY}`);
  assert.equal(a.secrets.length, 1);
  assert.equal(a.text.split(pastedSecretPlaceholder(a.secrets[0]!.id)).length, 3);
  const plain = "no secrets here, just words";
  assert.deepEqual(extractPastedSecrets(plain), { text: plain, secrets: [] });
});

test("placeholders in a tool input are found, filled and masked again in the output", () => {
  const { text, secrets } = extractPastedSecrets(`curl -H "Authorization: Bearer ${KEY}" https://api.example.com`);
  const id = secrets[0]!.id;
  const input = { command: text, nested: [{ env: { TOKEN: pastedSecretPlaceholder(id) } }] };
  assert.deepEqual([...pastedSecretIdsIn(input)], [id]);
  const values = new Map([[id, KEY]]);
  const filled = fillPastedSecrets(input, values) as typeof input;
  assert.ok(filled.command.includes(KEY));
  assert.equal(filled.nested[0]!.env.TOKEN, KEY);
  const masked = maskPastedSecrets({ stdout: `sent ${KEY}`, lines: [KEY] }, values) as { stdout: string; lines: string[] };
  assert.equal(masked.stdout, `sent ${pastedSecretPlaceholder(id)}`);
  assert.deepEqual(masked.lines, [pastedSecretPlaceholder(id)]);
  // An unknown id stays a placeholder.
  assert.equal(fillPastedSecrets("{{secret:0000000000000000}}", values), "{{secret:0000000000000000}}");
});
