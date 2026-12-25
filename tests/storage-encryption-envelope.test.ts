// Run with: pnpm exec tsx --test tests/storage-encryption-envelope.test.ts
// Value and file envelopes of encrypted local storage (specs/encrypted-storage.md, "Formats").
import assert from "node:assert/strict";
import test from "node:test";
import {
  EncryptedStorageLockedError,
  generateStorageKey,
  isSealedStorageFile,
  isSealedStorageValue,
  openStorageFile,
  openStorageValue,
  parseStorageKey,
  sealStorageFile,
  sealStorageValue,
  sealedStorageValueKeyId,
  serializeStorageKey,
  storageAad,
  escapeStoragePlaintext,
  openStoredValue,
  storedValueKind,
  UnsupportedStorageFormatError,
} from "../packages/shared/src/storage-encryption.ts";

test("values round-trip, are bound to their column and row and fail closed on a wrong key or tampering", () => {
  const key = generateStorageKey();
  const aad = storageAad("part", "data", ["prt_1"]);
  const sealed = sealStorageValue(key, aad, '{"text":"secret plan ✓"}');
  assert.ok(isSealedStorageValue(sealed));
  assert.equal(sealedStorageValueKeyId(sealed), key.keyId);
  assert.ok(!sealed.includes("secret plan"));
  assert.notEqual(sealStorageValue(key, aad, "same"), sealStorageValue(key, aad, "same"), "random IV");
  assert.equal(openStorageValue(key, aad, sealed), '{"text":"secret plan ✓"}');
  assert.ok(sealed.startsWith("orvenc2:"));
  assert.throws(() => openStorageValue(key, storageAad("message", "data", ["prt_1"]), sealed), EncryptedStorageLockedError);
  assert.throws(() => openStorageValue(key, storageAad("part", "data", ["prt_2"]), sealed), EncryptedStorageLockedError, "another row");
  // Row keys are encoded unambiguously: ["a:b"] and ["a", "b"] differ.
  assert.notEqual(storageAad("todo", "content", ["a:b"]), storageAad("todo", "content", ["a", "b"]));
  assert.throws(() => storageAad("todo", "content", []), /row key/);
  assert.throws(() => openStorageValue({ ...key, key: generateStorageKey().key }, aad, sealed), /could not be decrypted/);
  const tampered = `${sealed.slice(0, -2)}${sealed.at(-2) === "A" ? "B" : "A"}${sealed.at(-1)}`;
  assert.throws(() => openStorageValue(key, aad, tampered), EncryptedStorageLockedError);
  assert.throws(() => openStorageValue(generateStorageKey(), aad, sealed), EncryptedStorageLockedError);
  // Plain JSON and ordinary text are never mistaken for an envelope.
  for (const plain of ['{"a":1}', "orvenc2: my title", "orvenc2:short", "orvenc1:short", ""]) assert.equal(isSealedStorageValue(plain), false, plain);
  assert.equal(openStorageValue(key, aad, sealStorageValue(key, aad, "")), "");
});

test("format 1 values are refused with a clear error; lookalike plaintext is escaped and restored", () => {
  const key = generateStorageKey();
  const legacy = `orvenc1:${key.keyId}:${"A".repeat(60)}`;
  assert.equal(storedValueKind(legacy), "legacy");
  assert.throws(() => openStoredValue(legacy, "orvlet:v2:todo.content:[\"s\",\"0\"]", () => key), UnsupportedStorageFormatError);
  assert.throws(() => openStoredValue(legacy, "x", () => key), /no longer supported/);
  for (const value of [legacy, `orvenc2:${key.keyId}:${"B".repeat(60)}`, "ORVENC9 anything", "orvraw:x", "orvraw:"]) {
    const stored = escapeStoragePlaintext(value);
    assert.equal(storedValueKind(stored), "escaped", value);
    assert.equal(openStoredValue(stored, "unused", () => undefined), value);
  }
  for (const value of ['{"a":1}', "ordinary todo", "", "orve"]) {
    assert.equal(escapeStoragePlaintext(value), value, "other plaintext is stored unchanged");
    assert.equal(openStoredValue(value, "unused", () => undefined), value);
  }
});

test("files round-trip and are recognized by their header", () => {
  const key = generateStorageKey();
  const bytes = Buffer.from("data:image/png;base64,AAAA");
  const sealed = sealStorageFile(key, bytes);
  assert.ok(isSealedStorageFile(sealed));
  assert.ok(!isSealedStorageFile(bytes));
  assert.deepEqual(openStorageFile(key, sealed), bytes);
  assert.throws(() => openStorageFile(generateStorageKey(), sealed), EncryptedStorageLockedError);
  sealed[sealed.length - 1] ^= 1;
  assert.throws(() => openStorageFile(key, sealed), /could not be decrypted/);
});

test("the credential-store form of the key round-trips and rejects bad input", () => {
  const key = generateStorageKey();
  const parsed = parseStorageKey(serializeStorageKey(key));
  assert.equal(parsed.keyId, key.keyId);
  assert.ok(parsed.key.equals(key.key));
  assert.throws(() => parseStorageKey(JSON.stringify({ keyId: "zz", key: "x" })));
  assert.throws(() => parseStorageKey(JSON.stringify({ keyId: key.keyId, key: Buffer.alloc(16).toString("base64").padEnd(44, "A") })));
});
