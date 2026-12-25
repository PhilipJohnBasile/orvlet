import assert from "node:assert/strict";
import test from "node:test";
import { createOpenExternalHandler } from "../packages/desktop/src/main/openExternalHandler.js";
import { isAllowedExternalOpenUrl } from "../packages/desktop/src/main/desktopRendererSecurityPolicy.js";

const URL_WITH_SECRET = "https://login.example.test/authorize?code=private-one-time-code#fragment";
const TRUSTED_EVENT = { sender: { id: 7 } };

function makeHandler(options: {
  trusted?: boolean;
  openExternal?: (url: string) => Promise<void>;
  logs?: string[];
}) {
  const logs = options.logs ?? [];
  const opened: string[] = [];
  const handler = createOpenExternalHandler({
    isTrustedWindowSender: (event) => options.trusted !== false && event === TRUSTED_EVENT,
    isAllowedUrl: isAllowedExternalOpenUrl,
    openExternal: async (url) => {
      opened.push(url);
      await options.openExternal?.(url);
    },
    warn: (message) => logs.push(message),
  });
  return { handler, opened, logs };
}

test("trusted sender receives a positive result only after the system open resolves", async () => {
  const { handler, opened, logs } = makeHandler({});
  assert.deepEqual(await handler(TRUSTED_EVENT, URL_WITH_SECRET), { opened: true });
  assert.deepEqual(opened, [URL_WITH_SECRET]);
  assert.deepEqual(logs, []);
});

test("untrusted sender cannot open a URL", async () => {
  const { handler, opened, logs } = makeHandler({ trusted: false });
  assert.deepEqual(await handler({ sender: { id: 8 } }, URL_WITH_SECRET), { opened: false });
  assert.deepEqual(opened, []);
  assert.doesNotMatch(JSON.stringify(logs), /private-one-time-code|login\.example\.test/u);
});

test("open rejection returns false and never logs the URL or error message", async () => {
  const logs: string[] = [];
  const { handler, opened } = makeHandler({
    logs,
    openExternal: async (url) => {
      throw new Error(`OS rejected ${url}: private-one-time-code`);
    },
  });
  assert.deepEqual(await handler(TRUSTED_EVENT, URL_WITH_SECRET), { opened: false });
  assert.deepEqual(opened, [URL_WITH_SECRET]);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(JSON.stringify(logs), /private-one-time-code|login\.example\.test|OS rejected/u);
});

test("unsupported URL and malformed payload are rejected without logging their contents", async () => {
  const { handler, opened, logs } = makeHandler({});
  assert.deepEqual(await handler(TRUSTED_EVENT, "javascript:alert('private-one-time-code')"), { opened: false });
  assert.deepEqual(await handler(TRUSTED_EVENT, { url: URL_WITH_SECRET }), { opened: false });
  assert.deepEqual(opened, []);
  assert.doesNotMatch(JSON.stringify(logs), /private-one-time-code|login\.example\.test/u);
});
