import assert from "node:assert/strict";
import test from "node:test";
import {
  checkJsonPrefix,
  compileJsonSchema,
  validateJsonText,
} from "../packages/shared/src/jsonSchemaGrammar.ts";

const person = compileJsonSchema({
  type: "object",
  properties: {
    name: { type: "string", minLength: 1 },
    age: { type: "integer", minimum: 0, maximum: 150 },
    tags: { type: "array", items: { type: "string" }, maxItems: 2 },
  },
  required: ["name"],
  additionalProperties: false,
});

test("valid documents pass and violations carry exact offsets", () => {
  assert.equal(validateJsonText(person, `{"name":"Ada","age":36,"tags":["a"]}`).valid, true);

  const badAge = validateJsonText(person, `{"name":"Ada","age":"old"}`);
  assert.equal(badAge.valid, false);
  assert.equal(badAge.issues[0]?.path, "$.age");
  assert.equal(badAge.issues[0]?.offset, `{"name":"Ada","age":`.length);
  assert.match(badAge.issues[0]?.message ?? "", /expected integer/);

  const extra = validateJsonText(person, `{"name":"Ada","zzz":1}`);
  assert.equal(extra.issues[0]?.path, "$.zzz");
  assert.equal(extra.issues[0]?.offset, `{"name":"Ada",`.length);

  const missing = validateJsonText(person, `{"age":36}`);
  assert.match(missing.issues[0]?.message ?? "", /required property 'name'/);
  assert.equal(missing.issues[0]?.offset, 0);

  const tooMany = validateJsonText(person, `{"name":"Ada","tags":["a","b","c"]}`);
  assert.match(tooMany.issues[0]?.message ?? "", /maxItems 2/);
});

test("non-JSON and trailing text report the parse offset", () => {
  const notJson = validateJsonText(person, `{"name":}`);
  assert.equal(notJson.valid, false);
  assert.equal(notJson.issues[0]?.offset, `{"name":`.length);
  const trailing = validateJsonText(person, `{"name":"Ada"} extra`);
  assert.equal(trailing.issues[0]?.offset, `{"name":"Ada"} `.length);
});

test("unsupported keywords and external refs are refused by name at compile time", () => {
  assert.throws(() => compileJsonSchema({ type: "string", format: "email" }), /keyword 'format'/);
  assert.throws(
    () => compileJsonSchema({ $ref: "https://example.com/schema.json" }),
    /local reference/,
  );
  assert.throws(() => compileJsonSchema({ items: [{ type: "string" }] }), /tuple form/);
  assert.throws(() => compileJsonSchema({ type: "blob" }), /must name JSON types/);
  assert.throws(() => compileJsonSchema({ pattern: "[" }), /not a valid regular expression/);
});

test("local $defs references, enum, anyOf and boolean schemas validate", () => {
  const schema = compileJsonSchema({
    $defs: { positive: { type: "number", exclusiveMinimum: 0 } },
    type: "object",
    properties: {
      size: { $ref: "#/$defs/positive" },
      kind: { enum: ["a", "b"] },
      either: { anyOf: [{ type: "string" }, { type: "integer" }] },
      anything: true,
    },
  });
  assert.equal(
    validateJsonText(schema, `{"size":2,"kind":"a","either":7,"anything":[1]}`).valid,
    true,
  );
  assert.equal(validateJsonText(schema, `{"size":-1}`).valid, false);
  assert.equal(validateJsonText(schema, `{"kind":"c"}`).valid, false);
  assert.equal(validateJsonText(schema, `{"either":1.5}`).valid, false);
  assert.equal(validateJsonText(compileJsonSchema(false), `1`).valid, false);
  assert.throws(
    () => validateJsonText(compileJsonSchema({ $ref: "#/$defs/missing" }), `1`),
    /does not resolve/,
  );
});

test("prefix checks distinguish complete, viable and broken text with expected categories", () => {
  assert.deepEqual(checkJsonPrefix(`{"a":[1,2]}  `), {
    state: "complete",
    offset: 13,
    expected: [],
  });
  assert.equal(checkJsonPrefix("").state, "viable");
  assert.deepEqual(checkJsonPrefix("").expected, ["value"]);
  assert.equal(checkJsonPrefix(`{"a": tru`).state, "viable");
  assert.equal(checkJsonPrefix(`{"a": "x`).state, "viable");
  assert.equal(checkJsonPrefix(`[1, -`).state, "viable");
  assert.deepEqual(checkJsonPrefix(`{"a" 1}`), { state: "broken", offset: 5, expected: ["':'"] });
  assert.deepEqual(checkJsonPrefix(`{"a":1 "b":2}`), {
    state: "broken",
    offset: 7,
    expected: [", or }"],
  });
  assert.deepEqual(checkJsonPrefix(`[01]`), { state: "broken", offset: 2, expected: [", or ]"] });
  assert.deepEqual(checkJsonPrefix(`{} {}`), {
    state: "broken",
    offset: 3,
    expected: ["end of document"],
  });
  assert.equal(checkJsonPrefix(`1.`).state, "viable");
  assert.equal(checkJsonPrefix(`1.x`).state, "broken");
});
