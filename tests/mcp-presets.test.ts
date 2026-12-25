// Run with: pnpm exec tsx --test tests/mcp-presets.test.ts
// User-owned MCP connection presets (specs/mcp-presets.md): file parsing and validation, secret
// removal, draft mapping with sign-in consent, the Local Host store (staged review, selected-only
// save, provenance, idempotent ids, delete, unreadable-file preservation) and a cold restart that
// lists the same presets without any fetch or MCP server configuration.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  formatMcpPresetOrigin,
  mcpPresetToServerDraft,
  parseMcpPresetFile,
  withMcpPresetSignInConsent,
} from "../packages/shared/src/mcp-presets.ts";
import { EMPTY_FORM, formToConfig, registryDraftToForm } from "../packages/ui/src/settings/mcpSettingsShared.ts";
import {
  createMcpPresetStore,
  mcpPresetId,
  MCP_PRESETS_UNREADABLE_MESSAGE,
} from "../packages/services/src/mcp-sync/mcpPresetStore.ts";
import { createMcpSyncService } from "../packages/services/src/mcp-sync/mcpSyncService.ts";
import { setDataBaseDir } from "../packages/services/src/paths.ts";

const ORVLET_FILE = {
  orvletMcpPresets: 1,
  source: { name: "Team tools", url: "https://example.org/team-presets" },
  presets: [
    {
      name: "Docs Search",
      description: "Searches the team docs.",
      server: {
        type: "streamable-http",
        url: "https://mcp.example.org/docs?token=abc123&region=eu",
        headers: { Authorization: "Bearer sk-live-123", "X-Team": "core" },
        oauth: { type: "authorization_code", clientId: "orvlet", clientSecret: "shh", signInConsent: "allowed" },
        autoApprove: ["search"],
      },
    },
    {
      name: "files",
      server: {
        command: "npx",
        args: ["-y", "files-mcp@1.2.3", "--api-key=sk-123", "--token", "abc", "--root", "/tmp"],
        env: { GITHUB_TOKEN: "ghp_secret", LOG_LEVEL: "info", OPENAI_API_KEY: "${OPENAI_API_KEY}" },
        disabled: false,
      },
    },
    { name: "local", server: { type: "sse", url: "http://127.0.0.1:8123/sse" } },
    { name: "plain-http", server: { type: "http", url: "http://mcp.example.org/mcp" } },
    { name: "machine", server: { url: "https://m.example.org/mcp", oauth: { type: "client_credentials", clientId: "a", clientSecret: "b" } } },
    { name: "odd", server: { type: "websocket", url: "wss://x.example.org" } },
    { name: "nothing", server: {} },
    { name: "creds", server: { url: "https://user:pw@x.example.org/mcp" } },
    { name: "files", server: { command: "echo" } },
    { server: { command: "echo" } },
  ],
};

test("an Orvlet preset file is validated, secrets are left out and consent is never imported", () => {
  const parsed = parseMcpPresetFile(JSON.stringify(ORVLET_FILE));
  assert.equal(parsed.format, "orvlet");
  assert.deepEqual(parsed.declaredSource, { name: "Team tools", url: "https://example.org/team-presets" });
  assert.deepEqual(
    parsed.candidates.map((candidate) => candidate.key),
    ["Docs Search", "files", "local"],
  );
  const docs = parsed.candidates[0]!;
  assert.equal(docs.name, "docs-search");
  assert.equal(docs.title, "Docs Search");
  assert.equal(docs.description, "Searches the team docs.");
  assert.equal(docs.server.type, "http");
  assert.equal(docs.server.url, "https://mcp.example.org/docs?token=&region=eu");
  assert.deepEqual(docs.server.headers, { Authorization: "", "X-Team": "core" });
  assert.deepEqual(docs.server.oauth, { clientId: "orvlet" });
  assert.deepEqual(docs.secretInputs.sort(), ["OAuth client secret", "URL parameter token", "header Authorization"].sort());
  assert.ok(docs.warnings.some((warning) => /sign-in consent was ignored/u.test(warning)));
  assert.ok(docs.warnings.some((warning) => /Ignored field “autoApprove”/u.test(warning)));
  assert.doesNotMatch(JSON.stringify(parsed), /sk-live-123|shh|abc123|ghp_secret|sk-123/u);

  const files = parsed.candidates[1]!;
  assert.equal(files.server.type, "stdio");
  assert.deepEqual(files.server.args, ["-y", "files-mcp@1.2.3", "--api-key=<api-key>", "--token", "<token>", "--root", "/tmp"]);
  assert.deepEqual(files.server.env, { GITHUB_TOKEN: "", LOG_LEVEL: "info", OPENAI_API_KEY: "${OPENAI_API_KEY}" });
  assert.deepEqual(files.secretInputs.sort(), ["argument --api-key", "argument --token", "environment variable GITHUB_TOKEN"].sort());
  assert.ok(files.warnings.some((warning) => /Ignored field “disabled”/u.test(warning)));

  assert.deepEqual(parsed.candidates[2]!.server, { type: "sse", url: "http://127.0.0.1:8123/sse" });

  const reasons = Object.fromEntries(parsed.rejected.map((entry) => [entry.key, entry.reason]));
  assert.match(reasons["plain-http"]!, /Only https:\/\//u);
  assert.match(reasons.machine!, /Client-credentials/u);
  assert.match(reasons.odd!, /Transport “websocket” is not supported/u);
  assert.match(reasons.nothing!, /no command or URL/u);
  assert.match(reasons.creds!, /user name or password/u);
  assert.match(reasons.files!, /same name/u);
  assert.match(reasons["#10"]!, /needs a name/u);
});

// Real-world places where MCP client configurations carry credentials (reviewer probe of row 345):
// header arguments of mcp-remote, URLs inside arguments, docker `-e NAME=value`, database connection
// strings, URL fragments, credential headers without a well-known name, and bare access tokens.
const LEAKY_FILE = {
  mcpServers: {
    remote: {
      command: "npx",
      args: [
        "-y",
        "mcp-remote@0.1.0",
        "https://mcp.example.org/sse?api_key=sk-live-AAA&region=eu#access_token=FRAG1",
        "--header",
        "Authorization: Bearer sk-live-BBB",
        "--header",
        "X-Team: core",
        "--header=X-Api-Key:sk-live-III",
        "--header",
        "Authorization:${AUTH_HEADER}",
      ],
    },
    github: {
      command: "docker",
      args: ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN=ghp_CCC", "-e", "GITHUB_TOOLSETS=repos", "-e", "GITHUB_HOST", "ghcr.io/github/github-mcp-server"],
    },
    db: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-postgres@0.6.2", "postgresql://app:hunter2DDD@db.example.org:5432/app?sslmode=require"],
      env: { DATABASE_URL: "postgres://app:pwEEE@db.example.org/app", LOG_LEVEL: "info", REDIS: "redis://:redisPWX@cache.example.org:6379" },
    },
    fragment: { type: "http", url: "https://mcp.example.org/mcp?region=eu#access_token=HHH&view=full" },
    headers: {
      type: "http",
      url: "https://mcp.example.org/mcp",
      headers: { "X-Auth": "xauthGGG", "Ocp-Apim-Subscription-Key": "subkeyFFF", "X-Team": "core", "X-Forwarded": "Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
    },
    images: {
      // Image names and host:port values are not headers, even when the name contains "key" or "auth".
      command: "docker",
      args: ["run", "--rm", "keycloak:26.0", "authelia:4.38", "--network", "host", "localhost:8080"],
    },
    tokens: {
      command: "server",
      args: ["--key", "kkkJJJ", "--license-key=lllKKK", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "--url", "https://x-access-token@git.example.org/repo.git", "--root", "/srv/data"],
      env: { SLACK: "xoxb-1234567890-abcdefghij", MODE: "fast" },
    },
  },
};

test("secrets in header arguments, argument URLs, docker -e, connection strings, fragments and other credential headers are left out", () => {
  const parsed = parseMcpPresetFile(JSON.stringify(LEAKY_FILE));
  assert.deepEqual(parsed.rejected, []);
  const text = JSON.stringify(parsed);
  for (const secret of [
    "sk-live-AAA",
    "sk-live-BBB",
    "sk-live-III",
    "ghp_CCC",
    "hunter2DDD",
    "pwEEE",
    "redisPWX",
    "subkeyFFF",
    "xauthGGG",
    "HHH",
    "FRAG1",
    "kkkJJJ",
    "lllKKK",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "x-access-token@",
    "xoxb-1234567890-abcdefghij",
  ]) {
    assert.ok(!text.includes(secret), `${secret} must not be kept: ${text}`);
  }
  const byKey = Object.fromEntries(parsed.candidates.map((candidate) => [candidate.key, candidate]));

  const remote = byKey.remote!;
  assert.deepEqual(remote.server.args, [
    "-y",
    "mcp-remote@0.1.0",
    "https://mcp.example.org/sse?api_key=&region=eu#access_token=",
    "--header",
    "Authorization: Bearer <Authorization>",
    "--header",
    "X-Team: core",
    "--header=X-Api-Key:<X-Api-Key>",
    "--header",
    "Authorization:${AUTH_HEADER}",
  ]);
  assert.deepEqual(remote.secretInputs.sort(), [
    "URL parameter access_token in the arguments",
    "URL parameter api_key in the arguments",
    "header Authorization in the arguments",
    "header X-Api-Key in the arguments",
  ]);

  const github = byKey.github!;
  assert.deepEqual(github.server.args, [
    "run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN=<GITHUB_PERSONAL_ACCESS_TOKEN>", "-e", "GITHUB_TOOLSETS=repos", "-e", "GITHUB_HOST", "ghcr.io/github/github-mcp-server",
  ]);
  assert.deepEqual(github.secretInputs, ["GITHUB_PERSONAL_ACCESS_TOKEN in the arguments"]);

  const db = byKey.db!;
  assert.deepEqual(db.server.args, ["-y", "@modelcontextprotocol/server-postgres@0.6.2", "postgresql://app:<password>@db.example.org:5432/app?sslmode=require"]);
  assert.deepEqual(db.server.env, {
    DATABASE_URL: "postgres://app:<password>@db.example.org/app",
    LOG_LEVEL: "info",
    REDIS: "redis://:<password>@cache.example.org:6379",
  });
  assert.deepEqual(db.secretInputs.sort(), [
    "URL password in environment variable DATABASE_URL",
    "URL password in environment variable REDIS",
    "URL password in the arguments",
  ]);

  const fragment = byKey.fragment!;
  assert.equal(fragment.server.url, "https://mcp.example.org/mcp?region=eu#access_token=&view=full");
  assert.deepEqual(fragment.secretInputs, ["URL parameter access_token"]);

  const headers = byKey.headers!;
  assert.deepEqual(headers.server.headers, { "X-Auth": "", "Ocp-Apim-Subscription-Key": "", "X-Team": "core", "X-Forwarded": "Bearer <access token>" });
  assert.deepEqual(headers.secretInputs.sort(), ["access token in header X-Forwarded", "header Ocp-Apim-Subscription-Key", "header X-Auth"]);

  const images = byKey.images!;
  assert.deepEqual(images.server.args, LEAKY_FILE.mcpServers.images.args);
  assert.deepEqual(images.secretInputs, []);

  const tokens = byKey.tokens!;
  assert.deepEqual(tokens.server.args, [
    "--key",
    "<key>",
    "--license-key=<license-key>",
    "<access token>",
    "--url",
    "https://<user>@git.example.org/repo.git",
    "--root",
    "/srv/data",
  ]);
  assert.deepEqual(tokens.server.env, { SLACK: "<access token>", MODE: "fast" });
  assert.deepEqual(tokens.secretInputs.sort(), [
    "URL user name in the arguments",
    "access token in environment variable SLACK",
    "access token in the arguments",
    "argument --key",
    "argument --license-key",
  ]);

  // The review and saved-list summaries are built from these scrubbed values only.
  assert.ok(!JSON.stringify(parsed.candidates.map((candidate) => candidate.server)).includes("sk-live"));
});

test("an mcpServers file is read; other files are refused", () => {
  const parsed = parseMcpPresetFile(
    JSON.stringify({ mcpServers: { github: { command: "docker", args: ["run", "-i", "--rm", "ghcr.io/github/github-mcp-server"] } } }),
  );
  assert.equal(parsed.format, "mcpServers");
  assert.equal(parsed.declaredSource, undefined);
  assert.deepEqual(parsed.candidates.map((candidate) => [candidate.key, candidate.name, candidate.title]), [["github", "github", undefined]]);
  assert.throws(() => parseMcpPresetFile("{nope"), /not valid JSON/u);
  assert.throws(() => parseMcpPresetFile(JSON.stringify({ servers: {} })), /not an MCP preset file/u);
  assert.throws(() => parseMcpPresetFile(JSON.stringify({ orvletMcpPresets: 2, presets: [] })), /not an MCP preset file/u);
  const many = Array.from({ length: 101 }, (_, index) => ({ name: `s${index}`, server: { command: "echo" } }));
  assert.throws(() => parseMcpPresetFile(JSON.stringify({ orvletMcpPresets: 1, presets: many })), /more than 100 entries/u);
  assert.throws(
    () => parseMcpPresetFile(JSON.stringify({ mcpServers: Object.fromEntries(many.map((entry) => [entry.name, entry.server])) })),
    /more than 100 entries/u,
  );
});

test("a preset draft asks for sign-in consent; a fixed Authorization header or a command server does not", () => {
  const server = { type: "http" as const, url: "https://mcp.example.org/mcp" };
  assert.deepEqual(mcpPresetToServerDraft({ name: "docs", server, secretInputs: [] }).oauth, {
    type: "authorization_code",
    signInConsent: "ask",
  });
  assert.deepEqual(
    mcpPresetToServerDraft({ name: "docs", server: { ...server, oauth: { clientId: "orvlet", scope: "read" } }, secretInputs: [] }).oauth,
    { type: "authorization_code", clientId: "orvlet", scope: "read", signInConsent: "ask" },
  );
  const withHeader = mcpPresetToServerDraft({
    name: "docs",
    server: { ...server, headers: { Authorization: "" } },
    secretInputs: ["header Authorization"],
  });
  assert.equal(withHeader.oauth, undefined);
  assert.deepEqual(withHeader.requiredInputs, ["header Authorization"]);
  const stdio = mcpPresetToServerDraft({ name: "files", server: { type: "stdio", command: "npx", args: ["-y", "x@1"] }, secretInputs: [] });
  assert.equal(stdio.oauth, undefined);
  assert.equal(stdio.command, "npx");
  assert.equal(
    formatMcpPresetOrigin({ kind: "file", fileName: "team.json", sha256: "a".repeat(64), entryName: "docs", importedAt: "2026-10-08T10:00:00.000Z" }),
    "From team.json · SHA-256 aaaaaaaaaaaa · imported 2026-10-08 · entry “docs”",
  );
});

test("the consent rule is applied to what is saved: a removed header or a removed consent still asks", () => {
  const url = "https://mcp.example.org/mcp";
  const ask = { type: "authorization_code", signInConsent: "ask" };
  // A preset whose Authorization header was left out: the draft does not ask, a header will be sent…
  const draft = mcpPresetToServerDraft({
    name: "docs",
    server: { type: "http", url, headers: { Authorization: "" } },
    secretInputs: ["header Authorization"],
  });
  assert.equal(draft.oauth, undefined);
  // …but when the user removes that header in the form, the saved server asks before signing in.
  const edited = formToConfig({ ...EMPTY_FORM, ...registryDraftToForm(draft), headers: "" });
  assert.equal(edited.oauth, undefined, "the form alone would save the agent's default sign-in");
  assert.deepEqual(withMcpPresetSignInConsent(edited).oauth, ask);
  assert.deepEqual(withMcpPresetSignInConsent({ type: "http", url, headers: {} }).oauth, ask);
  assert.deepEqual(withMcpPresetSignInConsent({ type: "sse", url }).oauth, ask);
  // A fixed Authorization header (any case, or the legacy alias) is kept as it is.
  for (const kept of [
    { type: "http", url, headers: { authorization: "Bearer ${TOKEN}" } },
    { url, http_headers: { Authorization: "Bearer ${TOKEN}" } },
  ]) {
    assert.equal(withMcpPresetSignInConsent(kept), kept);
  }
  // OAuth settings without a consent, with a mistyped one or with the JSON's consent removed ask.
  assert.deepEqual(withMcpPresetSignInConsent({ type: "http", url, oauth: { type: "authorization_code", clientId: "x" } }).oauth, {
    type: "authorization_code",
    clientId: "x",
    signInConsent: "ask",
  });
  assert.deepEqual(
    withMcpPresetSignInConsent({ type: "http", url, headers: { Authorization: "x" }, oauth: { type: "authorization_code", signInConsent: "Allowed" as never } }).oauth,
    ask,
  );
  // Settings the agent cannot use are dropped before it connects, so its default sign-in would run.
  assert.deepEqual(withMcpPresetSignInConsent({ type: "http", url, oauth: { type: "device_code" } as never }).oauth, ask);
  // A consent the user typed in JSON mode, client credentials and command servers are unchanged.
  const allowed = { type: "http", url, oauth: { type: "authorization_code" as const, signInConsent: "allowed" as const } };
  const machine = { type: "http", url, oauth: { type: "client_credentials" as const, clientId: "a", clientSecret: "b" } };
  const stdio = { type: "stdio", command: "npx", args: ["-y", "x@1"] };
  const untypedCommand = { command: "npx" };
  for (const unchanged of [allowed, machine, stdio, untypedCommand]) {
    assert.equal(withMcpPresetSignInConsent(unchanged), unchanged);
  }
});

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-presets-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the Host saves only selected, reviewed entries with provenance, idempotently, and deletes them", async () => {
  await withDir(async (dir) => {
    const filePath = join(dir, "store", "presets.json");
    const presetFile = join(dir, "team-presets.json");
    await writeFile(presetFile, JSON.stringify(ORVLET_FILE));
    const store = createMcpPresetStore({ filePath, now: () => new Date("2026-10-08T10:00:00.000Z") });
    assert.deepEqual(await store.list(), { presets: [] }, "Orvlet ships no presets");

    const review = await store.inspectFile({ filePath: presetFile });
    assert.equal(review.fileName, "team-presets.json");
    assert.match(review.sha256, /^[0-9a-f]{64}$/u);
    await assert.rejects(stat(filePath), "inspecting writes nothing");

    await assert.rejects(store.save({ inspectionId: review.inspectionId, keys: [] }), /Select at least one/u);
    await assert.rejects(store.save({ inspectionId: review.inspectionId, keys: ["plain-http"] }), /not a valid entry/u);
    await assert.rejects(store.save({ inspectionId: "unknown", keys: ["local"] }), /review expired/u);

    const { saved } = await store.save({ inspectionId: review.inspectionId, keys: ["Docs Search", "local"] });
    assert.equal(saved.length, 2);
    const listed = (await store.list()).presets;
    assert.deepEqual(listed.map((preset) => preset.name), ["docs-search", "local"]);
    const docs = listed[0]!;
    assert.equal(docs.id, mcpPresetId(review.sha256, "Docs Search"));
    assert.deepEqual(docs.origin, {
      kind: "file",
      fileName: "team-presets.json",
      sha256: review.sha256,
      entryName: "Docs Search",
      importedAt: "2026-10-08T10:00:00.000Z",
      declaredSource: { name: "Team tools", url: "https://example.org/team-presets" },
    });
    const onDisk = await readFile(filePath, "utf8");
    assert.doesNotMatch(onDisk, /sk-live-123|shh|abc123|ghp_secret/u, "no secret reaches the store");
    assert.equal((await stat(filePath)).mode & 0o777, 0o600);

    // The same file again: the saved entry is recognised and saving replaces it.
    const again = await store.inspectFile({ filePath: presetFile });
    assert.equal(again.candidates.find((candidate) => candidate.key === "Docs Search")?.savedPresetId, docs.id);
    assert.equal(again.candidates.find((candidate) => candidate.key === "files")?.savedPresetId, undefined);
    await store.save({ inspectionId: again.inspectionId, keys: ["Docs Search"] });
    assert.equal((await store.list()).presets.length, 2);

    assert.deepEqual(await store.remove({ id: docs.id }), { deleted: true });
    assert.deepEqual(await store.remove({ id: docs.id }), { deleted: false });
    assert.deepEqual((await store.list()).presets.map((preset) => preset.name), ["local"]);
  });
});

test("the Host store writes none of the probe secrets", async () => {
  await withDir(async (dir) => {
    const filePath = join(dir, "presets.json");
    const presetFile = join(dir, "leaky.json");
    await writeFile(presetFile, JSON.stringify(LEAKY_FILE));
    const store = createMcpPresetStore({ filePath });
    const review = await store.inspectFile({ filePath: presetFile });
    await store.save({ inspectionId: review.inspectionId, keys: review.candidates.map((candidate) => candidate.key) });
    const onDisk = await readFile(filePath, "utf8");
    assert.equal(JSON.parse(onDisk).presets.length, 7);
    assert.doesNotMatch(
      onDisk,
      /sk-live-|ghp_|hunter2DDD|pwEEE|redisPWX|subkeyFFF|xauthGGG|HHH|FRAG1|kkkJJJ|lllKKK|x-access-token@|xoxb-/u,
    );
  });
});

test("an expired review saves nothing and an unreadable store is never overwritten", async () => {
  await withDir(async (dir) => {
    const filePath = join(dir, "presets.json");
    const presetFile = join(dir, "p.json");
    await writeFile(presetFile, JSON.stringify({ mcpServers: { a: { command: "echo" } } }));
    let now = new Date("2026-10-08T10:00:00.000Z");
    const store = createMcpPresetStore({ filePath, now: () => now });
    const review = await store.inspectFile({ filePath: presetFile });
    now = new Date("2026-10-08T10:31:00.000Z");
    await assert.rejects(store.save({ inspectionId: review.inspectionId, keys: ["a"] }), /review expired/u);
    await assert.rejects(stat(filePath));

    await writeFile(filePath, "{ not json");
    await assert.rejects(store.list(), /could not be read/u);
    const fresh = await store.inspectFile({ filePath: presetFile });
    await assert.rejects(store.save({ inspectionId: fresh.inspectionId, keys: ["a"] }), (error: Error) => error.message === MCP_PRESETS_UNREADABLE_MESSAGE);
    await assert.rejects(store.remove({ id: "0".repeat(32) }), /could not be read/u);
    assert.equal(await readFile(filePath, "utf8"), "{ not json");

    // Entries this version cannot read are kept as written.
    const unknownEntry = { id: "f".repeat(32), future: true };
    await writeFile(filePath, JSON.stringify({ version: 1, presets: [unknownEntry] }));
    await store.save({ inspectionId: fresh.inspectionId, keys: ["a"] });
    const raw = JSON.parse(await readFile(filePath, "utf8")) as { presets: unknown[] };
    assert.deepEqual(raw.presets[0], unknownEntry);
    assert.equal((await store.list()).presets.length, 1);

    await writeFile(presetFile, "x".repeat(1024 * 1024 + 1));
    await assert.rejects(store.inspectFile({ filePath: presetFile }), /larger than 1 MiB/u);
    await assert.rejects(store.inspectFile({ filePath: dir }), /Choose a preset file/u);
  });
});

test("after a cold restart the presets and origins are listed with no fetch and no MCP server configured", async () => {
  await withDir(async (dir) => {
    const previousHome = process.env.HOME;
    const previousFetch = globalThis.fetch;
    const fetches: string[] = [];
    const deny = (async (input: unknown) => {
      fetches.push(String(input));
      throw new Error("no network in this test");
    }) as typeof fetch;
    process.env.HOME = dir;
    // The Host's own data root, as the app sets it at start; no preset path is passed, so the
    // default `{dataRoot}/mcp-presets/presets.json` resolution is what is tested.
    setDataBaseDir(dir);
    globalThis.fetch = deny;
    try {
      const mcpPresetsPath = join(dir, ".orvlet", "mcp-presets", "presets.json");
      const presetFile = join(dir, "team.json");
      await writeFile(presetFile, JSON.stringify(ORVLET_FILE));
      const first = createMcpSyncService({ registryFetch: deny });
      assert.deepEqual(await first.listMcpPresets!(), { presets: [] }, "a new profile has no presets");
      const review = await first.inspectMcpPresetFile!({ filePath: presetFile });
      const { saved } = await first.saveMcpPresets!({ inspectionId: review.inspectionId, keys: ["Docs Search", "files"] });
      const onDisk = JSON.parse(await readFile(mcpPresetsPath, "utf8")) as { version: number; presets: Array<{ id: string }> };
      assert.deepEqual(onDisk.presets.map((preset) => preset.id), saved.map((preset) => preset.id), "saved in the default file");
      assert.equal((await stat(mcpPresetsPath)).mode & 0o777, 0o600);

      // A new service instance stands in for the next app start; the review is gone, the presets stay.
      const restarted = createMcpSyncService({ registryFetch: deny });
      const listed = await restarted.listMcpPresets!();
      assert.deepEqual(listed.presets, saved);
      assert.deepEqual(listed.presets.map((preset) => preset.origin.fileName), ["team.json", "team.json"]);
      await assert.rejects(restarted.saveMcpPresets!({ inspectionId: review.inspectionId, keys: ["local"] }), /review expired/u);

      assert.deepEqual(fetches, [], "no catalog or network request");
      await assert.rejects(stat(join(dir, ".orvlet", "cli", "config.json")), "no MCP server was configured");
      const servers = await restarted.loadMcpFromUserDirectory();
      assert.deepEqual(servers.servers, [], "no server was added or enabled");
    } finally {
      globalThis.fetch = previousFetch;
      setDataBaseDir(null);
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });
});
