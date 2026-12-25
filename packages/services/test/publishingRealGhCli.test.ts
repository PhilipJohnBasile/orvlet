// specs/publishing.md, "Verification". Run: pnpm exec tsx --test packages/services/test/publishingRealGhCli.test.ts
// The installed GitHub CLI (`gh` on PATH, not a script that imitates it) publishes and revokes
// through the real publishing service against a scripted GitHub REST API. `gh` reaches that API
// over a Unix socket (`http_unix_socket` in an isolated GH_CONFIG_DIR) for the host
// `github.localhost`, which `gh` serves at `http://api.github.localhost/`. The token is synthetic,
// the user's own `gh` configuration and keyring are never read, and nothing leaves this Mac.
// Skipped when `gh` is not installed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPublishingService } from "../src/publishing/publishingService.js";

const HOST = "github.localhost";
const SYNTHETIC_TOKEN = "orvlet-synthetic-gh-token";
const SECRET = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789";
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

const ghInstalled = spawnSync("gh", ["--version"], { encoding: "utf8", timeout: 10_000 }).status === 0;

interface SeenRequest {
  method: string;
  url: string;
  host: string | undefined;
  authorization: string | undefined;
  body: string;
}

interface Answer {
  status: number;
  json?: unknown;
}

type Route = (request: SeenRequest) => Answer;

/** Answers like GitHub: 201 with the gist on create, 204 on delete. */
const gitHubLike: Route = (request) => {
  if (request.authorization !== `token ${SYNTHETIC_TOKEN}`) {
    return { status: 401, json: { message: "Bad credentials", documentation_url: "https://docs.github.com/rest" } };
  }
  if (request.method === "POST" && request.url === "/gists") {
    return { status: 201, json: { id: "aa11bb22", html_url: `https://${HOST}/gist/aa11bb22`, public: false } };
  }
  if (request.method === "DELETE" && request.url === "/gists/aa11bb22") return { status: 204 };
  return { status: 404, json: { message: "Not Found", documentation_url: "https://docs.github.com/rest" } };
};

async function withRealGh(
  options: { route?: Route; ghToken?: string | null; savedToken?: string },
  run: (context: {
    root: string;
    seen: SeenRequest[];
    service: ReturnType<typeof createPublishingService>;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-real-gh-"));
  const seen: SeenRequest[] = [];
  const route = options.route ?? gitHubLike;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const entry: SeenRequest = {
        method: request.method ?? "",
        url: request.url ?? "",
        host: request.headers.host,
        authorization: request.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      seen.push(entry);
      const answer = route(entry);
      response.statusCode = answer.status;
      if (answer.json === undefined) {
        response.end();
        return;
      }
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(JSON.stringify(answer.json));
    });
  });
  // `gh` resolves the relative socket path against its working directory, which the publishing
  // service sets to the home directory (`root` here); this keeps the path under the Unix limit.
  await new Promise<void>((resolve) => server.listen(join(root, "gh-api.sock"), resolve));
  const configDir = join(root, "gh-config");
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "config.yml"), "http_unix_socket: gh-api.sock\n", { mode: 0o600 });
  const ghToken = options.ghToken === undefined ? SYNTHETIC_TOKEN : options.ghToken;
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    GH_CONFIG_DIR: configDir,
    ...(ghToken ? { GH_TOKEN: ghToken } : {}),
  };
  const service = createPublishingService({
    rootDir: join(root, "store"),
    ghCommand: "gh",
    homeDir: () => root,
    env: () => env,
    ...(options.savedToken
      ? {
          credentialStore: { load: async (key: string) => (key === `github:token:${HOST}` ? options.savedToken! : null) },
          // The saved-token path talks to `https://<host>/api/v3`; send it to the same scripted API.
          fetch: async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(String(input));
            assert.equal(url.origin, `https://${HOST}`);
            const path = url.pathname.replace(/^\/api\/v3/, "");
            const headers = new Headers(init?.headers);
            const answer = route({
              method: init?.method ?? "GET",
              url: path,
              host: url.host,
              authorization: headers.get("authorization")?.replace(/^Bearer /, "token ") ?? undefined,
              body: typeof init?.body === "string" ? init.body : "",
            });
            seen.push({ method: init?.method ?? "GET", url: `token:${path}`, host: url.host, authorization: headers.get("authorization") ?? undefined, body: typeof init?.body === "string" ? init.body : "" });
            return new Response(answer.json === undefined ? null : JSON.stringify(answer.json), { status: answer.status });
          },
        }
      : {}),
  });
  try {
    await run({ root, seen, service });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}

const conversation = (destinationId: string, acceptRedaction: boolean) => ({
  destinationId,
  title: "Fix the parser",
  subject: { type: "conversation" as const, taskId: "task-real-gh" },
  files: [
    { path: "conversation.md", dataBase64: b64(`# Fix\nToken ${SECRET}\n`) },
    { path: "conversation.html", dataBase64: b64("<p>hi</p>") },
  ],
  acceptRedaction,
});

test("real gh: secret gist created and revoked through the publishing service", { skip: !ghInstalled && "gh is not installed" }, async () => {
  await withRealGh({}, async ({ seen, service }) => {
    const destination = await service.addDestination({ kind: "gist", host: HOST });
    await assert.rejects(service.publish(conversation(destination.id, false)), /must be replaced/);
    assert.equal(seen.length, 0, "nothing reaches GitHub before the redaction is accepted");

    const record = await service.publish(conversation(destination.id, true));
    assert.equal(record.link, `https://${HOST}/gist/aa11bb22`);
    assert.deepEqual(record.target, { gistId: "aa11bb22", host: HOST });
    assert.equal(seen.length, 1);
    const create = seen[0]!;
    assert.equal(create.method, "POST");
    assert.equal(create.url, "/gists");
    assert.equal(create.host, `api.${HOST}`, "gh addressed the host the destination names");
    assert.equal(create.authorization, `token ${SYNTHETIC_TOKEN}`);
    const body = JSON.parse(create.body) as { description: string; public: boolean; files: Record<string, { content: string }> };
    assert.equal(body.public, false, "the gist is secret");
    assert.equal(body.description, "Fix the parser (published from Orvlet)");
    assert.deepEqual(Object.keys(body.files).sort(), ["conversation.html", "conversation.md"]);
    assert.equal(body.files["conversation.md"]!.content, "# Fix\nToken [REDACTED]\n");
    assert.doesNotMatch(create.body, /sk-proj/);

    const revoked = await service.revoke({ id: record.id });
    assert.ok(revoked.revokedAt);
    assert.equal(seen.length, 2);
    assert.equal(seen[1]!.method, "DELETE");
    assert.equal(seen[1]!.url, "/gists/aa11bb22");
    assert.equal((await service.listPublications({ subject: { type: "conversation", taskId: "task-real-gh" } }))[0]!.revokedAt, revoked.revokedAt);
  });
});

test("real gh: a gist GitHub already deleted (404) counts as revoked", { skip: !ghInstalled && "gh is not installed" }, async () => {
  let deleted = false;
  const route: Route = (request) => {
    if (request.method === "DELETE") {
      deleted = true;
      return { status: 404, json: { message: "Not Found", documentation_url: "https://docs.github.com/rest" } };
    }
    return gitHubLike(request);
  };
  await withRealGh({ route }, async ({ service }) => {
    const destination = await service.addDestination({ kind: "gist", host: HOST });
    const record = await service.publish(conversation(destination.id, true));
    assert.ok((await service.revoke({ id: record.id })).revokedAt);
    assert.equal(deleted, true);
  });
});

test("real gh: rejected credentials surface as sign-in guidance and nothing is recorded", { skip: !ghInstalled && "gh is not installed" }, async () => {
  await withRealGh({ ghToken: "orvlet-wrong-token" }, async ({ seen, service }) => {
    const destination = await service.addDestination({ kind: "gist", host: HOST });
    await assert.rejects(service.publish(conversation(destination.id, true)), /not signed in for this host/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.authorization, "token orvlet-wrong-token");
    assert.deepEqual(await service.listPublications({ subject: { type: "conversation", taskId: "task-real-gh" } }), []);
  });
});

test("real gh: when gh is not signed in, the token saved for the host is used once", { skip: !ghInstalled && "gh is not installed" }, async () => {
  await withRealGh({ ghToken: null, savedToken: SYNTHETIC_TOKEN }, async ({ seen, service }) => {
    const destination = await service.addDestination({ kind: "gist", host: HOST });
    const record = await service.publish(conversation(destination.id, true));
    assert.equal(record.link, `https://${HOST}/gist/aa11bb22`);
    // gh has no credentials for the host, so its request carries none and GitHub answers 401; the
    // saved token then makes exactly one request.
    assert.deepEqual(
      seen.map((request) => `${request.method} ${request.url}`),
      ["POST /gists", "POST token:/gists"],
    );
    assert.equal(seen[0]!.authorization, undefined);
    assert.equal(seen[1]!.authorization, `Bearer ${SYNTHETIC_TOKEN}`);
  });
});

test("real gh: an answer whose link is not a gist of the host is deleted and refused", { skip: !ghInstalled && "gh is not installed" }, async () => {
  const route: Route = (request) =>
    request.method === "POST"
      ? { status: 201, json: { id: "aa11bb22", html_url: "https://attacker.example/gist/aa11bb22", public: false } }
      : gitHubLike(request);
  await withRealGh({ route }, async ({ seen, service }) => {
    const destination = await service.addDestination({ kind: "gist", host: HOST });
    await assert.rejects(service.publish(conversation(destination.id, true)), /unexpected gist link; the gist was deleted/);
    assert.deepEqual(
      seen.map((request) => `${request.method} ${request.url}`),
      ["POST /gists", "DELETE /gists/aa11bb22"],
    );
    assert.deepEqual(await service.listPublications({ subject: { type: "conversation", taskId: "task-real-gh" } }), []);
  });
});
