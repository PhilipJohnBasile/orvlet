// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/opencodeUsageLimits.ws2f.test.ts
// WS-2F (specs/external-agents.md): connected OpenCode server `/api/experimental/usage/limits`
// reader over real loopback HTTP — Basic Auth, Go/Console payloads, 404 unsupported,
// `data: null` unauthenticated, HTML fallback, and redirect refusal.
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import test from "node:test";
import { readOpenCodeServerUsageLimits } from "../src/external-agents/opencodeUsageLimits.js";

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

test("readOpenCodeServerUsageLimits handles valid payloads, 404, 401, data:null, HTML, and redirects", async (t) => {
  let mode: "ok" | "null" | "404" | "401" | "html" | "redirect" = "ok";
  let seenAuth: string | undefined;
  let seenQuery: string | undefined;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    seenAuth = req.headers.authorization;
    seenQuery = url.search;
    if (mode === "404") {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    if (mode === "401") {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    if (mode === "redirect") {
      res.writeHead(302, { location: "http://127.0.0.1:1/other" });
      res.end();
      return;
    }
    if (mode === "html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>OpenCode UI</body></html>");
      return;
    }
    if (mode === "null") {
      sendJson(res, 200, { data: null });
      return;
    }
    sendJson(res, 200, {
      data: {
        rolling: { used: 20, limit: 100 },
        weekly: { usedPercent: 55.5 },
        usageURL: "https://opencode.ai/account/usage",
      },
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  // 1. Valid 2.x usage limits response with Basic Auth + directory query.
  const ok = await readOpenCodeServerUsageLimits({
    url: baseUrl,
    directory: "/work/project",
    password: "s3cr3t",
  });
  assert.ok(ok);
  assert.equal(ok.available, true);
  assert.equal(ok.windows.length, 2);
  assert.equal(ok.usageUrl, "https://opencode.ai/account/usage");
  assert.equal(seenAuth, `Basic ${Buffer.from("opencode:s3cr3t").toString("base64")}`);
  assert.ok(seenQuery?.includes("location[directory]=%2Fwork%2Fproject"));

  // 2. data: null -> explicit unauthenticated snapshot.
  mode = "null";
  const unauthNull = await readOpenCodeServerUsageLimits({ url: baseUrl });
  assert.equal(unauthNull?.available, false);
  assert.equal(unauthNull?.reason, "unauthenticated");

  // 3. 401 -> explicit unauthenticated snapshot.
  mode = "401";
  const unauth401 = await readOpenCodeServerUsageLimits({ url: baseUrl });
  assert.equal(unauth401?.available, false);
  assert.equal(unauth401?.reason, "unauthenticated");

  // 4. 404 -> undefined (unsupported on older builds, never an error).
  mode = "404";
  assert.equal(await readOpenCodeServerUsageLimits({ url: baseUrl }), undefined);

  // 5. HTML fallback -> undefined.
  mode = "html";
  assert.equal(await readOpenCodeServerUsageLimits({ url: baseUrl }), undefined);

  // 6. Redirect -> refused cleanly as probe_failed.
  mode = "redirect";
  const redirected = await readOpenCodeServerUsageLimits({ url: baseUrl, password: "s3cr3t" });
  assert.equal(redirected?.available, false);
  assert.equal(redirected?.reason, "probe_failed");
});
