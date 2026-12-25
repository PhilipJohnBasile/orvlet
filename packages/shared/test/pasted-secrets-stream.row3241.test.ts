// Run with: pnpm exec tsx --test packages/shared/test/pasted-secrets-stream.row3241.test.ts
// Row 3241: a Bash command's output is masked at the writer, so exact values stay out of the file
// even when a value is split across process pipe chunks, UTF-8 sequences or overlapping values.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createPastedSecretStreamMasker,
  pastedSecretPlaceholder,
} from "../src/pasted-secrets.ts";

const A = "fixture-value-alpha-3241";
const B = "fixture-value-beta-3241";

function run(chunks: readonly (string | Uint8Array)[], values: ReadonlyMap<string, string>): Buffer {
  const masker = createPastedSecretStreamMasker(values);
  const out: Buffer[] = [];
  for (const chunk of chunks) {
    out.push(Buffer.from(masker.write(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk)));
  }
  out.push(Buffer.from(masker.end()));
  return Buffer.concat(out);
}

test("an exact value is replaced in one chunk and across arbitrary chunk boundaries", () => {
  const values = new Map([["0123456789abcdef", A]]);
  const placeholder = pastedSecretPlaceholder("0123456789abcdef");
  assert.equal(run([`before ${A} after`], values).toString("utf8"), `before ${placeholder} after`);
  // Every split point, including inside the value's UTF-8 bytes and its prefix.
  const text = Buffer.from(`before ${A} after`, "utf8");
  for (let split = 0; split <= text.length; split += 1) {
    const out = run([text.subarray(0, split), text.subarray(split)], values);
    assert.equal(out.toString("utf8"), `before ${placeholder} after`, `split ${split}`);
  }
});

test("a value with multibyte UTF-8 and a value split byte by byte never leak", () => {
  const value = "sëcret-☃-3241";
  const values = new Map([["fedcba9876543210", value]]);
  const placeholder = pastedSecretPlaceholder("fedcba9876543210");
  const bytes = Buffer.from(`x${value}y`, "utf8");
  const chunks = [...bytes].map((byte) => Buffer.from([byte]));
  assert.equal(run(chunks, values).toString("utf8"), `x${placeholder}y`);
});

test("leftmost-longest matching is deterministic for overlapping and identical values", () => {
  // B is a suffix of A; both are present in the input where only A starts first.
  const values = new Map([
    ["1111111111111111", A],
    ["2222222222222222", A.slice(7)],
    ["3333333333333333", "value-alpha"],
  ]);
  const placeholderA = pastedSecretPlaceholder("1111111111111111");
  assert.equal(run([A], values).toString("utf8"), placeholderA);
  // The same value under two ids chooses the smallest id deterministically.
  const duplicated = new Map([
    ["bbbbbbbbbbbbbbbb", B],
    ["aaaaaaaaaaaaaaaa", B],
  ]);
  assert.equal(
    run([B], duplicated).toString("utf8"),
    pastedSecretPlaceholder("aaaaaaaaaaaaaaaa"),
  );
});

test("a trailing partial prefix is carried and never emitted, even at end", () => {
  const values = new Map([["0123456789abcdef", A]]);
  const masker = createPastedSecretStreamMasker(values);
  const first = Buffer.from(`keep ${A.slice(0, 8)}`, "utf8");
  const emitted = Buffer.from(masker.write(first));
  assert.equal(emitted.toString("utf8"), "keep ", "the possible secret prefix is not written yet");
  assert.equal(
    Buffer.from(masker.end()).toString("utf8"),
    "",
    "an incomplete value is discarded at EOF instead of leaking its prefix",
  );
  assert.equal(masker.end().byteLength, 0, "end is idempotent");
});

test("an empty value map is an exact passthrough", () => {
  const bytes = Buffer.from([0, 1, 2, 255, 254]);
  assert.deepEqual(run([bytes], new Map()), bytes);
});

test("chunk boundaries preserve leftmost-longest matches with interior and prefix values", () => {
  for (const shorter of ["cde", "abc"]) {
    const values = new Map([["1111111111111111", "abcdef"], ["2222222222222222", shorter]]);
    const bytes = Buffer.from("before abcdef after");
    for (let split = 0; split <= bytes.length; split++) {
      assert.equal(run([bytes.subarray(0, split), bytes.subarray(split)], values).toString(),
        `before ${pastedSecretPlaceholder("1111111111111111")} after`, `${shorter}, split ${split}`);
    }
  }
});

test("an earlier unresolved prefix prevents an interior match from reaching the writer", () => {
  const values = new Map([["1111111111111111", "abcdef"], ["2222222222222222", "cde"]]);
  const masker = createPastedSecretStreamMasker(values);
  assert.equal(Buffer.from(masker.write(Buffer.from("abcde"))).toString(), "");
  assert.equal(Buffer.from(masker.end()).toString(), "", "EOF cannot expose ab before an interior match");
});

test("EOF resolves a completed shorter prefix without exposing the remaining ambiguous bytes", () => {
  const values = new Map([["1111111111111111", "abcdef"], ["2222222222222222", "abc"]]);
  const masker = createPastedSecretStreamMasker(values);
  assert.equal(Buffer.from(masker.write(Buffer.from("abcd"))).toString(), "");
  assert.equal(Buffer.from(masker.end()).toString(), pastedSecretPlaceholder("2222222222222222"));
  assert.equal(masker.end().byteLength, 0);
});

test("values are replaced regardless of where they start in a chunk", () => {
  const values = new Map([["0123456789abcdef", A]]);
  const placeholder = pastedSecretPlaceholder("0123456789abcdef");
  const text = `0${A}1${A}2${A}`;
  for (const size of [1, 2, 3, 5, 7, 11, 100]) {
    const chunks: Uint8Array[] = [];
    const bytes = Buffer.from(text, "utf8");
    for (let offset = 0; offset < bytes.length; offset += size) chunks.push(bytes.subarray(offset, offset + size));
    assert.equal(run(chunks, values).toString("utf8"), `0${placeholder}1${placeholder}2${placeholder}`, `size ${size}`);
  }
});
