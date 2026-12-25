import assert from "node:assert/strict";
import test from "node:test";
import { openExternalInWeb } from "../packages/web/src/openExternalAcknowledgement.js";

const EXTERNAL_URL = "https://login.example.test/authorize?code=private-one-time-code";

test("web fails closed because opened-noopener and popup-blocked windows are both unobservable", async () => {
  const cases = ["opened with noopener", "blocked by browser"] as const;
  for (const outcome of cases) {
    const calls: Array<[string, string, string]> = [];
    const result = await openExternalInWeb(EXTERNAL_URL, (url, target, features) => {
      calls.push([url, target, features]);
      // HTML returns null for both outcomes when noopener is requested: a positive WindowProxy is
      // deliberately withheld even when the browser launched the page.
      return null;
    });
    assert.deepEqual(result, { opened: false }, outcome);
    assert.deepEqual(calls, [[EXTERNAL_URL, "_blank", "noopener,noreferrer"]], outcome);
  }
});

test("web external links permit only absolute web and mail URLs", async () => {
  for (const url of ["https://example.test", "http://localhost:3000", "mailto:user@example.test"]) {
    const calls: string[] = [];
    assert.deepEqual(await openExternalInWeb(url, (value) => calls.push(value)), { opened: false });
    assert.deepEqual(calls, [url]);
  }
  for (const url of ["javascript:alert(1)", "data:text/html,hello", "file:///tmp/app", "orvlet://task", "about:blank", "//example.test", "/relative", "invalid", ""]) {
    let invoked = false;
    assert.deepEqual(await openExternalInWeb(url, () => { invoked = true; }), { opened: false });
    assert.equal(invoked, false, url);
  }
});

test("web opener exceptions never become consent acknowledgments", async () => {
  assert.deepEqual(await openExternalInWeb(EXTERNAL_URL, () => { throw new Error("blocked"); }), { opened: false });
});
