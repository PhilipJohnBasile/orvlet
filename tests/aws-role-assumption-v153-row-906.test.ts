// Run with: pnpm exec tsx --test tests/aws-role-assumption-v153-row-906.test.ts
// Exercise the explicit STS AssumeRole request with synthetic credentials and a loopback server only.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import { signAwsRequest } from "../apps/orvlet-cli/packages/adapters/src/model/aws-sigv4.ts";
import { assumeAwsRole } from "../packages/services/src/model-provider/credentialSources/awsRoleAssumption.ts";

async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

test("AssumeRole sends a signed Query API request and validates temporary credentials", async () => {
  let request: { method?: string; url?: string; headers?: IncomingMessage["headers"]; body?: string } | undefined;
  const server = createServer(async (incoming, response: ServerResponse) => {
    request = { method: incoming.method, url: incoming.url, headers: incoming.headers, body: await bodyOf(incoming) };
    response.writeHead(200, { "content-type": "text/xml" });
    response.end(`<?xml version="1.0"?><AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>ASIAFIXTURE</AccessKeyId><SecretAccessKey>synthetic-assumed-secret</SecretAccessKey><SessionToken>synthetic-assumed-token</SessionToken><Expiration>2030-01-02T03:04:05Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`;
  try {
    const result = await assumeAwsRole({
      roleArn: "arn:aws:iam::123456789012:role/FixtureRole",
      roleSessionName: "orvlet-test",
      durationSeconds: 3600,
      externalId: "fixture-external-id",
      region: "us-east-1",
      credentials: { accessKeyId: "AKIDSOURCE", secretAccessKey: "synthetic-source-secret", sessionToken: "synthetic-source-token" },
      fetch: globalThis.fetch,
      endpoint,
    });
    assert.deepEqual(result, {
      accessKeyId: "ASIAFIXTURE",
      secretAccessKey: "synthetic-assumed-secret",
      sessionToken: "synthetic-assumed-token",
      expiresAt: Date.parse("2030-01-02T03:04:05Z"),
    });
    assert.equal(request?.method, "POST");
    assert.equal(request?.url, "/");
    const form = new URLSearchParams(request?.body);
    assert.deepEqual([...form.entries()], [
      ["Action", "AssumeRole"],
      ["Version", "2011-06-15"],
      ["RoleArn", "arn:aws:iam::123456789012:role/FixtureRole"],
      ["RoleSessionName", "orvlet-test"],
      ["DurationSeconds", "3600"],
      ["ExternalId", "fixture-external-id"],
    ]);
    const authorization = String(request?.headers?.authorization ?? "");
    const signature = /Credential=AKIDSOURCE\/(\d{8})\/us-east-1\/sts\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})/u.exec(authorization);
    assert.ok(signature, "the call is signed for the regional STS service");
    const dateValue = String(request?.headers?.["x-amz-date"] ?? "");
    const date = new Date(`${dateValue.slice(0, 4)}-${dateValue.slice(4, 6)}-${dateValue.slice(6, 8)}T${dateValue.slice(9, 11)}:${dateValue.slice(11, 13)}:${dateValue.slice(13, 15)}Z`);
    const expected = signAwsRequest({
      method: request!.method!,
      url: new URL(request!.url!, endpoint),
      headers: {
        "content-type": String(request?.headers?.["content-type"] ?? ""),
        "x-amz-date": dateValue,
        "x-amz-security-token": String(request?.headers?.["x-amz-security-token"] ?? ""),
      },
      body: request!.body!,
      region: "us-east-1",
      service: "sts",
      credentials: { accessKeyId: "AKIDSOURCE", secretAccessKey: "synthetic-source-secret", sessionToken: "synthetic-source-token" },
      date,
    });
    assert.equal(expected.signature, signature![3]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("role chaining rejects durations beyond one hour before network access", async () => {
  let calls = 0;
  await assert.rejects(
    assumeAwsRole({
      roleArn: "arn:aws:iam::123456789012:role/FixtureRole",
      durationSeconds: 3601,
      region: "us-east-1",
      credentials: { accessKeyId: "ASIAFIXTURE", secretAccessKey: "synthetic-source-secret", expiresAt: Date.now() + 60_000 },
      fetch: async () => {
        calls += 1;
        throw new Error("not reached");
      },
      endpoint: "https://sts.us-east-1.amazonaws.com",
    }),
    /duration_seconds must be between 900 and 3600/u,
  );
  assert.equal(calls, 0);
});

test("an STS endpoint override cannot send source credentials to a non-loopback host", async () => {
  let calls = 0;
  await assert.rejects(
    assumeAwsRole({
      roleArn: "arn:aws:iam::123456789012:role/FixtureRole",
      region: "us-east-1",
      credentials: { accessKeyId: "AKIDSOURCE", secretAccessKey: "synthetic-source-secret" },
      fetch: async () => {
        calls += 1;
        throw new Error("not reached");
      },
      endpoint: "https://example.invalid",
    }),
    /available only for loopback tests/u,
  );
  assert.equal(calls, 0);
});

test("a role ARN and STS region from different AWS partitions are refused", async () => {
  let calls = 0;
  await assert.rejects(
    assumeAwsRole({
      roleArn: "arn:aws-cn:iam::123456789012:role/FixtureRole",
      region: "us-east-1",
      credentials: { accessKeyId: "AKIDSOURCE", secretAccessKey: "synthetic-source-secret" },
      fetch: async () => {
        calls += 1;
        throw new Error("not reached");
      },
    }),
    /region does not match the role ARN partition/u,
  );
  assert.equal(calls, 0);
});
