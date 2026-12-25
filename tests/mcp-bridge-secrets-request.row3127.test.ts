// Run with: pnpm exec tsx --test tests/mcp-bridge-secrets-request.row3127.test.ts
// Row 3127 (specs/agent-secret-requests.md): the bridge method `secrets.request` is the whole
// surface an external agent has over a secret ask. Params are the same bounded shapes the in-app
// tool uses; the result is exactly what the Host's store returned — a reference, a file path or a
// plain note. Every arm is strict, so the user's value cannot ride along on any outcome, and no
// arm can carry a key named like a value carrier.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MCP_BRIDGE_METHODS, mcpBridgeParamsSchemas, mcpBridgeResultSchemas } from "../packages/shared/src/mcp-bridge.ts";

const VALID = { workspace: "/work/app", label: "Stripe test key", reason: "The deploy script needs it.", delivery: "reference" as const };

test("secrets.request is a bridge method with bounded, strict params", () => {
  assert.ok((MCP_BRIDGE_METHODS as readonly string[]).includes("secrets.request"));
  const parsed = mcpBridgeParamsSchemas["secrets.request"].safeParse(VALID);
  assert.equal(parsed.success, true);
  const cases: Array<[unknown, string]> = [
    [{ ...VALID, workspace: undefined }, "the project must be named"],
    [{ ...VALID, label: "" }, "an empty label is refused"],
    [{ ...VALID, label: "x".repeat(81) }, "the label cap is 80 (the store's own limit)"],
    [{ ...VALID, reason: "y".repeat(401) }, "the reason cap is 400 (the store's own limit)"],
    [{ ...VALID, delivery: "carrier-pigeon" }, "only the two store deliveries exist"],
    [{ ...VALID, answer: "sk-live-secret" }, "the agent cannot pre-supply an answer"],
    [{ ...VALID, projectKey: "/other" }, "the caller cannot choose the binding: the window's own project key binds it"],
    [VALID, "delivery defaults"],
  ];
  for (const [params, why] of cases.slice(0, -1)) {
    assert.equal(mcpBridgeParamsSchemas["secrets.request"].safeParse(params).success, false, why);
  }
  const defaulted = mcpBridgeParamsSchemas["secrets.request"].safeParse({ workspace: VALID.workspace, label: VALID.label, reason: VALID.reason });
  assert.equal(defaulted.success, true, "delivery is optional");
  assert.equal((defaulted.data as { delivery: string }).delivery, "reference");
});

test("the result union accepts only the store's outcomes and can never carry the value", () => {
  const arms = [
    { ok: true, delivery: "reference", reference: "{{secret:0123456789abcdef}}", expiresAt: 9 },
    { ok: true, delivery: "file", path: "/Users/u/.orvlet/secret-requests/secret-0123456789abcdef", expiresAt: 9 },
    {
      ok: true,
      delivery: "file",
      files: {
        email: "/Users/u/.orvlet/secret-requests/secret-0123456789abcdef-email",
        password: "/Users/u/.orvlet/secret-requests/secret-0123456789abcdef-password",
      },
      expiresAt: 9,
    },
    { ok: false, note: "The user declined this request. Do not ask again." },
  ];
  for (const arm of arms) {
    assert.equal(mcpBridgeResultSchemas["secrets.request"].safeParse(arm).success, true, JSON.stringify(arm));
  }
  const rejects: Array<[unknown, string]> = [
    [{ ...arms[0], answer: "sk-live-secret" }, "a strict reference arm rejects a value key"],
    [{ ...arms[1], value: "sk-live-secret" }, "a strict file arm rejects a value key"],
    [{ ...arms[2], value: "sk-live-secret" }, "a strict multi-file arm rejects a value key"],
    [{ ...arms[3], value: "sk-live-secret" }, "a strict note arm rejects a value key"],
    [{ ok: true, delivery: "file", files: {}, expiresAt: 9 }, "multi-file delivery requires at least one path"],
    [{ ok: true, delivery: "inline", value: "sk-live-secret" }, "there is no inline-value delivery"],
    [{ ok: true, reference: "{{secret:0123456789abcdef}}" }, "an outcome must name its delivery"],
    [{ ok: false, note: "" }, "a note is never empty"],
    [{ ok: true, delivery: "reference", reference: "", expiresAt: 9 }, "an empty reference is refused"],
  ];
  for (const [outcome, why] of rejects) {
    assert.equal(mcpBridgeResultSchemas["secrets.request"].safeParse(outcome).success, false, why);
  }
});

test("Wave 1E: secrets.request validates multi-field, url scheme, and direct value handoff cleanly", () => {
  const fields = [
    { name: "email", label: "Email", secret: false, placeholder: "alice@example.com" },
    { name: "password", label: "Password", secret: true },
  ];
  assert.equal(
    mcpBridgeParamsSchemas["secrets.request"].safeParse({
      ...VALID,
      delivery: "file",
      fields,
      url: "https://dashboard.example.com/tokens",
    }).success,
    true,
  );
  assert.equal(
    mcpBridgeParamsSchemas["secrets.request"].safeParse({
      ...VALID,
      url: "http://127.0.0.1:8080/login",
    }).success,
    true,
  );
  assert.equal(
    mcpBridgeParamsSchemas["secrets.request"].safeParse({
      ...VALID,
      value: "pasted-chat-secret-token",
    }).success,
    true,
  );
  const invalid: Array<[unknown, string]> = [
    [{ ...VALID, fields }, "multi-field rejected under reference mode"],
    [{ ...VALID, delivery: "file", fields, value: "pasted" }, "value cannot combine with fields"],
    [{ ...VALID, delivery: "file", fields: [{ name: "a", label: "A" }, { name: "a", label: "B" }] }, "duplicate field names rejected"],
    [{ ...VALID, delivery: "file", fields: [{ name: "__proto__", label: "Bad" }] }, "prototype key rejected"],
    [{ ...VALID, delivery: "file", fields: [{ name: "../x", label: "Bad" }] }, "path traversal field name rejected"],
    [{ ...VALID, url: "javascript:alert(1)" }, "javascript: URL rejected"],
    [{ ...VALID, url: "file:///etc/passwd" }, "file: URL rejected"],
    [{ ...VALID, url: "http://example.com/login" }, "non-loopback http: URL rejected"],
  ];
  for (const [params, why] of invalid) {
    assert.equal(mcpBridgeParamsSchemas["secrets.request"].safeParse(params).success, false, why);
  }
});
