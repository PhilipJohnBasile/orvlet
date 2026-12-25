// SPDX-License-Identifier: Apache-2.0
// Pure unit regression tests for ASTRA-11 (packaged offline smoke URL boundary & CI workflow policy).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isAllowedOfflineUrl } from "./orvlet-packaged-smoke.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("ASTRA-11: isAllowedOfflineUrl permits only local schemes and loopback hosts", () => {
  for (const allowed of [
    "file:///Applications/Orvlet.app/Contents/Resources/app/index.html",
    "data:image/png;base64,iVBORw0KGgo=",
    "blob:file:///1234",
    "about:blank",
    "devtools://devtools/bundled/inspector.html",
    "http://127.0.0.1:4173/api/health",
    "http://localhost:8080/v1/models",
    "http://[::1]:18090/health",
    "ws://127.0.0.1:9000/events",
    "wss://localhost:9443/rpc",
    "http://sub.localhost:3000/",
  ]) {
    assert.equal(isAllowedOfflineUrl(allowed), true, `expected allowed: ${allowed}`);
  }
  for (const denied of [
    "https://example.com/",
    "https://api.openai.com/v1/models",
    "https://z.ai/api",
    "http://1.1.1.1/",
    "http://192.168.1.10:8080/",
    "wss://telemetry.invalid/ws",
    "ftp://127.0.0.1/file",
    "not-a-url",
    "",
  ]) {
    assert.equal(isAllowedOfflineUrl(denied), false, `expected denied: ${denied}`);
  }
});

test("ASTRA-11: orvlet-packaged-offline workflow enforces arm64 + macOS min preflight and sandbox-exec egress isolation", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/orvlet-packaged-offline.yml"), "utf8");
  assert.match(workflow, /minimumSystemVersion/u);
  assert.match(workflow, /LSMinimumSystemVersion/u);
  assert.match(workflow, /sw_vers/u);
  assert.match(workflow, /arm64/u);
  assert.match(workflow, /\/usr\/bin\/sandbox-exec/u);
  assert.match(workflow, /\(deny network-outbound\)/u);
  assert.match(workflow, /\(allow network-outbound \(remote ip "localhost:\*"\)\)/u);
  assert.match(workflow, /ORVLET_EGRESS_SANDBOX_RECEIPT/u);
});
