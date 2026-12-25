// Row 3127 (specs/agent-secret-requests.md): the store behind an agent's secret request.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSecretRequestService, SECRET_REQUEST_TTL_MS } from "../src/credential/secretRequests.ts";

function memoryCredentials() {
  const map = new Map<string, string>();
  return { map, load: async (key: string) => map.get(key) ?? null, save: async (key: string, value: string) => void map.set(key, value), delete: async (key: string) => void map.delete(key) };
}

async function setup(
  t: test.TestContext,
  options?: { resolveSecretReference?: (reference: string) => Promise<string | null> },
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-secret-requests-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const credentials = memoryCredentials();
  let clock = 1_000_000;
  let counter = 0;
  const service = createSecretRequestService({
    credentials,
    filesDir: join(dir, "secrets"),
    ...(options?.resolveSecretReference ? { resolveSecretReference: options.resolveSecretReference } : {}),
    now: () => clock,
    randomId: () => (++counter).toString(16).padStart(16, "0"),
  });
  return { dir, credentials, service, advance: (ms: number) => { clock += ms; } };
}

const INPUT = { label: "Stripe test key", reason: "To call the Stripe sandbox for the integration test." };

test("a saved value comes back as a one-use, project-bound reference that never carries the value", async (t) => {
  const { service, credentials } = await setup(t);
  const result = await service.submit(INPUT, { kind: "value", value: "sk_test_secret" }, "/work/a");
  assert.equal(result.ok, true);
  assert.ok(result.ok && result.delivery === "reference" && /^\{\{secret:[0-9a-f]{16}\}\}$/u.test(result.reference));
  assert.doesNotMatch(JSON.stringify(result), /sk_test_secret/u);
  const id = (result as { reference: string }).reference.slice(9, -2);
  assert.equal(await service.resolve(id, "/work/b"), undefined, "another project cannot use it");
  assert.equal(await service.resolve(id, "/work/a"), "sk_test_secret", "the project that asked can, once");
  assert.equal(await service.resolve(id, "/work/a"), undefined, "one use");
  assert.equal([...credentials.map.keys()].some((key) => key === `reqsec:${id}`), false, "the stored value is deleted after its use");
});

test("a reference expires after 24 hours and is removed", async (t) => {
  const { service, advance, credentials } = await setup(t);
  const result = await service.submit(INPUT, { kind: "value", value: "v" }, "/work/a");
  const id = (result as { reference: string }).reference.slice(9, -2);
  advance(SECRET_REQUEST_TTL_MS + 1);
  assert.equal(await service.resolve(id, "/work/a"), undefined);
  assert.equal(credentials.map.has(`reqsec:${id}`), false);
});

test("file delivery writes an owner-only file the agent can read once; expiry and the sweep remove it", async (t) => {
  const { service, advance } = await setup(t);
  const result = await service.submit({ ...INPUT, delivery: "file" }, { kind: "value", value: "file-secret" }, "/work/a");
  assert.ok(result.ok && result.delivery === "file");
  const path = (result as { path: string }).path;
  assert.equal(await readFile(path, "utf8"), "file-secret");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(path, ".."))).mode & 0o777, 0o700);
  await service.consumeFile(path);
  await assert.rejects(() => stat(path));
  const second = await service.submit({ ...INPUT, delivery: "file" }, { kind: "value", value: "again" }, "/work/a");
  const secondPath = (second as { path: string }).path;
  advance(SECRET_REQUEST_TTL_MS + 1);
  assert.equal(await service.sweep(), 1);
  await assert.rejects(() => stat(secondPath));
  assert.equal(await service.sweep(), 0);
});

test("declined, cancelled and timed out requests return one plain sentence naming the label, never a value", async (t) => {
  const { service, credentials } = await setup(t);
  for (const kind of ["declined", "cancelled", "timeout"] as const) {
    const result = await service.submit(INPUT, { kind }, "/work/a");
    assert.equal(result.ok, false);
    assert.match((result as { note: string }).note, /Stripe test key/u);
  }
  const empty = await service.submit(INPUT, { kind: "value", value: "" }, "/work/a");
  assert.equal(empty.ok, false);
  assert.equal([...credentials.map.keys()].filter((key) => key !== "reqsec:index").length, 0, "nothing was stored");
});

test("the request itself is validated", async (t) => {
  const { service } = await setup(t);
  assert.equal(service.validate(INPUT), undefined);
  assert.match(service.validate({ label: "", reason: "x" }) ?? "", /label/u);
  assert.match(service.validate({ label: "x", reason: "y".repeat(401) }) ?? "", /reason/u);
});

test("Wave 1E: multi-field delivery: file creates mode-0600 per-field files, tracks cleanup and sweep, and rejects unsafe/reference misuse", async (t) => {
  const { service, advance } = await setup(t);
  const fields = [
    { name: "email", label: "Account email", secret: false, placeholder: "you@example.com" },
    { name: "password", label: "Account password", secret: true },
  ];

  // Cleanly rejects multi-field with single-value reference delivery (explicit or default).
  assert.match(service.validate({ ...INPUT, fields }) ?? "", /delivery: "file"/u);
  assert.match(service.validate({ ...INPUT, delivery: "reference", fields }) ?? "", /delivery: "file"/u);
  // Rejects duplicate and unsafe field names.
  assert.match(
    service.validate({ ...INPUT, delivery: "file", fields: [{ name: "a", label: "A" }, { name: "a", label: "B" }] }) ?? "",
    /Duplicate/u,
  );
  for (const unsafe of ["__proto__", "constructor", "prototype", "../escape", "a/b", "1bad", "has space"]) {
    assert.ok(
      service.validate({ ...INPUT, delivery: "file", fields: [{ name: unsafe, label: "Bad" }] }),
      `rejects unsafe field name ${unsafe}`,
    );
  }
  // Rejects value + fields combination.
  assert.match(
    service.validate({ ...INPUT, delivery: "file", fields, value: "pasted" }) ?? "",
    /Direct value handoff/u,
  );

  // Valid multi-field file delivery.
  const result = await service.submit(
    { ...INPUT, delivery: "file", fields },
    { kind: "fields", values: { email: "alice@example.com", password: "super-secret-password" } },
    "/work/a",
  );
  assert.equal(result.ok, true);
  assert.ok(result.ok && result.delivery === "file" && "files" in result);
  assert.doesNotMatch(JSON.stringify(result), /super-secret-password/u);
  assert.deepEqual(Object.keys(result.files).sort(), ["email", "password"]);
  assert.equal(await readFile(result.files.email!, "utf8"), "alice@example.com");
  assert.equal(await readFile(result.files.password!, "utf8"), "super-secret-password");
  assert.equal((await stat(result.files.email!)).mode & 0o777, 0o600);
  assert.equal((await stat(result.files.password!)).mode & 0o777, 0o600);
  assert.equal((await stat(join(result.files.email!, ".."))).mode & 0o777, 0o700);

  // Consume one file, let the other expire and be removed by sweep.
  await service.consumeFile(result.files.email!);
  await assert.rejects(() => stat(result.files.email!));
  assert.equal(await readFile(result.files.password!, "utf8"), "super-secret-password");
  advance(SECRET_REQUEST_TTL_MS + 1);
  assert.equal(await service.sweep(), 1);
  await assert.rejects(() => stat(result.files.password!));
});

test("Wave 1E: sign-in url validation allows https and http loopback only and rejects javascript:/file:/non-loopback", async (t) => {
  const { service } = await setup(t);
  for (const okUrl of [
    "https://dashboard.stripe.com/test/apikeys",
    "http://localhost:8080/login",
    "http://127.0.0.1:3000/oauth",
    "http://[::1]:5173/setup",
  ]) {
    assert.equal(service.validate({ ...INPUT, url: okUrl }), undefined, `accepts ${okUrl}`);
  }
  for (const badUrl of [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,<script>alert(1)</script>",
    "http://example.com/login",
    "https://user:pass@example.com/login",
    "https://example.com/\u202e/login",
    "not-a-url",
  ]) {
    assert.match(service.validate({ ...INPUT, url: badUrl }) ?? "", /URL/u, `rejects ${badUrl}`);
  }
});

test("Wave 1E: secret-provider ref answers resolve at consumption time with zero plaintext on disk", async (t) => {
  let liveSecret = "op-resolved-secret-v1";
  const { service, credentials, dir } = await setup(t, {
    resolveSecretReference: async (ref) => {
      if (ref === "op://Private/Stripe/key") return liveSecret;
      if (ref === "cmd://vault/db/password") return "cmd-resolved-pass";
      return null;
    },
  });

  // Reference delivery: zero plaintext stored in credentials map, resolved live at consumption time.
  const refResult = await service.submit(
    INPUT,
    { kind: "reference", reference: "op://Private/Stripe/key" },
    "/work/a",
  );
  assert.ok(refResult.ok && refResult.delivery === "reference");
  const serializedStore = JSON.stringify([...credentials.map.entries()]);
  assert.equal(serializedStore.includes("op-resolved-secret-v1"), false, "no plaintext stored on disk");
  assert.equal(serializedStore.includes("op://Private/Stripe/key"), true, "stores only the provider reference");

  // Mutate underlying secret before consumption to prove consumption-time resolution.
  liveSecret = "op-resolved-secret-v2";
  const id = refResult.reference.slice(9, -2);
  assert.equal(await service.resolve(id, "/work/b"), undefined, "wrong project cannot consume");
  assert.equal(await service.resolve(id, "/work/a"), "op-resolved-secret-v2", "resolves live at consumption time");
  assert.equal(await service.resolve(id, "/work/a"), undefined, "one-use: deleted after resolution");

  // File delivery with secret-provider ref materializes mode-0600 file.
  const fileRef = await service.submit(
    { ...INPUT, delivery: "file" },
    { kind: "reference", reference: "cmd://vault/db/password" },
    "/work/a",
  );
  assert.ok(fileRef.ok && fileRef.delivery === "file" && "path" in fileRef);
  assert.equal(await readFile(fileRef.path, "utf8"), "cmd-resolved-pass");
  assert.equal((await stat(fileRef.path)).mode & 0o777, 0o600);

  // Mixed multi-field answer (plain email + secret-provider ref password).
  const multiRef = await service.submit(
    {
      ...INPUT,
      delivery: "file",
      fields: [
        { name: "email", label: "Email", secret: false },
        { name: "password", label: "Password", secret: true },
      ],
    },
    { kind: "fields", values: { email: "bob@example.com" }, references: { password: "op://Private/Stripe/key" } },
    "/work/a",
  );
  assert.ok(multiRef.ok && multiRef.delivery === "file" && "files" in multiRef);
  assert.equal(await readFile(multiRef.files.email!, "utf8"), "bob@example.com");
  assert.equal(await readFile(multiRef.files.password!, "utf8"), "op-resolved-secret-v2");

  // Unresolvable secret-provider ref under file delivery writes ZERO files.
  const failedRef = await service.submit(
    {
      ...INPUT,
      delivery: "file",
      fields: [
        { name: "email", label: "Email", secret: false },
        { name: "password", label: "Password", secret: true },
      ],
    },
    { kind: "fields", values: { email: "bob@example.com" }, references: { password: "op://Private/Missing/field" } },
    "/work/a",
  );
  assert.equal(failedRef.ok, false);
  const secretsEntries = await import("node:fs/promises").then((fs) => fs.readdir(join(dir, "secrets")));
  assert.equal(secretsEntries.length, 3, "only the 3 previously succeeded files exist; failed ref created zero files");
});
