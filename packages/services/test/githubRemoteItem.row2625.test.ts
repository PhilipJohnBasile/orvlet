// Run with: pnpm exec tsx --test packages/services/test/githubRemoteItem.row2625.test.ts
// Viewing a pull request or issue by URL without a clone (specs/github.md, row 2625). Injected fetch; no network.
import assert from "node:assert/strict";
import test from "node:test";
import { parseGitHubItemUrl } from "@orvlet/shared/github-remote-item";
import { createGitHubService } from "../src/git/githubService.js";

function service(routes: Record<string, { status?: number; json?: unknown; text?: string }>, token: string | null = null) {
  const seen: Array<{ url: string; auth: string | null; accept: string | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seen.push({ url, auth: headers.get("authorization"), accept: headers.get("accept") });
    const key = Object.keys(routes).find((route) => url.includes(route));
    const route = key ? routes[key]! : { status: 404, json: { message: "Not Found" } };
    return new Response(route.text ?? JSON.stringify(route.json ?? {}), { status: route.status ?? 200 });
  }) as typeof fetch;
  return { seen, github: createGitHubService({ fetch: fetchImpl, credentialStore: { load: async () => token, save: async () => {}, delete: async () => {} } as never }) };
}

test("URL parsing accepts pull and issue links only", () => {
  assert.deepEqual(parseGitHubItemUrl("https://github.com/o/r/pull/12/files?x=1"), { host: "github.com", owner: "o", repo: "r", kind: "pull", number: 12 });
  assert.equal(parseGitHubItemUrl("https://github.com/o/r/issues/7")?.kind, "issue");
  for (const bad of ["http://github.com/o/r/pull/1", "https://github.com/o/r/pull/0", "https://github.com/o/r/blob/main/x", "https://u:p@github.com/o/r/pull/1", "12", "https://github.com/o/pull/1"]) {
    assert.equal(parseGitHubItemUrl(bad), undefined, bad);
  }
});

test("a pull request is read with description, discussion and diff and no token is sent", async () => {
  const seen: Array<{ url: string; auth: string | null; accept: string | null }> = [];
  const result = await createGitHubService({
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const accept = new Headers(init?.headers).get("accept") ?? "";
      seen.push({ url, auth: new Headers(init?.headers).get("authorization"), accept });
      if (url.includes("/issues/12/comments")) return new Response(JSON.stringify([{ user: { login: "me" }, body: "hello", created_at: "2026-10-01T00:00:00Z" }]));
      if (url.includes("/pulls/12/comments")) return new Response(JSON.stringify([{ user: { login: "rev" }, body: "nit", created_at: "2026-10-02T00:00:00Z", path: "a.ts", line: 3 }]));
      if (url.includes("/pulls/12")) {
        return accept.includes("diff")
          ? new Response("diff --git a/a.ts b/a.ts\n+x\n")
          : new Response(JSON.stringify({ title: "Add x", body: "Why", state: "open", user: { login: "me" }, html_url: "https://github.com/o/r/pull/12", head: { ref: "feat" }, base: { ref: "main" }, labels: [{ name: "bug" }], created_at: "a", updated_at: "b" }));
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch,
  }).viewRemoteItem({ url: "https://github.com/o/r/pull/12" });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.title, "Add x");
  assert.equal(result.value.body, "Why");
  assert.deepEqual(result.value.labels, ["bug"]);
  assert.deepEqual(result.value.comments.map((c) => [c.author, c.body, c.path]), [["me", "hello", undefined], ["rev", "nit", "a.ts"]]);
  assert.match(result.value.diff?.text ?? "", /\+x/u);
  assert.equal(result.value.head, "feat");
  assert.equal(result.value.checkoutOffered, true);
  assert.ok(seen.every((call) => call.auth === null), "no Authorization header without a saved token");
});

test("an issue has no diff and offers no checkout; a bad URL and a missing item fail plainly", async () => {
  const { github } = service({
    "/repos/o/r/issues/7/comments": { json: [] },
    "/repos/o/r/issues/7": { json: { title: "Bug", body: "It breaks", state: "closed", user: { login: "u" }, labels: [] } },
  });
  const issue = await github.viewRemoteItem({ url: "https://github.com/o/r/issues/7" });
  assert.equal(issue.ok && issue.value.diff, undefined);
  assert.equal(issue.ok && issue.value.checkoutOffered, false);
  const bad = await github.viewRemoteItem({ url: "https://example.com/x" });
  assert.equal(bad.ok, false);
  const missing = await github.viewRemoteItem({ url: "https://github.com/o/r/issues/99" });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.error.code, "not-found");
});
