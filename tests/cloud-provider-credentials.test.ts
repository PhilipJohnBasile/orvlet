// Run with: pnpm exec tsx --test tests/cloud-provider-credentials.test.ts
// specs/cloud-provider-credentials.md: the Host's credential sources with fixture files in an
// isolated HOME and fake token and SSO servers on 127.0.0.1. Nothing contacts AWS or Google and the
// user's real ~/.aws and gcloud files are never read (every resolver gets a temporary home and an
// environment without AWS_* or GOOGLE_* variables).
import assert from "node:assert/strict";
import { createHash, createVerify, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createProviderCredentialSourceResolver } from "../packages/services/src/model-provider/credentialSources/credentialSourceResolver.ts";
import { splitCommandLine, parseAwsIni } from "../packages/services/src/model-provider/credentialSources/awsCredentials.ts";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ProviderApiConfig,
  ProviderConfig,
} from "../packages/provider/src/index.ts";
import type { OrvletProviderRuntimeHeadersRequestParams } from "../packages/shared/src/index.ts";

const NODE = process.execPath;
const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function isolatedHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-cloud-creds-"));
  roots.push(root);
  return root;
}

/** An environment without the user's AWS or Google variables. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "" };
  return { ...env, ...extra };
}

/** Captures what the Host's service logger prints while `run` executes. */
async function captureConsole<T>(run: () => Promise<T>): Promise<{ result?: T; error?: unknown; lines: string[] }> {
  const lines: string[] = [];
  const originals = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
  const record = (...args: unknown[]) => lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  console.log = record;
  console.warn = record;
  console.error = record;
  console.info = record;
  console.debug = record;
  try {
    return { result: await run(), lines };
  } catch (error) {
    return { error, lines };
  } finally {
    Object.assign(console, originals);
  }
}

async function withServer(
  handler: (request: IncomingMessage, body: string, response: ServerResponse) => void,
  run: (origin: string) => Promise<void>,
): Promise<void> {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    handler(request, Buffer.concat(chunks).toString(), response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const noStoredKey = async () => undefined;

// ---------------------------------------------------------------- API key helper

test("the helper runs without a shell, its trimmed output is the key and it is cached for the TTL", async () => {
  const home = await isolatedHome();
  const counter = join(home, "runs");
  const script = join(home, "helper.mjs");
  await writeFile(
    script,
    `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(counter)}, "x");
const runs = readFileSync(${JSON.stringify(counter)}, "utf8").length;
process.stdout.write("  synthetic-helper-key-" + runs + "-" + JSON.stringify(process.argv.slice(2)) + "\\n");`,
  );
  let now = 1_000_000;
  const resolver = createProviderCredentialSourceResolver({ env: cleanEnv(), homeDir: home, now: () => now });
  const source = { type: "command" as const, command: [NODE, script, "$HOME", "a b", "*", "|", "x;y"], ttlSeconds: 60 };
  const first = await resolver.resolve({ providerId: "p", source, loadStoredApiKey: noStoredKey });
  // No shell: variables, globs, pipes and separators arrive literally as single arguments.
  assert.equal(first.apiKey, `synthetic-helper-key-1-${JSON.stringify(["$HOME", "a b", "*", "|", "x;y"])}`);
  const second = await resolver.resolve({ providerId: "p", source, loadStoredApiKey: noStoredKey });
  assert.equal(second.apiKey, first.apiKey, "cached within the TTL");
  now += 61_000;
  const third = await resolver.resolve({ providerId: "p", source, loadStoredApiKey: noStoredKey });
  assert.match(third.apiKey!, /^synthetic-helper-key-2-/u, "run again after the TTL");
  const refreshed = await resolver.resolve({ providerId: "p", source, loadStoredApiKey: noStoredKey, refresh: true });
  assert.match(refreshed.apiKey!, /^synthetic-helper-key-3-/u, "a refresh runs the helper again");
  resolver.forget("p");
  const afterForget = await resolver.resolve({ providerId: "p", source, loadStoredApiKey: noStoredKey });
  assert.match(afterForget.apiKey!, /^synthetic-helper-key-4-/u);
  // A changed command is a different source and is never answered from the cache.
  const changed = await resolver.resolve({
    providerId: "p",
    source: { ...source, command: [NODE, script] },
    loadStoredApiKey: noStoredKey,
  });
  assert.match(changed.apiKey!, /^synthetic-helper-key-5-/u);
  assert.equal((await readFile(counter, "utf8")).length, 5);
});

test("concurrent requests share one helper run; TTL 0 runs it for every request", async () => {
  const home = await isolatedHome();
  const counter = join(home, "runs");
  const script = join(home, "slow.mjs");
  await writeFile(
    script,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(counter)}, "x");
setTimeout(() => process.stdout.write("synthetic-shared-key"), 200);`,
  );
  const resolver = createProviderCredentialSourceResolver({ env: cleanEnv(), homeDir: home });
  const source = { type: "command" as const, command: [NODE, script], ttlSeconds: 0 };
  const results = await Promise.all(
    [0, 1, 2].map(() => resolver.resolve({ providerId: "p", source, loadStoredApiKey: noStoredKey })),
  );
  assert.deepEqual(results.map((result) => result.apiKey), ["synthetic-shared-key", "synthetic-shared-key", "synthetic-shared-key"]);
  assert.equal((await readFile(counter, "utf8")).length, 1, "one run for three concurrent requests");
  await resolver.resolve({ providerId: "p", source, loadStoredApiKey: noStoredKey });
  assert.equal((await readFile(counter, "utf8")).length, 2, "TTL 0 is not cached");
});

test("a helper that hangs is killed at the timeout; failures never include its output or stderr", async () => {
  const home = await isolatedHome();
  const resolver = createProviderCredentialSourceResolver({ env: cleanEnv(), homeDir: home });
  const secret = "synthetic-leaked-secret-123456";
  const started = Date.now();
  const hang = await captureConsole(() =>
    resolver.resolve({
      providerId: "p-hang",
      source: {
        type: "command",
        command: [NODE, "-e", `process.stdout.write(${JSON.stringify(secret)}); setInterval(() => {}, 1000)`],
        timeoutMs: 1_000,
      },
      loadStoredApiKey: noStoredKey,
    }),
  );
  assert.ok(Date.now() - started < 5_000, "killed at the timeout");
  assert.equal((hang.error as Error).message, "The API key helper did not finish within 1 second.");

  const exit = await captureConsole(() =>
    resolver.resolve({
      providerId: "p-exit",
      source: {
        type: "command",
        command: [NODE, "-e", `process.stdout.write(${JSON.stringify(secret)}); process.stderr.write(${JSON.stringify(secret)}); process.exit(2)`],
      },
      loadStoredApiKey: noStoredKey,
    }),
  );
  assert.equal((exit.error as Error).message, "The API key helper exited with code 2.");

  const lines = await captureConsole(() =>
    resolver.resolve({
      providerId: "p-lines",
      source: { type: "command", command: [NODE, "-e", `console.log("line one"); console.log(${JSON.stringify(secret)})`] },
      loadStoredApiKey: noStoredKey,
    }),
  );
  assert.equal((lines.error as Error).message, "The API key helper must print only the key on one line.");

  const missing = await captureConsole(() =>
    resolver.resolve({
      providerId: "p-missing",
      source: { type: "command", command: [join(home, "no-such-helper")] },
      loadStoredApiKey: noStoredKey,
    }),
  );
  assert.match((missing.error as Error).message, /program was not found/u);

  const ok = await captureConsole(() =>
    resolver.resolve({
      providerId: "p-ok",
      source: { type: "command", command: [NODE, "-e", `process.stdout.write(${JSON.stringify(secret)})`] },
      loadStoredApiKey: noStoredKey,
    }),
  );
  assert.equal(ok.result?.apiKey, secret);
  for (const outcome of [hang, exit, lines, missing, ok]) {
    assert.equal(String((outcome.error as Error | undefined)?.message ?? "").includes(secret), false);
    for (const line of outcome.lines) assert.equal(line.includes(secret), false, line);
  }
  // The log names the provider, duration and outcome only.
  assert.ok(ok.lines.some((line) => line.includes("provider.credential.helper") && line.includes("p-ok") && line.includes('"outcome":"ok"')));
  assert.ok(exit.lines.some((line) => line.includes('"outcome":"failed"')));
});

// ---------------------------------------------------------------- AWS

async function writeAws(home: string, files: { config?: string; credentials?: string }): Promise<void> {
  await mkdir(join(home, ".aws"), { recursive: true });
  if (files.config !== undefined) await writeFile(join(home, ".aws", "config"), files.config);
  if (files.credentials !== undefined) await writeFile(join(home, ".aws", "credentials"), files.credentials);
}

test("AWS profile: static keys, credentials-file precedence, environment and stored keys", async () => {
  const home = await isolatedHome();
  await writeAws(home, {
    config: "[default]\nregion = aa-test-1\n[profile team]\naws_access_key_id = AKIDCONFIGTEAM\naws_secret_access_key = config-secret\n",
    credentials: "# comment\n[default]\naws_access_key_id = AKIDDEFAULT\naws_secret_access_key = default-secret\n\n[team]\naws_access_key_id = AKIDCREDSTEAM\naws_secret_access_key = creds-secret\naws_session_token = team-token\n",
  });
  const resolver = createProviderCredentialSourceResolver({ env: cleanEnv(), homeDir: home });
  const profile = (name?: string) =>
    resolver.resolve({
      providerId: `aws-${name ?? "default"}`,
      source: { type: "aws", region: "us-east-1", keys: "profile", ...(name ? { profile: name } : {}) },
      loadStoredApiKey: noStoredKey,
    });
  assert.deepEqual((await profile()).aws, { accessKeyId: "AKIDDEFAULT", secretAccessKey: "default-secret" });
  assert.deepEqual((await profile("team")).aws, {
    accessKeyId: "AKIDCREDSTEAM",
    secretAccessKey: "creds-secret",
    sessionToken: "team-token",
  });
  await assert.rejects(profile("absent"), /AWS profile 'absent' was not found/u);

  const envResolver = createProviderCredentialSourceResolver({
    env: cleanEnv({ AWS_ACCESS_KEY_ID: "AKIDENV", AWS_SECRET_ACCESS_KEY: "env-secret", AWS_SESSION_TOKEN: "env-token" }),
    homeDir: home,
  });
  assert.deepEqual(
    (await envResolver.resolve({ providerId: "e", source: { type: "aws", region: "us-east-1", keys: "environment" }, loadStoredApiKey: noStoredKey })).aws,
    { accessKeyId: "AKIDENV", secretAccessKey: "env-secret", sessionToken: "env-token" },
  );
  await assert.rejects(
    resolver.resolve({ providerId: "e2", source: { type: "aws", region: "us-east-1", keys: "environment" }, loadStoredApiKey: noStoredKey }),
    /AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are not set/u,
  );
  assert.deepEqual(
    (await resolver.resolve({
      providerId: "s",
      source: { type: "aws", region: "us-east-1", keys: "stored" },
      loadStoredApiKey: async () => "AKIDSTORED:stored-secret",
    })).aws,
    { accessKeyId: "AKIDSTORED", secretAccessKey: "stored-secret" },
  );
  await assert.rejects(
    resolver.resolve({ providerId: "s2", source: { type: "aws", region: "us-east-1", keys: "stored" }, loadStoredApiKey: noStoredKey }),
    /stored AWS keys are incomplete/u,
  );
});

test("AWS profile files are cached, and a refresh reads them again", async () => {
  const home = await isolatedHome();
  await writeAws(home, { credentials: "[default]\naws_access_key_id = AKIDONE\naws_secret_access_key = one\n" });
  const resolver = createProviderCredentialSourceResolver({ env: cleanEnv(), homeDir: home });
  const source = { type: "aws" as const, region: "us-east-1", keys: "profile" as const };
  assert.equal((await resolver.resolve({ providerId: "c", source, loadStoredApiKey: noStoredKey })).aws?.accessKeyId, "AKIDONE");
  await writeAws(home, { credentials: "[default]\naws_access_key_id = AKIDTWO\naws_secret_access_key = two\n" });
  assert.equal((await resolver.resolve({ providerId: "c", source, loadStoredApiKey: noStoredKey })).aws?.accessKeyId, "AKIDONE");
  assert.equal(
    (await resolver.resolve({ providerId: "c", source, loadStoredApiKey: noStoredKey, refresh: true })).aws?.accessKeyId,
    "AKIDTWO",
  );
});

test("AWS credential_process is split into argv without a shell and its JSON is the credential", async () => {
  const home = await isolatedHome();
  const dir = join(home, "dir with space");
  await mkdir(dir);
  const script = join(dir, "creds.mjs");
  await writeFile(
    script,
    `process.stdout.write(JSON.stringify({ Version: 1, AccessKeyId: "AKIDPROCESS", SecretAccessKey: "process-secret", SessionToken: "process-token", Expiration: new Date(Date.now() + 3600e3).toISOString(), Args: process.argv.slice(2) }));`,
  );
  await writeAws(home, {
    config: `[profile proc]\ncredential_process = "${NODE}" '${script}' --flag "two words" plain\\ escaped\n[profile bad]\ncredential_process = "${NODE}" -e "process.stdout.write('not json')"\n[profile slow]\ncredential_process = "${NODE}" -e "setInterval(()=>{},1000)"\n`,
  });
  assert.deepEqual(splitCommandLine(`a "b c" 'd e' f\\ g "h\\"i"`), ["a", "b c", "d e", "f g", 'h"i']);
  assert.throws(() => splitCommandLine(`"unterminated`), /unterminated quote/u);
  const resolver = createProviderCredentialSourceResolver({ env: cleanEnv(), homeDir: home });
  const resolved = await resolver.resolve({
    providerId: "proc",
    source: { type: "aws", region: "us-east-1", keys: "profile", profile: "proc" },
    loadStoredApiKey: noStoredKey,
  });
  assert.deepEqual(resolved.aws, { accessKeyId: "AKIDPROCESS", secretAccessKey: "process-secret", sessionToken: "process-token" });
  await assert.rejects(
    resolver.resolve({ providerId: "bad", source: { type: "aws", region: "us-east-1", keys: "profile", profile: "bad" }, loadStoredApiKey: noStoredKey }),
    /did not print JSON credentials/u,
  );
});

test("AWS SSO profiles use the CLI's cached token; expired logins and missing source profiles are refused", async () => {
  const home = await isolatedHome();
  const requests: Array<{ url: string; token: string | undefined }> = [];
  await withServer(
    (request, _body, response) => {
      requests.push({ url: request.url ?? "", token: request.headers["x-amz-sso_bearer_token"] as string | undefined });
      if (request.headers["x-amz-sso_bearer_token"] !== "synthetic-sso-access-token") {
        response.writeHead(401).end("{}");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          roleCredentials: {
            accessKeyId: "AKIDSSO",
            secretAccessKey: "sso-secret",
            sessionToken: "sso-token",
            expiration: Date.now() + 3_600_000,
          },
        }),
      );
    },
    async (origin) => {
      await writeAws(home, {
        config: [
          "[profile work]",
          "sso_session = corp",
          "sso_account_id = 111122223333",
          "sso_role_name = Developer",
          "[sso-session corp]",
          "sso_start_url = https://example.invalid/start",
          "sso_region = aa-test-1",
          "[profile legacy]",
          "sso_start_url = https://example.invalid/legacy",
          "sso_region = aa-test-1",
          "sso_account_id = 111122223333",
          "sso_role_name = Reader",
          "[profile role]",
          "role_arn = arn:aws:iam::111122223333:role/Example",
          "source_profile = default",
          "",
        ].join("\n"),
      });
      const cacheDir = join(home, ".aws", "sso", "cache");
      await mkdir(cacheDir, { recursive: true });
      const sha1 = (value: string) => createHash("sha1").update(value).digest("hex");
      await writeFile(
        join(cacheDir, `${sha1("corp")}.json`),
        JSON.stringify({ accessToken: "synthetic-sso-access-token", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
      );
      await writeFile(
        join(cacheDir, `${sha1("https://example.invalid/legacy")}.json`),
        JSON.stringify({ accessToken: "synthetic-expired-token", expiresAt: new Date(Date.now() - 1_000).toISOString() }),
      );
      const resolver = createProviderCredentialSourceResolver({
        env: cleanEnv(),
        homeDir: home,
        awsSsoPortalUrl: (region) => {
          assert.equal(region, "aa-test-1");
          return origin;
        },
      });
      const resolved = await resolver.resolve({
        providerId: "sso",
        source: { type: "aws", region: "us-east-1", keys: "profile", profile: "work" },
        loadStoredApiKey: noStoredKey,
      });
      assert.deepEqual(resolved.aws, { accessKeyId: "AKIDSSO", secretAccessKey: "sso-secret", sessionToken: "sso-token" });
      assert.equal(requests.length, 1);
      assert.equal(requests[0]!.url, "/federation/credentials?account_id=111122223333&role_name=Developer");
      await assert.rejects(
        resolver.resolve({ providerId: "legacy", source: { type: "aws", region: "us-east-1", keys: "profile", profile: "legacy" }, loadStoredApiKey: noStoredKey }),
        /has expired\. Run `aws sso login --profile legacy`/u,
      );
      await assert.rejects(
        resolver.resolve({ providerId: "role", source: { type: "aws", region: "us-east-1", keys: "profile", profile: "role" }, loadStoredApiKey: noStoredKey }),
        /AWS profile 'default' was not found/u,
      );
      assert.equal(requests.length, 1, "nothing was requested for the expired login or role with a missing source profile");
    },
  );
  assert.equal(parseAwsIni("[a]\nx = 1\n  nested = 2\n").get("a")?.get("nested"), undefined);
});

// ---------------------------------------------------------------- Google ADC

test("Google authorized_user: refresh token exchange, quota project, caching, refresh and error codes only", async () => {
  const home = await isolatedHome();
  const bodies: URLSearchParams[] = [];
  let mode: "ok" | "invalid" = "ok";
  await withServer(
    (_request, body, response) => {
      bodies.push(new URLSearchParams(body));
      if (mode === "invalid") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_grant", error_description: "synthetic-description-with-refresh-token" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ access_token: `synthetic-access-token-${bodies.length}`, expires_in: 3599, token_type: "Bearer" }));
    },
    async (origin) => {
      const adcDir = join(home, ".config", "gcloud");
      await mkdir(adcDir, { recursive: true });
      await writeFile(
        join(adcDir, "application_default_credentials.json"),
        JSON.stringify({
          type: "authorized_user",
          client_id: "synthetic-client-id",
          client_secret: "synthetic-client-secret",
          refresh_token: "synthetic-refresh-token",
          quota_project_id: "synthetic-quota-project",
          token_uri: `${origin}/token`,
        }),
      );
      const resolver = createProviderCredentialSourceResolver({ env: cleanEnv(), homeDir: home });
      const source = { type: "google-adc" as const };
      const first = await resolver.resolve({ providerId: "g", source, loadStoredApiKey: noStoredKey });
      assert.equal(first.apiKey, "synthetic-access-token-1");
      assert.deepEqual(first.headers, { "x-goog-user-project": "synthetic-quota-project" });
      assert.equal(bodies[0]!.get("grant_type"), "refresh_token");
      assert.equal(bodies[0]!.get("refresh_token"), "synthetic-refresh-token");
      assert.equal((await resolver.resolve({ providerId: "g", source, loadStoredApiKey: noStoredKey })).apiKey, "synthetic-access-token-1");
      assert.equal(bodies.length, 1, "cached until shortly before expiry");
      const refreshed = await resolver.resolve({ providerId: "g", source, loadStoredApiKey: noStoredKey, refresh: true });
      assert.equal(refreshed.apiKey, "synthetic-access-token-2");
      mode = "invalid";
      const failed = await captureConsole(() =>
        resolver.resolve({ providerId: "g", source, loadStoredApiKey: noStoredKey, refresh: true }),
      );
      const message = (failed.error as Error).message;
      assert.match(message, /Google refused the credentials \(invalid_grant\)\. Run `gcloud auth application-default login` again\./u);
      assert.equal(message.includes("synthetic-description"), false);
      for (const line of failed.lines) {
        assert.equal(line.includes("synthetic-refresh-token"), false, line);
        assert.equal(line.includes("synthetic-access-token"), false, line);
      }
    },
  );
});

test("Google service_account: a signed RS256 assertion for the cloud-platform scope", async () => {
  const home = await isolatedHome();
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let assertion = "";
  await withServer(
    (_request, body, response) => {
      const form = new URLSearchParams(body);
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      assertion = form.get("assertion") ?? "";
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ access_token: "synthetic-sa-token", expires_in: 3600 }));
    },
    async (origin) => {
      const keyFile = join(home, "sa.json");
      await writeFile(
        keyFile,
        JSON.stringify({
          type: "service_account",
          client_email: "robot@example.invalid",
          private_key_id: "synthetic-key-id",
          private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
          token_uri: `${origin}/token`,
        }),
      );
      const resolver = createProviderCredentialSourceResolver({ env: cleanEnv(), homeDir: home });
      const resolved = await resolver.resolve({
        providerId: "sa",
        source: { type: "google-adc", credentialsFile: keyFile },
        loadStoredApiKey: noStoredKey,
      });
      assert.equal(resolved.apiKey, "synthetic-sa-token");
      const [header, claims, signature] = assertion.split(".");
      const verify = createVerify("RSA-SHA256").update(`${header}.${claims}`);
      assert.equal(verify.verify(publicKey, Buffer.from(signature!, "base64url")), true, "signed with the file's key");
      assert.deepEqual(JSON.parse(Buffer.from(header!, "base64url").toString()), { alg: "RS256", typ: "JWT", kid: "synthetic-key-id" });
      const payload = JSON.parse(Buffer.from(claims!, "base64url").toString()) as Record<string, unknown>;
      assert.equal(payload.iss, "robot@example.invalid");
      assert.equal(payload.scope, "https://www.googleapis.com/auth/cloud-platform");
      assert.equal(payload.aud, `${origin}/token`);
      assert.equal(Number(payload.exp) - Number(payload.iat), 3600);
    },
  );
  const other = join(home, "external.json");
  await writeFile(other, JSON.stringify({ type: "external_account" }));
  const resolver = createProviderCredentialSourceResolver({ env: cleanEnv(), homeDir: home });
  await assert.rejects(
    resolver.resolve({ providerId: "x", source: { type: "google-adc", credentialsFile: other }, loadStoredApiKey: noStoredKey }),
    /type 'external_account' are not supported/u,
  );
  await assert.rejects(
    resolver.resolve({ providerId: "y", source: { type: "google-adc" }, loadStoredApiKey: noStoredKey }),
    /No Google credentials were found/u,
  );
  const insecure = join(home, "insecure.json");
  await writeFile(insecure, JSON.stringify({ type: "authorized_user", client_id: "a", client_secret: "b", refresh_token: "c", token_uri: "http://example.invalid/token" }));
  await assert.rejects(
    resolver.resolve({ providerId: "z", source: { type: "google-adc", credentialsFile: insecure }, loadStoredApiKey: noStoredKey }),
    /token_uri must use https/u,
  );
});

// ---------------------------------------------------------------- Host request auth

function sourceProvider(
  providerId: string,
  source: NonNullable<ConstructorParameters<typeof ApiKeyAccessConfig>[0]>["credentialSource"],
  apiType: "bedrock-converse" | "anthropic-messages" | "openai-chat-completions",
  extra: { credentialRef?: string; hasApiKey?: boolean } = {},
) {
  const created = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ credentialSource: source, ...extra }),
      api: new ProviderApiConfig({ type: apiType, baseUrl: "https://cloud.example.invalid" }),
    }),
  );
  if (!created.ok) throw new Error(JSON.stringify(created.issues));
  return { config: created.config };
}

test("the Host resolver returns a source credential with credentialRefreshable and checks the binding", async () => {
  const home = await isolatedHome();
  await writeAws(home, { credentials: "[default]\naws_access_key_id = AKIDHOST\naws_secret_access_key = host-secret\n" });
  const providers: Record<string, { config: unknown }> = {
    bedrock: sourceProvider("bedrock", { type: "aws", region: "us-east-1", keys: "profile" }, "bedrock-converse"),
    helper: sourceProvider("helper", { type: "command", command: [NODE, "-e", "process.stdout.write('synthetic-host-helper-key')"] }, "openai-chat-completions", {
      credentialRef: "provider:44444444-4444-4444-8444-444444444444",
      hasApiKey: false,
    }),
  };
  const model = { config: { enabled: true } };
  const resolve = createProviderRequestAuthResolver({
    start: async () => {},
    registry: {
      getProvider: (id: string) => providers[id],
      getModel: (providerId: string) => (providers[providerId] ? model : undefined),
    } as never,
    credentialStore: {
      load: async () => JSON.stringify({ schemaVersion: 1, providerId: "helper", headers: { "X-Gateway": "synthetic-header-value" } }),
    },
    credentialSources: createProviderCredentialSourceResolver({ env: cleanEnv(), homeDir: home }),
  });
  const request = (
    providerId: string,
    binding: OrvletProviderRuntimeHeadersRequestParams["credentialBinding"],
    refresh = false,
  ): OrvletProviderRuntimeHeadersRequestParams => ({
    requestId: "r",
    sessionId: "s",
    reason: "model-request",
    workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
    providerId,
    modelSelection: { providerId, modelId: "m" },
    ...(binding ? { credentialBinding: binding } : {}),
    ...(refresh ? { credentialRefresh: true as const } : {}),
  });
  const aws = await resolve(
    request("bedrock", { credentialSource: "aws", apiType: "bedrock-converse", baseUrl: "https://cloud.example.invalid" }),
  );
  assert.deepEqual(aws, {
    headersApplied: true,
    requestAuth: { aws: { accessKeyId: "AKIDHOST", secretAccessKey: "host-secret" } },
    credentialRefreshable: true,
  });
  const helper = await resolve(
    request("helper", {
      credentialRef: "provider:44444444-4444-4444-8444-444444444444",
      credentialSource: "command",
      apiType: "openai-chat-completions",
      baseUrl: "https://cloud.example.invalid",
    }),
  );
  assert.deepEqual(helper, {
    headersApplied: true,
    requestAuth: { apiKey: "synthetic-host-helper-key", headers: { "X-Gateway": "synthetic-header-value" } },
    credentialRefreshable: true,
  });
  // A binding prepared for another source, format or without the source is refused.
  for (const binding of [
    undefined,
    { credentialSource: "command" as const, apiType: "bedrock-converse", baseUrl: "https://cloud.example.invalid" },
    { credentialSource: "aws" as const, apiType: "anthropic-messages", baseUrl: "https://cloud.example.invalid" },
    { credentialRef: "provider:55555555-5555-4555-8555-555555555555", credentialSource: "aws" as const, apiType: "bedrock-converse", baseUrl: "https://cloud.example.invalid" },
  ]) {
    const refused = await resolve(request("bedrock", binding));
    assert.equal(refused.headersApplied, false);
    assert.match(refused.errorMessage ?? "", /Provider settings changed/u);
  }
  // A failing source reports its own message, never a generic keychain error.
  providers.broken = sourceProvider("broken", { type: "aws", region: "us-east-1", keys: "profile", profile: "absent" }, "bedrock-converse");
  const broken = await resolve(
    request("broken", { credentialSource: "aws", apiType: "bedrock-converse", baseUrl: "https://cloud.example.invalid" }),
  );
  assert.equal(broken.headersApplied, false);
  assert.match(broken.errorMessage ?? "", /AWS profile 'absent' was not found/u);
});
