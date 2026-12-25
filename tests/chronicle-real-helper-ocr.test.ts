// Chronicle with the REAL Computer Use helper's text recognition (specs/chronicle-screen-memory.md,
// "Verification"). The capture is a labelled fixture: an offscreen-rendered terminal window image
// (tests/fixtures/chronicle/terminal-window.png) stands in for captureFrontmostWindow, so no screen is
// read and no permission is involved. Everything after the capture is the production path: the
// Computer Use controller's text recognition helper (its own instance of the built helper binary,
// with the production request bound and no separate warm-up request; specs/chronicle-screen-memory.md,
// "Text recognition helper"), Apple Vision, the Chronicle service filter and store, and the
// ChronicleSearch tool. The test refuses to send the helper anything but recognizeText, so it can
// never take a screenshot.
//
// Needs macOS and the built helper (node packages/desktop/scripts/build-computer-use-helper.mjs);
// skipped otherwise. ORVLET_COMPUTER_USE_HELPER overrides the helper path.
// Run: pnpm exec tsx --test tests/chronicle-real-helper-ocr.test.ts
import assert from "node:assert/strict";
import { access, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { clampChronicleSettings } from "../packages/shared/src/chronicle.ts";
import { createChronicleService } from "../packages/desktop/src/main/chronicle/chronicleService.ts";
import {
  createComputerUseHelperClient,
  type ComputerUseHelperClient,
} from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { createComputerUseController } from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import { TEXT_RECOGNITION_TIMEOUT_MS } from "../packages/desktop/src/main/computerUse/computerUseTextRecognition.ts";
import { createChronicleSearchToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/chronicle-search.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const helperPath =
  process.env.ORVLET_COMPUTER_USE_HELPER ?? join(root, "packages/desktop/resources/computer-use/orvlet-computer-use");
const fixturePath = join(root, "tests/fixtures/chronicle/terminal-window.png");
// The fake token drawn in the fixture image (see the row 76 receipt's renderer).
const TOKEN_BODY = "Q7vR2mK9xT4wL8nB3cF6hJ1pD5sG0yZaEuYi";
// The bearer token in the quoted curl header line (repair round: only the header value is redacted).
const HEADER_TOKEN_BODY = "W4nX8pR2cT6vY1mB9kD3fH7j";

async function helperAvailable(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  try {
    await access(helperPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const available = await helperAvailable();

test(
  "real helper OCR: a rendered window's text is recognized, redacted, stored as text only and found by ChronicleSearch",
  { skip: available ? false : "needs macOS and the built Computer Use helper", timeout: 300_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-chronicle-real-ocr-"));
    const methodsSent: string[] = [];
    const logs: string[] = [];
    const logger = { info: (message: string) => logs.push(message), warn: (message: string) => logs.push(message) };
    const clients: ComputerUseHelperClient[] = [];
    const roles: string[] = [];
    // Only text recognition may reach a helper: no screenshot, permission or input method. Main
    // passes only createHelper in production, so the controller's own wiring picks the instance.
    const guardedHelper = (executablePath: string): ComputerUseHelperClient => {
      const client = createComputerUseHelperClient({ executablePath, logger, startTimeoutMs: 30_000 });
      clients.push(client);
      return {
        ...client,
        setDiagnosticRole: (role) => {
          roles.push(role);
          client.setDiagnosticRole?.(role);
        },
        request: (method, params, options) => {
          methodsSent.push(`${method}:${options?.timeoutMs ?? "default"}`);
          if (method !== "recognizeText") throw new Error(`refused helper method ${method}`);
          return client.request(method, params, options);
        },
      };
    };
    const controller = createComputerUseController({
      platform: process.platform,
      darwinMajorVersion: Number.parseInt(release().split(".")[0] ?? "0", 10) || 0,
      helperPath,
      createHelper: guardedHelper,
      hostProcessIds: [process.pid],
      hostBundleIds: [],
      indicator: { show: () => {}, hide: () => {} },
      onStatusChanged: () => {},
      logger,
    });
    t.after(async () => {
      await controller.dispose();
      for (const client of clients) await client.terminate("test_done", "Test finished.");
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    });

    const png = (await readFile(fixturePath)).toString("base64");
    // No warm-up request: the first recognition in a fresh text recognition helper runs with the
    // production bound. It is cold when the system's recognizer was evicted (19 s to over 60 s
    // measured on 2026-10-14) and fast when the system cache is warm; this test cannot force either.
    const firstStarted = Date.now();
    const raw = await controller.recognizeText({ data: png });
    console.log(`[row76] first recognition in a fresh text recognition helper took ${Date.now() - firstStarted} ms (bound ${TEXT_RECOGNITION_TIMEOUT_MS} ms)`);
    const secondStarted = Date.now();
    assert.equal(await controller.recognizeText({ data: png }), raw);
    console.log(`[row76] next recognition in the same helper took ${Date.now() - secondStarted} ms`);
    assert.equal(clients.length, 1, "one text recognition helper served both recognitions");
    assert.deepEqual(roles, ["ocr"]);
    assert.match(raw, /TS2589/u, `raw OCR: ${raw}`);
    assert.match(raw, /quokkaRouter/u);
    assert.match(raw, /marmalade-otter/u);
    assert.match(raw, /ghp_/u, "the drawn token was recognized, so redaction is exercised on real OCR output");
    assert.match(raw, /Authorization: Bearer sk-ant-/u, "the quoted header line was recognized");
    assert.match(raw, /api\.example\.dev\/pelican/u);

    let clock = Date.now();
    const service = createChronicleService({
      storeDir: dir,
      // Labelled fixture standing in for captureFrontmostWindow (no screen is read).
      capture: async () => ({
        ok: true,
        app: "Terminal",
        bundleId: "com.apple.Terminal",
        windowTitle: "atlas — zsh — 140×40",
        mimeType: "image/png",
        data: png,
      }),
      recognizeText: (image) => controller.recognizeText({ data: image.data }),
      now: () => clock,
      schedule: () => ({ cancel: () => undefined }),
      logger,
    });
    t.after(() => service.dispose());
    service.applySettings(clampChronicleSettings({ chronicleEnabled: true }));
    assert.equal(await service.tick(), "stored");
    clock += 60_000;
    assert.equal(await service.tick(), "skipped", "the same window text is not stored twice");

    const files = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const stored = await readFile(join(dir, files[0]!), "utf8");
    const lines = stored.trim().split("\n");
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]!) as { app: string; bundleId?: string; windowTitle?: string; text: string };
    assert.deepEqual(Object.keys(entry).sort(), ["app", "bundleId", "capturedAt", "id", "text", "windowTitle"]);
    assert.equal(entry.app, "Terminal");
    assert.match(entry.text, /TS2589/u);
    assert.match(entry.text, /\[redacted\]/u);
    assert.ok(!stored.includes(TOKEN_BODY.slice(0, 12)), "the token is not stored");
    assert.ok(!stored.includes(HEADER_TOKEN_BODY.slice(0, 8)), "the header token is not stored");
    // Only the quoted header's value is replaced; the URL after the closing quote is kept.
    assert.match(entry.text, /Authorization: \[redacted\]\S{0,2}\s+https:\/\/api\.example\.dev\/pelican/u);
    assert.ok(!stored.includes(png.slice(0, 64)), "no image data is stored");
    assert.equal((await stat(join(dir, files[0]!))).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);

    console.log(`[row76] real OCR lines: ${JSON.stringify(raw.split("\n"))}`);
    console.log(`[row76] stored entry: ${JSON.stringify(entry)}`);
    const search = createChronicleSearchToolEntry({ storeDir: () => dir, now: () => clock + 1000, platform: "darwin" });
    const hit = (await search.handler({ query: "marmalade TS2589" }, {} as never)) as { text: string; count: number };
    assert.equal(hit.count, 1, hit.text);
    assert.match(hit.text, /Terminal — atlas — zsh/u);
    assert.match(hit.text, /\[redacted\]/u);
    assert.ok(!hit.text.includes(TOKEN_BODY.slice(0, 12)));
    const header = (await search.handler({ query: "pelican api.example.dev" }, {} as never)) as { text: string; count: number };
    assert.equal(header.count, 1, `the text after a quoted credential header is searchable: ${header.text}`);
    assert.ok(!header.text.includes(HEADER_TOKEN_BODY.slice(0, 8)));
    const miss = (await search.handler({ query: "marmalade invoice" }, {} as never)) as { count: number };
    assert.equal(miss.count, 0);

    assert.deepEqual(
      [...new Set(methodsSent)],
      [`recognizeText:${TEXT_RECOGNITION_TIMEOUT_MS}`],
      "only text recognition, with the production bound, reached the helper",
    );
    console.log(`[row76] ChronicleSearch result:\n${hit.text}`);
  },
);
