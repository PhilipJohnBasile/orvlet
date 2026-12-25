// Run with: pnpm exec tsx --test tests/orvlet-ssh-link.row1924.test.ts
// specs/orvlet-links.md, "SSH session link": parsing of orvlet://ssh/open links.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isOrvletShareLinkUrl, parseOrvletShareLink } from "../packages/shared/src/orvlet-links.ts";
import { createOrvletShareLinkQueue } from "../packages/desktop/src/main/orvletShareLinkQueue.ts";

function ok(raw: string) {
  const result = parseOrvletShareLink(raw);
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok || result.link.kind !== "ssh") throw new Error("not an ssh link");
  return result.link;
}
function refused(raw: string): string {
  const result = parseOrvletShareLink(raw);
  assert.equal(result.ok, false, raw);
  return result.ok ? "" : result.error;
}

test("a full link carries host, user, port, folder and a multi-line prompt", () => {
  const link = ok("orvlet://ssh/open?host=dev.example.com&user=me&port=2222&folder=/srv/app&prompt=" + encodeURIComponent("Fix the build\n- run tests"));
  assert.deepEqual({ ...link, notices: undefined }, { kind: "ssh", host: "dev.example.com", username: "me", port: 2222, folder: "/srv/app", prompt: "Fix the build\n- run tests", notices: undefined });
  assert.ok(link.notices.some((notice) => /sign in yourself/u.test(notice)));
});

test("only the host is required; orvlet://ssh is the same route; the link is routed as a share link", () => {
  const link = ok("orvlet://ssh?host=10.0.0.5");
  assert.equal(link.username, undefined);
  assert.ok(link.notices.some((notice) => /no user/u.test(notice)));
  assert.equal(isOrvletShareLinkUrl("orvlet://ssh/open?host=a"), true);
  assert.equal(isOrvletShareLinkUrl("orvlet://ssh/other?host=a"), false);
});

test("credentials, commands, jump hosts and unknown or repeated fields are refused", () => {
  for (const field of ["password=x", "key=/etc/passwd", "privateKeyPath=/x", "cmd=ls", "jump=h", "proxyCommand=x"]) {
    assert.match(refused(`orvlet://ssh/open?host=a.example&${field}`), /unknown field/u, field);
  }
  assert.match(refused("orvlet://ssh/open?host=a&host=b"), /repeats the field "host"/u);
  assert.match(refused("orvlet://me:pw@ssh/open?host=a"), /unexpected form/u);
});

test("host, user, port, folder and prompt are validated", () => {
  assert.match(refused("orvlet://ssh/open"), /no host/u);
  assert.match(refused("orvlet://ssh/open?host=-oProxyCommand%3Dx"), /not a valid SSH host/u);
  assert.match(refused("orvlet://ssh/open?host=a%20b"), /not a valid SSH host/u);
  assert.match(refused("orvlet://ssh/open?host=a&user=-x"), /user name/u);
  assert.match(refused("orvlet://ssh/open?host=a&user=a%20b"), /user name/u);
  assert.match(refused("orvlet://ssh/open?host=a&port=0"), /port/u);
  assert.match(refused("orvlet://ssh/open?host=a&port=70000"), /port/u);
  assert.match(refused("orvlet://ssh/open?host=a&port=22x"), /port/u);
  for (const folder of ["relative", "~/x", "/"]) assert.match(refused(`orvlet://ssh/open?host=a&folder=${encodeURIComponent(folder)}`), /absolute path/u, folder);
  assert.equal(ok("orvlet://ssh/open?host=a&folder=/a/../b").folder, "/b");
  assert.match(refused("orvlet://ssh/open?host=a&prompt=" + encodeURIComponent("x\u0007y")), /control characters/u);
  assert.match(refused("orvlet://ssh/open?host=a&prompt=" + encodeURIComponent("x\u202ey")), /control characters|direction/u);
  assert.match(refused("orvlet://ssh/open?host=a&prompt=" + "x".repeat(8001)), /longer than 8000/u);
});

test("Main queues a valid ssh link for its window like any share link", () => {
  const queue = createOrvletShareLinkQueue({ now: () => 1 });
  const entry = queue.enqueue("orvlet://ssh/open?host=dev.example.com&user=me&prompt=hi", 4);
  assert.equal(entry.result.ok && entry.result.link.kind, "ssh");
  assert.deepEqual(queue.take(4).map((item) => item.id), [entry.id]);
  assert.equal(queue.enqueue("orvlet://ssh/open?host=a&password=x", 4).result.ok, false);
});
