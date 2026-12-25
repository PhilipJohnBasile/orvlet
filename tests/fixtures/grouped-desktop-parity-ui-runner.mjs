import { setTimeout } from "node:timers";
import { runBrowserAndDockPhase } from "./grouped-desktop-parity-ui-browser-dock-phase.mjs";
import { runChatAndViewerPhase } from "./grouped-desktop-parity-ui-chat-viewer-phase.mjs";

export async function runGroupedDesktopAcceptance(runtime) {
  const watchdog = setTimeout(() => {
    runtime.report.failure = `watchdog during ${runtime.report.phase}`;
    void runtime.writeReceipt("run", runtime.report).finally(() => {
      runtime.killAppProcessGroup?.();
      process.exit(124);
    });
  }, 600_000);

  try {
    await runtime.phase("launch-first-window");
    await runtime.launchApp();
    await runChatAndViewerPhase(runtime);
    await runBrowserAndDockPhase(runtime);
    runtime.report.passed = runtime.report.rowFailures.length === 0;
    await runtime.phase(runtime.report.passed ? "passed" : "completed-with-row-failures");
    if (!runtime.report.passed) process.exitCode = 1;
    console.log(
      JSON.stringify(
        {
          passed: runtime.report.passed,
          output: runtime.output,
          buildProvenance: runtime.buildProvenance,
          receipts: [
            "row-78.json",
            "row-1362.json",
            "row-94.json",
            "row-421-before-restart.json",
            "row-421-after-restart.json",
          ],
          checks: runtime.report.checks,
          rowFailures: runtime.report.rowFailures,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    await runtime.recordFailure(error);
    console.error(runtime.report.failure);
    process.exitCode = 1;
  } finally {
    clearTimeout(watchdog);
    await runtime.cleanup();
  }
}
