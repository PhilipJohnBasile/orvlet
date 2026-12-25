// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/request-secret.wave1e.test.ts
// Wave 1E (specs/agent-secret-requests.md): RequestSecret v2 tool contract, JSON Schema
// materialization, direct pasted `value` handoff without a redundant card or secret leakage,
// multi-field `delivery: "file"` + file cleanup, and secret-provider ref answers.
import assert from "node:assert/strict";
import test from "node:test";
import {
  RequestSecretInputJsonSchema,
  RequestSecretInputSchema,
  type McpElicitationRequest,
} from "@orvlet/contracts";
import { buildMcpElicitationForm } from "@orvlet/shared/mcp-elicitation";
import {
  setSecretRequestStore,
  type SecretRequestStoreParams,
  type SecretRequestStoreResponse,
} from "@orvlet/shared/pasted-secrets";
import {
  consumeDeliveredSecretFiles,
  requestSecretToolEntry,
} from "../src/tool/handlers/request-secret.js";
import { readMcpElicitationAnswer } from "../src/tool/executor/mcp-elicitation.js";

function makeContext(ask?: (request: McpElicitationRequest) => Promise<unknown>) {
  return {
    toolCallId: "tc-wave1e-1",
    workspaceRoot: "/work/project",
    workspaceIdentity: "ws:project",
    abortSignal: new AbortController().signal,
    ...(ask ? { mcpElicitation: { handler: ask } } : {}),
  } as never;
}

test("RequestSecretInputSchema and lazy JSON Schema materialize cleanly and enforce Wave 1E bounds", () => {
  const jsonSchema = JSON.parse(JSON.stringify(RequestSecretInputJsonSchema)) as {
    properties?: Record<string, unknown>;
  };
  assert.ok(jsonSchema.properties?.fields, "fields property is exposed in JSON Schema");
  assert.ok(jsonSchema.properties?.url, "url property is exposed in JSON Schema");
  assert.ok(jsonSchema.properties?.value, "value property is exposed in JSON Schema");
  assert.ok(jsonSchema.properties?.placeholder, "placeholder property is exposed in JSON Schema");

  assert.equal(
    RequestSecretInputSchema.safeParse({
      label: "Portal login",
      reason: "Sign in to fetch test artifacts.",
      delivery: "file",
      url: "https://portal.example.test/login",
      fields: [
        { name: "email", label: "Email", secret: false },
        { name: "password", label: "Password", secret: true },
      ],
    }).success,
    true,
  );
  assert.equal(
    RequestSecretInputSchema.safeParse({
      label: "Portal login",
      reason: "Wrong delivery mode.",
      delivery: "reference",
      fields: [{ name: "email", label: "Email", secret: false }],
    }).success,
    false,
    "rejects multi-field under reference mode",
  );
  assert.equal(
    RequestSecretInputSchema.safeParse({
      label: "Portal login",
      reason: "Unsafe URL.",
      url: "javascript:alert(1)",
    }).success,
    false,
    "rejects javascript: URL",
  );
});

test("RequestSecret pasted value handoff stores directly without opening a card and never leaks value", async (t) => {
  const storedCalls: SecretRequestStoreParams[] = [];
  let askCalls = 0;
  setSecretRequestStore({
    store: async (params): Promise<SecretRequestStoreResponse> => {
      storedCalls.push(params);
      return { ok: true, delivery: "reference", reference: "{{secret:0123456789abcdef}}", expiresAt: 12345 };
    },
    consumeFile: async () => undefined,
  });
  t.after(() => setSecretRequestStore(undefined));

  const secret = "sk-live-pasted-value-never-echo-999";
  const output = await requestSecretToolEntry.handler(
    {
      label: "Pasted API key",
      reason: "Convert pasted chat secret to a one-use reference.",
      delivery: "reference",
      value: secret,
    },
    makeContext(async () => {
      askCalls += 1;
      return { action: "cancel" };
    }),
  );

  assert.equal(askCalls, 0, "no redundant card is opened when value is handed off");
  assert.equal(storedCalls.length, 1);
  assert.deepEqual(storedCalls[0]?.answer, { kind: "value", value: secret });
  assert.equal(storedCalls[0]?.projectKey, "ws:project");
  const serialized = JSON.stringify(output);
  assert.equal(serialized.includes(secret), false, "tool output never echoes the secret value");
  assert.equal((output as { status: string }).status, "provided");
  assert.equal((output as { reference?: string }).reference, "{{secret:0123456789abcdef}}");

  // Even when the store rejects with an error containing the secret, nothing leaks back.
  setSecretRequestStore({
    store: async () => {
      throw new Error(`store failed near ${secret}`);
    },
    consumeFile: async () => undefined,
  });
  const failed = await requestSecretToolEntry.handler(
    { label: "Pasted API key", reason: "Handoff", value: secret },
    makeContext(),
  );
  assert.equal(JSON.stringify(failed).includes(secret), false, "error path never echoes value");
});

test("RequestSecret multi-field delivery returns files map and consumes every referenced file", async (t) => {
  const seenRequests: McpElicitationRequest[] = [];
  const consumed: string[] = [];
  const storedCalls: SecretRequestStoreParams[] = [];
  setSecretRequestStore({
    store: async (params): Promise<SecretRequestStoreResponse> => {
      storedCalls.push(params);
      return {
        ok: true,
        delivery: "file",
        files: {
          email: "/tmp/orvlet-test/secret-1-email",
          password: "/tmp/orvlet-test/secret-1-password",
        },
        expiresAt: 99999,
      };
    },
    consumeFile: async (path) => {
      consumed.push(path);
    },
  });
  t.after(() => setSecretRequestStore(undefined));

  const output = await requestSecretToolEntry.handler(
    {
      label: "Staging credentials",
      reason: "Authenticate CLI to staging.",
      delivery: "file",
      url: "https://staging.example.test/login",
      fields: [
        { name: "email", label: "Email", secret: false, placeholder: "dev@example.test" },
        { name: "password", label: "Password", secret: true },
      ],
    },
    makeContext(async (req) => {
      seenRequests.push(req);
      return {
        action: "accept",
        content: { email: "dev@example.test" },
        secretReferences: { password: "op://Private/Staging/password" },
      };
    }),
  );

  assert.equal(seenRequests.length, 1);
  const req = seenRequests[0]!;
  assert.equal(req.mode, "form");
  if (req.mode === "form") {
    assert.equal(req.signInUrl, "https://staging.example.test/login");
    assert.equal(req.delivery, "file");
    assert.deepEqual(req.secretFieldOverrides, {
      email: { secret: false, placeholder: "dev@example.test" },
      password: { secret: true },
    });
  }
  assert.deepEqual(storedCalls[0]?.answer, {
    kind: "fields",
    values: { email: "dev@example.test" },
    references: { password: "op://Private/Staging/password" },
  });
  assert.deepEqual((output as { files?: Record<string, string> }).files, {
    email: "/tmp/orvlet-test/secret-1-email",
    password: "/tmp/orvlet-test/secret-1-password",
  });

  await consumeDeliveredSecretFiles({
    command: 'cli login --email "$(cat /tmp/orvlet-test/secret-1-email)" --pw-file /tmp/orvlet-test/secret-1-password',
  });
  assert.deepEqual(consumed.sort(), [
    "/tmp/orvlet-test/secret-1-email",
    "/tmp/orvlet-test/secret-1-password",
  ]);
});

test("readMcpElicitationAnswer accepts valid secretReferences only on secretRequest forms", () => {
  const secretForm = buildMcpElicitationForm({
    serverName: "Orvlet",
    message: "Provide API token",
    presentation: "secretRequest",
    requestedSchema: {
      type: "object",
      properties: { secret_value: { type: "string", title: "API token (secret)" } },
      required: ["secret_value"],
    },
  });
  const ok = readMcpElicitationAnswer(secretForm, {
    decision: "modify",
    modifiedInput: {
      action: "accept",
      content: {},
      secretReferences: { secret_value: "op://Private/API/token" },
    },
    resolvedAt: new Date(),
  });
  assert.deepEqual(ok, {
    action: "accept",
    content: {},
    secretReferences: { secret_value: "op://Private/API/token" },
  });

  const badRef = readMcpElicitationAnswer(secretForm, {
    decision: "modify",
    modifiedInput: {
      action: "accept",
      content: {},
      secretReferences: { secret_value: "not-a-valid-ref" },
    },
    resolvedAt: new Date(),
  });
  assert.deepEqual(badRef, { action: "cancel" });

  // Untrusted MCP server form never accepts secretReferences bypassing content validation.
  const mcpForm = buildMcpElicitationForm({
    serverName: "third-party",
    message: "Provide token",
    requestedSchema: {
      type: "object",
      properties: { token: { type: "string" } },
      required: ["token"],
    },
  });
  const ignoredOnMcp = readMcpElicitationAnswer(mcpForm, {
    decision: "modify",
    modifiedInput: {
      action: "accept",
      content: {},
      secretReferences: { token: "op://Private/API/token" },
    },
    resolvedAt: new Date(),
  });
  assert.deepEqual(ignoredOnMcp, { action: "cancel" });
});
