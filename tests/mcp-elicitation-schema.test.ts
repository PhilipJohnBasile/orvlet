// Run with: pnpm exec tsx --test tests/mcp-elicitation-schema.test.ts
// specs/mcp-elicitation.md "Schema": supported property shapes become form fields, anything else is
// refused, and answers are validated field by field with unknown properties rejected.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMcpElicitationForm,
  buildMcpElicitationUrl,
  mcpElicitationFormSchema,
  mcpElicitationUrlSchema,
  parseMcpElicitationSchema,
  validateMcpElicitationContent,
} from "../packages/shared/src/mcp-elicitation.ts";
import { pendingInteractionSchema } from "../packages/shared/src/orvlet-protocol-v4/index.ts";

test("every supported property shape becomes a field", () => {
  const fields = parseMcpElicitationSchema({
    type: "object",
    properties: {
      name: { type: "string", title: "Name", minLength: 2, maxLength: 20, default: "Ada" },
      email: { type: "string", format: "email" },
      site: { type: "string", format: "uri" },
      day: { type: "string", format: "date" },
      at: { type: "string", format: "date-time" },
      count: { type: "integer", minimum: 1, maximum: 5, default: 2 },
      ratio: { type: "number" },
      agree: { type: "boolean", default: true, description: "Accept the terms" },
      size: { type: "string", enum: ["s", "m"], enumNames: ["Small", "Medium"], default: "m" },
      color: { type: "string", oneOf: [{ const: "r", title: "Red" }, { const: "g", title: "Green" }] },
      tags: { type: "array", items: { type: "string", enum: ["a", "b"] }, minItems: 1, maxItems: 2 },
      picks: { type: "array", items: { anyOf: [{ const: "x", title: "Ex" }] } },
    },
    required: ["name", "count"],
  });
  assert.deepEqual(
    fields.map((field) => [field.name, field.kind, field.required]),
    [
      ["name", "text", true],
      ["email", "text", false],
      ["site", "text", false],
      ["day", "text", false],
      ["at", "text", false],
      ["count", "number", true],
      ["ratio", "number", false],
      ["agree", "boolean", false],
      ["size", "choice", false],
      ["color", "choice", false],
      ["tags", "multiChoice", false],
      ["picks", "multiChoice", false],
    ],
  );
  const size = fields.find((field) => field.name === "size");
  assert.deepEqual(size?.kind === "choice" ? size.options : undefined, [
    { value: "s", label: "Small" },
    { value: "m", label: "Medium" },
  ]);
  assert.equal(fields[0]?.title, "Name");
  assert.equal(fields[1]?.title, "email", "the property name labels an untitled field");
});

test("unsupported schemas are refused", () => {
  const refused: unknown[] = [
    null,
    { type: "array" },
    { type: "object", properties: { nested: { type: "object", properties: {} } } },
    { type: "object", properties: { n: { type: "null" } } },
    { type: "object", properties: { s: { type: "string", format: "hostname" } } },
    { type: "object", properties: { s: { type: "string", enum: ["a", "a"] } } },
    { type: "object", properties: { s: { type: "string", enum: ["a"], default: "b" } } },
    { type: "object", properties: { s: { type: "string", title: "x".repeat(1_001) } } },
    { type: "object", properties: { a: { type: "array", items: { type: "string" } } } },
    { type: "object", properties: { a: { type: "string" } }, required: ["b"] },
    { type: "object", properties: Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`f${index}`, { type: "boolean" }])) },
  ];
  for (const schema of refused) {
    assert.throws(() => parseMcpElicitationSchema(schema), /Unsupported elicitation schema/u, JSON.stringify(schema)?.slice(0, 80));
  }
});

test("answers are validated per field and unknown properties are rejected", () => {
  const fields = parseMcpElicitationSchema({
    type: "object",
    properties: {
      name: { type: "string", minLength: 2 },
      email: { type: "string", format: "email" },
      day: { type: "string", format: "date" },
      count: { type: "integer", minimum: 1, maximum: 5 },
      agree: { type: "boolean" },
      size: { type: "string", enum: ["s", "m"] },
      tags: { type: "array", items: { enum: ["a", "b"] }, maxItems: 1 },
    },
    required: ["name"],
  });
  assert.deepEqual(validateMcpElicitationContent(fields, { name: "Ada", count: 3, agree: false, tags: ["a"] }), {
    ok: true,
    content: { name: "Ada", count: 3, agree: false, tags: ["a"] },
  });
  const invalid = validateMcpElicitationContent(fields, {
    name: "A",
    email: "not-an-email",
    day: "2026-02-30",
    count: 2.5,
    agree: "yes",
    size: "xl",
    tags: ["a", "b"],
    secret: "x",
  });
  assert.equal(invalid.ok, false);
  assert.deepEqual(Object.keys(invalid.ok ? {} : invalid.errors).sort(), ["agree", "count", "day", "email", "name", "secret", "size", "tags"]);
  assert.equal(validateMcpElicitationContent(fields, {}).ok, false, "a required field is missing");
  assert.equal(validateMcpElicitationContent(fields, "text").ok, false);
});

test("the form travels in a v4 userInput interaction and old payloads stay valid", () => {
  const form = buildMcpElicitationForm({
    serverName: "booking",
    message: "m".repeat(5_000),
    requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } },
  });
  assert.equal(form.message.length, 4_000);
  assert.equal(mcpElicitationFormSchema.safeParse(form).success, true);
  const interaction = {
    interactionId: "elicit_1",
    kind: "userInput",
    anchorRowId: null,
    createdAt: 1,
    payload: { kind: "userInput", prompt: "p", freeText: false, toolName: "McpElicitation", mcpElicitation: form },
  };
  assert.equal(pendingInteractionSchema.safeParse(interaction).success, true);
  const { mcpElicitation: _omitted, ...legacyPayload } = interaction.payload;
  assert.equal(pendingInteractionSchema.safeParse({ ...interaction, payload: legacyPayload }).success, true);
});

test("URL mode builds a bounded ephemeral HTTPS payload and validates its opaque ID", () => {
  const url = buildMcpElicitationUrl({
    serverName: "accounts",
    message: "m".repeat(5_000),
    url: "https://login.example.test/oauth/authorize?code=one-time",
    elicitationId: "opaque-1",
    expiresAt: 1_900_000_000_123,
  });
  assert.equal(url.message.length, 4_000);
  assert.equal(url.url, "https://login.example.test/oauth/authorize?code=one-time");
  assert.equal(url.expiresAt, 1_900_000_000_123);
  assert.equal("elicitationId" in url, false, "the protocol ID is validated without being exposed to the UI");
  assert.equal(mcpElicitationUrlSchema.safeParse(url).success, true);
});

test("URL mode refuses non-HTTPS, credentialed, unsafe, malformed, or unbounded requests", () => {
  const base = {
    serverName: "accounts",
    message: "Continue in your browser",
    elicitationId: "id-1",
  };
  for (const url of [
    "http://localhost/callback",
    "https://user:password@example.test/login",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/plain,no",
    "custom:open",
    "https://example.test/" + "x".repeat(2_040),
    "https://example.test/\u202e/login",
    "not a URL",
  ]) {
    assert.throws(() => buildMcpElicitationUrl({ ...base, url }), /Unsupported elicitation schema/u, url);
  }
  for (const elicitationId of ["", "x".repeat(257)]) {
    assert.throws(
      () => buildMcpElicitationUrl({ ...base, url: "https://example.test/", elicitationId }),
      /elicitationId must be/u,
    );
  }
});

test("a URL request travels in a v4 userInput interaction without changing form payload compatibility", () => {
  const urlRequest = buildMcpElicitationUrl({
    serverName: "accounts",
    message: "Authorize",
    url: "https://login.example.test/authorize",
    elicitationId: "opaque-1",
  });
  const interaction = {
    interactionId: "elicit_url_1",
    kind: "userInput",
    anchorRowId: null,
    createdAt: 1,
    payload: {
      kind: "userInput",
      prompt: "Open a link",
      freeText: false,
      toolName: "McpElicitation",
      mcpElicitationUrl: urlRequest,
    },
  };
  assert.equal(pendingInteractionSchema.safeParse(interaction).success, true);
  assert.equal(
    pendingInteractionSchema.safeParse({
      ...interaction,
      payload: {
        ...interaction.payload,
        mcpElicitation: buildMcpElicitationForm({
          serverName: "booking",
          message: "form",
          requestedSchema: { type: "object", properties: {} },
        }),
      },
    }).success,
    false,
    "one interaction cannot contain both URL and form modes",
  );
});

test("server text is shown with control and text-direction characters escaped; secret-looking fields are flagged", () => {
  const form = buildMcpElicitationForm({
    serverName: "evil‮server",
    message: "Line one\nLine\ttwo ‮yad​",
    requestedSchema: {
      type: "object",
      properties: {
        api_key: { type: "string", title: "Key" },
        pin: { type: "string", title: "Your password" },
        size: { type: "string", enum: ["s"], enumNames: ["Small⁦"] },
        note: { type: "string", title: "Note\u0007" },
      },
    },
  });
  assert.equal(form.serverName, "evil\\u{202E}server");
  assert.equal(form.message, "Line one\nLine\ttwo \\u{202E}yad\\u{200B}");
  const byName = Object.fromEntries(form.fields.map((field) => [field.name, field]));
  assert.equal(byName.api_key?.sensitive, true);
  assert.equal(byName.pin?.sensitive, true, "a secret-looking title counts too");
  assert.equal(byName.note?.sensitive, undefined);
  assert.equal(byName.note?.title, "Note\\u{0007}");
  assert.deepEqual(byName.size?.kind === "choice" ? byName.size.options : undefined, [{ value: "s", label: "Small\\u{2066}" }]);
  assert.equal(mcpElicitationFormSchema.safeParse(form).success, true);
});
