// Run with: pnpm exec tsx --test packages/ui/test/liveArtifactDownloads.test.ts
// Row 1861 (specs/live-artifacts.md, "Save generated files"): a page that declares `downloads`
// saves a file it generated only through the approved save dialog; undeclared or declined pages
// get nothing, and the artifact session keeps cancelling page-initiated downloads.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  LIVE_ARTIFACT_REQUEST_TYPE,
  parseLiveArtifactDeclaration,
  type LiveArtifactCapability,
  type LiveArtifactDecision,
  type LiveArtifactRecord,
} from "@orvlet/shared/live-artifacts";
import {
  LIVE_ARTIFACT_ERRORS,
  LiveArtifactBridgeHost,
  describeLiveArtifactCapability,
  type LiveArtifactResponse,
} from "../src/artifacts/liveArtifactBridge.js";
import { parseLiveArtifactDownload, type LiveArtifactDownloadOutcome } from "../src/artifacts/liveArtifactDownloads.js";

function harness(options: {
  declared: LiveArtifactCapability[];
  decision?: LiveArtifactDecision;
  consent?: LiveArtifactDecision;
  outcome?: LiveArtifactDownloadOutcome;
  withSave?: boolean;
}) {
  const posted: LiveArtifactResponse[] = [];
  const saves: Array<{ name: string; text: string }> = [];
  const consents: LiveArtifactCapability[] = [];
  const clock = { now: 0 };
  const record: LiveArtifactRecord = {
    decisions: options.decision ? { downloads: options.decision } : {},
    alwaysAllowTools: [],
    modelBudget: { limitTokens: 20_000, usedTokens: 0 },
    stateBytes: 0,
    stateKeyCount: 0,
  };
  const host = new LiveArtifactBridgeHost({
    declaration: { capabilities: options.declared, tools: [] },
    readRecord: async () => record,
    requestConsent: async (capability) => {
      consents.push(capability);
      const decision = options.consent ?? "allowed";
      record.decisions[capability] = decision;
      return decision;
    },
    state: async () => ({ ok: true, bytesUsed: 0, changed: false }),
    reserveModelTokens: async () => ({ ok: true, record }),
    settleModelTokens: async () => record,
    askModel: async () => ({ text: "" }),
    callTool: async () => ({ content: [] }),
    ...(options.withSave === false
      ? {}
      : {
          saveDownload: async (file: { name: string; bytes: Uint8Array }) => {
            saves.push({ name: file.name, text: new TextDecoder().decode(file.bytes) });
            return options.outcome ?? "saved";
          },
        }),
    post: (message) => posted.push(message),
    now: () => clock.now,
  });
  const send = async (params: Record<string, unknown>, id = `r${posted.length + 1}`) => {
    await host.receive(JSON.stringify({ type: LIVE_ARTIFACT_REQUEST_TYPE, id, method: "downloads.save", params }));
    return posted[posted.length - 1]!;
  };
  return { host, posted, saves, consents, send, clock };
}

test("a declared downloads capability is parsed from the page's meta tag", () => {
  const declaration = parseLiveArtifactDeclaration('<meta name="orvlet-capabilities" content="state downloads">');
  assert.deepEqual(declaration?.capabilities, ["state", "downloads"]);
});

test("the consent prompt says the user chooses where each file goes", () => {
  const text = describeLiveArtifactCapability("downloads", { capabilities: ["downloads"], tools: [] }, 20_000);
  assert.match(text, /save files it generates/);
  assert.match(text, /you choose where each file goes/);
});

test("allowed page: a CSV is handed to the save dialog and the page learns it was saved", async () => {
  const h = harness({ declared: ["downloads"], consent: "allowed" });
  const response = await h.send({ filename: "table.csv", mimeType: "text/csv", text: "a,b\n1,2\n" });
  assert.deepEqual(response.result, { status: "saved" });
  assert.deepEqual(h.saves, [{ name: "table.csv", text: "a,b\n1,2\n" }]);
  assert.deepEqual(h.consents, ["downloads"]);
});

test("base64 content (a chart PNG) is decoded to the original bytes", async () => {
  const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parsed = parseLiveArtifactDownload({ filename: "chart.png", mimeType: "image/png", base64: Buffer.from(bytes).toString("base64") });
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual([...parsed.bytes], [...bytes]);
});

test("a cancelled dialog is reported as cancelled, not as an error", async () => {
  const h = harness({ declared: ["downloads"], decision: "allowed", outcome: "cancelled" });
  assert.deepEqual((await h.send({ filename: "x.txt", text: "x" })).result, { status: "cancelled" });
});

test("a stale pane or a failed write answers an error and nothing is reported saved", async () => {
  for (const outcome of ["stale", "failed"] as const) {
    const h = harness({ declared: ["downloads"], decision: "allowed", outcome });
    const response = await h.send({ filename: "x.txt", text: "x" });
    assert.equal(response.error?.code, LIVE_ARTIFACT_ERRORS.internal);
    assert.equal(response.result, undefined);
  }
});

test("declining the prompt refuses every save and never opens the dialog", async () => {
  const h = harness({ declared: ["downloads"], consent: "denied" });
  const response = await h.send({ filename: "x.txt", text: "x" });
  assert.equal(response.error?.code, LIVE_ARTIFACT_ERRORS.notEnabled);
  assert.equal(h.saves.length, 0);
});

test("a page that did not declare downloads is refused without a prompt", async () => {
  const h = harness({ declared: ["state"] });
  const response = await h.send({ filename: "x.txt", text: "x" });
  assert.equal(response.error?.code, LIVE_ARTIFACT_ERRORS.notDeclared);
  assert.deepEqual(h.consents, []);
  assert.equal(h.saves.length, 0);
});

test("a window without the guarded save refuses instead of writing anywhere", async () => {
  const h = harness({ declared: ["downloads"], decision: "allowed", withSave: false });
  const response = await h.send({ filename: "x.txt", text: "x" });
  assert.equal(response.error?.code, LIVE_ARTIFACT_ERRORS.internal);
  assert.match(response.error?.message ?? "", /not available/);
});

test("file names and sizes are validated before any dialog", async () => {
  const h = harness({ declared: ["downloads"], decision: "allowed" });
  for (const params of [
    { filename: "../escape.txt", text: "x" },
    { filename: "a/b.txt", text: "x" },
    { filename: "a\\b.txt", text: "x" },
    { filename: "..", text: "x" },
    { filename: "", text: "x" },
    { filename: "x".repeat(121), text: "x" },
    { filename: "x.txt" },
    { filename: "x.txt", text: "x", base64: "eA==" },
    { filename: "x.txt", text: "" },
    { filename: "x.txt", base64: "not base64!" },
    { filename: "x.txt", text: "y".repeat(2 * 1024 * 1024 + 1) },
    { filename: "x.txt", text: "x", mimeType: "nonsense" },
    { filename: "x.txt", text: "x", path: "/etc/passwd" },
  ]) {
    const response = await h.send(params);
    assert.equal(response.error?.code, LIVE_ARTIFACT_ERRORS.invalidParams, JSON.stringify(params).slice(0, 80));
  }
  assert.equal(h.saves.length, 0);
});

test("save requests are rate limited to three per minute", async () => {
  const h = harness({ declared: ["downloads"], decision: "allowed" });
  for (let i = 0; i < 3; i += 1) assert.deepEqual((await h.send({ filename: `f${i}.txt`, text: "x" })).result, { status: "saved" });
  assert.equal((await h.send({ filename: "f4.txt", text: "x" })).error?.code, LIVE_ARTIFACT_ERRORS.rateLimited);
  h.clock.now = 61_000;
  assert.deepEqual((await h.send({ filename: "f5.txt", text: "x" })).result, { status: "saved" });
});

test("the artifact session still cancels page-initiated downloads (data:, blob:, a[download])", () => {
  const source = readFileSync(new URL("../../desktop/src/main/artifacts/artifactSession.ts", import.meta.url), "utf8");
  assert.match(source, /artifactSession\.on\("will-download", \(event\) => \{\s*event\.preventDefault\(\);/);
});
