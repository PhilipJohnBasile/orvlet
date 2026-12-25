// Real contentTracing coverage. Run through scripts/verify-performance-trace.mjs.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow } from "electron";
import { createNativePerformanceTracePorts } from "../../packages/desktop/src/main/desktopPerformanceTrace.js";
import { PerformanceTraceController } from "../../packages/desktop/src/main/performanceTraceController.js";

async function main() {
  const profile = await mkdtemp(join(tmpdir(), "orvlet-performance-trace-smoke-"));
  console.error(`Performance trace smoke profile: ${profile}`);
  app.setPath("userData", profile);
  await app.whenReady();
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  window.webContents.on("render-process-gone", (_event, details) =>
    console.error("Smoke renderer exited", details),
  );
  const destination = join(profile, "exported-trace.json");
  let chosenPath: string | null = null;
  const controller = new PerformanceTraceController(
    createNativePerformanceTracePorts({
      recoveryDirectory: join(profile, "performance-traces"),
      changed: (state) => console.error(`Performance trace smoke: ${state.phase}`),
      logger: { warn: (message, error) => console.error(message, error) },
      selectSavePath: async () => chosenPath,
    }),
  );
  try {
    console.error("Performance trace smoke: loading fixture");
    await window.loadURL(
      "data:text/html,<html><body>Local performance trace fixture</body></html>",
    );
    assert.equal((await controller.control("start")).phase, "recording");
    await assert.rejects(controller.control("start"), /already active/);
    await window.webContents.executeJavaScript(`(() => {
      for(let i=0;i<1000;i++){const node=document.createElement('div');node.textContent='Local fixture '+i;document.body.appendChild(node);node.getBoundingClientRect();}
      let sum=0;for(let i=0;i<500000;i++)sum+=Math.sqrt(i);return sum;
    })()`);
    const stopped = await controller.control("stop");
    assert.equal(stopped.phase, "ready", stopped.error);
    assert.ok(stopped.tracePath);
    const recovery = await readFile(stopped.tracePath);
    const trace = JSON.parse(recovery.toString("utf8")) as {
      traceEvents?: Array<{ ph?: string; name?: string; pid?: number }>;
    };
    assert.ok(
      Array.isArray(trace.traceEvents) && trace.traceEvents.length > 0,
      "nonempty traceEvents",
    );
    const timedEvents = trace.traceEvents.filter((event) =>
      ["X", "B", "E"].includes(event.ph ?? ""),
    );
    assert.ok(timedEvents.length > 0, "trace includes timed work, not only metadata");
    assert.equal((await controller.control("save")).phase, "ready", "cancel preserves recording");
    chosenPath = destination;
    const saved = await controller.control("save");
    assert.equal(saved.savedPath, destination);
    assert.deepEqual(await readFile(destination), recovery, "export preserves all recorded bytes");

    assert.equal((await controller.control("start")).phase, "recording");
    await window.webContents.executeJavaScript(
      "document.body.textContent = 'Shutdown trace work'; document.body.getBoundingClientRect().width",
    );
    await controller.shutdown();
    const shutdown = controller.snapshot();
    assert.equal(shutdown.phase, "ready", shutdown.error);
    const shutdownTrace = JSON.parse(await readFile(shutdown.tracePath!, "utf8"));
    assert.ok(shutdownTrace.traceEvents?.length > 0, "shutdown finalizes a nonempty local trace");
    const receipt = {
      electron: process.versions.electron,
      chromium: process.versions.chrome,
      recoveryPath: stopped.tracePath,
      savedPath: destination,
      sizeBytes: recovery.length,
      traceEventCount: trace.traceEvents.length,
      timedEventCount: timedEvents.length,
      processCount: new Set(trace.traceEvents.map((event) => event.pid)).size,
      canceledSavePreservedTrace: true,
      exportedBytesEqualRecovery: true,
      shutdownTracePath: shutdown.tracePath,
      shutdownTraceEventCount: shutdownTrace.traceEvents.length,
    };
    await writeFile(join(profile, "receipt.json"), JSON.stringify(receipt, null, 2));
    console.log(JSON.stringify({ profile, ...receipt }, null, 2));
  } finally {
    await controller.shutdown();
    window.destroy();
  }
}
main().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
setTimeout(() => {
  console.error("Performance trace smoke timed out");
  app.exit(2);
}, 30_000).unref();
