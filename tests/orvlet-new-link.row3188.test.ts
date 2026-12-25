import assert from "node:assert/strict";
import test from "node:test";
import { parseOrvletShareLink } from "../packages/shared/src/orvlet-links.ts";
import { extractTaskLinkId } from "../packages/desktop/src/main/desktopDeepLinkUrl.ts";

const parse = (u: string) => parseOrvletShareLink(u);

test("orvlet://new parses a draft and never carries a send or permission field", () => {
  const ok = parse("orvlet://new?prompt=Fix%20the%20bug&workspace=/work/app&provider=anthropic&model=m1&pr=12");
  assert.ok(ok.ok && ok.link.kind === "new");
  if (ok.ok && ok.link.kind === "new") {
    assert.deepEqual([ok.link.prompt, ok.link.workspace, ok.link.pr, ok.link.model], ["Fix the bug", "/work/app", 12, "m1"]);
  }
  for (const field of ["mode=yolo", "permissionMode=bypass", "send=1", "autoSend=true"]) {
    const bad = parse(`orvlet://new?prompt=x&${field}`);
    assert.equal(bad.ok, false, field);
  }
  assert.equal(parse("orvlet://new?prompt=x&prompt=y").ok, false);
  assert.equal(parse("orvlet://new?workspace=relative/path").ok, false);
});

test("hidden characters are stripped with a notice and the prompt is capped at 8000", () => {
  const hidden = `a​b‮c${String.fromCodePoint(0xe0041)}d`;
  const r = parse(`orvlet://new?prompt=${encodeURIComponent(hidden)}`);
  assert.ok(r.ok && r.link.kind === "new");
  if (r.ok && r.link.kind === "new") {
    assert.equal(r.link.prompt, "abcd");
    assert.match(r.link.notices.join(" "), /Hidden or invisible/u);
  }
  const long = parse(`orvlet://new?prompt=${"x".repeat(9000)}`);
  assert.ok(long.ok && long.link.kind === "new");
  if (long.ok && long.link.kind === "new") assert.equal(long.link.prompt?.length, 8000);
});

test("orvlet://task/<id> yields the task id; anything else does not", () => {
  assert.equal(extractTaskLinkId(new URL("orvlet://task/abc-123?workspace=/w")), "abc-123");
  assert.equal(extractTaskLinkId(new URL("orvlet://task/a%2Fb")), undefined);
  assert.equal(extractTaskLinkId(new URL("orvlet://shortcuts/open-task?id=1")), undefined);
});
