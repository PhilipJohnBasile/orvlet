// Run with: pnpm exec tsx --test tests/aws-profile-role-chain-v153-row-906.test.ts
// Use an isolated AWS home and a loopback STS endpoint; never reads the real credentials or calls AWS.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { signAwsRequest } from "../apps/orvlet-cli/packages/adapters/src/model/aws-sigv4.ts";
import { resolveAwsProfileCredentials } from "../packages/services/src/model-provider/credentialSources/awsCredentials.ts";

const roots: string[] = [];
test.after(async () => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

async function isolatedHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-aws-role-v153-"));
  roots.push(home);
  return home;
}

async function requestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function assertStsSignature(input: {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
  readonly origin: string;
}): void {
  const authorization = String(input.headers.authorization ?? "");
  const match = /Credential=AKIDSOURCE\/(\d{8})\/us-east-1\/sts\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})/u.exec(authorization);
  assert.ok(match, "the request uses the source profile credentials and STS signing scope");
  const dateText = String(input.headers["x-amz-date"] ?? "");
  const date = new Date(`${dateText.slice(0, 4)}-${dateText.slice(4, 6)}-${dateText.slice(6, 8)}T${dateText.slice(9, 11)}:${dateText.slice(11, 13)}:${dateText.slice(13, 15)}Z`);
  const signed = signAwsRequest({
    method: input.method,
    url: new URL(input.url, input.origin),
    headers: {
      "content-type": String(input.headers["content-type"] ?? ""),
      "x-amz-date": dateText,
      "x-amz-security-token": String(input.headers["x-amz-security-token"] ?? ""),
    },
    body: input.body,
    region: "us-east-1",
    service: "sts",
    credentials: { accessKeyId: "AKIDSOURCE", secretAccessKey: "synthetic-source-secret", sessionToken: "synthetic-source-token" },
    date,
  });
  assert.equal(signed.signature, match![3]);
}

test("source_profile role chains exchange source credentials for signed STS role credentials", async () => {
  const home = await isolatedHome();
  await mkdir(join(home, ".aws"), { recursive: true });
  await writeFile(join(home, ".aws", "config"), [
    "[profile bedrock-role]",
    "role_arn = arn:aws:iam::123456789012:role/BedrockAccess",
    "source_profile = base",
    "role_session_name = orvlet-row-906",
    "duration_seconds = 3600",
    "external_id = fixture-external-id",
    "region = us-east-1",
    "[profile base]",
    "region = us-east-1",
    "",
  ].join("\n"));
  await writeFile(join(home, ".aws", "credentials"), [
    "[base]",
    "aws_access_key_id = AKIDSOURCE",
    "aws_secret_access_key = synthetic-source-secret",
    "aws_session_token = synthetic-source-token",
    "",
  ].join("\n"));

  let captured: { method: string; url: string; headers: IncomingMessage["headers"]; body: string } | undefined;
  const server = createServer(async (request, response: ServerResponse) => {
    captured = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body: await requestBody(request) };
    response.writeHead(200, { "content-type": "text/xml" });
    response.end(`<?xml version="1.0"?><AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>ASIAASSUMED</AccessKeyId><SecretAccessKey>synthetic-assumed-secret</SecretAccessKey><SessionToken>synthetic-assumed-token</SessionToken><Expiration>2030-01-02T03:04:05Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    const result = await resolveAwsProfileCredentials("bedrock-role", {
      env: { PATH: process.env.PATH ?? "" },
      homeDir: home,
      fetch: globalThis.fetch,
      stsEndpointUrl: () => origin,
    });
    assert.deepEqual(result, {
      accessKeyId: "ASIAASSUMED",
      secretAccessKey: "synthetic-assumed-secret",
      sessionToken: "synthetic-assumed-token",
      expiresAt: Date.parse("2030-01-02T03:04:05Z"),
    });
    assert.equal(captured?.method, "POST");
    assert.equal(captured?.url, "/");
    assertStsSignature({ ...captured!, origin });
    const form = new URLSearchParams(captured!.body);
    assert.equal(form.get("Action"), "AssumeRole");
    assert.equal(form.get("RoleArn"), "arn:aws:iam::123456789012:role/BedrockAccess");
    assert.equal(form.get("RoleSessionName"), "orvlet-row-906");
    assert.equal(form.get("DurationSeconds"), "3600");
    assert.equal(form.get("ExternalId"), "fixture-external-id");
    assert.equal(form.get("Version"), "2011-06-15");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("source_profile cycles are refused before a request is sent", async () => {
  const home = await isolatedHome();
  await mkdir(join(home, ".aws"), { recursive: true });
  await writeFile(join(home, ".aws", "config"), [
    "[profile one]",
    "role_arn = arn:aws:iam::123456789012:role/One",
    "source_profile = two",
    "[profile two]",
    "role_arn = arn:aws:iam::123456789012:role/Two",
    "source_profile = one",
    "",
  ].join("\n"));
  await assert.rejects(
    resolveAwsProfileCredentials("one", { env: { PATH: "" }, homeDir: home, fetch: globalThis.fetch }),
    /contains a cycle at profile 'one'/u,
  );
});
