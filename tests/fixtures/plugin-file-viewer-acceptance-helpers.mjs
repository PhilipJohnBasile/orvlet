import assert from "node:assert/strict";
import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function preparePluginFileViewerStartupDiagnostic({
  checkoutRoot,
  directory,
  electronExecutable,
}) {
  const probePath = join(directory, "capture-startup-rejections.cjs");
  const probeOutputPath = join(directory, "startup-rejections.jsonl");
  const launcherPath = join(directory, "electron-with-startup-probe.sh");
  const probeSource = `const fs = require("node:fs");
const outputPath = process.env.ORVLET_STARTUP_PROBE_OUTPUT;
const sanitize = (value) => {
  let text = String(value ?? "");
  for (const [environmentKey, label] of [["ORVLET_STARTUP_PROBE_HOME", "[TEMP_HOME]"], ["ORVLET_STARTUP_PROBE_REPO", "[CHECKOUT]"]]) {
    const path = process.env[environmentKey];
    if (path) text = text.split(path).join(label);
  }
  return text
    .replace(/\\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\\b/gu, "[REDACTED]")
    .replace(/\\bBearer\\s+\\S+/giu, "Bearer [REDACTED]");
};
if (outputPath && process.type === "browser") {
  fs.appendFileSync(outputPath, JSON.stringify({ event: "probe-installed", processType: process.type }) + "\\n");
  process.on("unhandledRejection", (reason) => {
    const isError = reason instanceof Error;
    const record = {
      processType: process.type ?? "unknown",
      name: sanitize(isError ? reason.name : typeof reason),
      message: sanitize(isError ? reason.message : reason),
      stack: sanitize(isError ? reason.stack : ""),
    };
    fs.appendFileSync(outputPath, JSON.stringify(record) + "\\n");
  });
}
`;
  await writeFile(probePath, probeSource);
  await writeFile(
    launcherPath,
    [
      "#!/bin/sh",
      'export NODE_OPTIONS="--require=$ORVLET_STARTUP_PROBE_PATH"',
      'exec "$ORVLET_REAL_ELECTRON" "$@"',
      "",
    ].join("\n"),
  );
  await chmod(launcherPath, 0o700);

  return {
    executablePath: launcherPath,
    environment: {
      ORVLET_REAL_ELECTRON: electronExecutable,
      ORVLET_STARTUP_PROBE_HOME: directory,
      ORVLET_STARTUP_PROBE_OUTPUT: probeOutputPath,
      ORVLET_STARTUP_PROBE_PATH: probePath,
      ORVLET_STARTUP_PROBE_REPO: checkoutRoot,
    },
    attach(app) {
      const output = { stdout: "", stderr: "", console: [] };
      for (const key of ["stdout", "stderr"]) {
        app.process()[key]?.on("data", (chunk) => {
          output[key] = `${output[key]}${chunk.toString("utf8")}`.slice(-20_000);
        });
      }
      app.on("console", (message) => {
        output.console.push(`${message.type()}: ${message.text()}`);
        if (output.console.length > 100) output.console.shift();
      });
      return {
        output,
        readUnhandledRejections: async () => {
          try {
            return (await readFile(probeOutputPath, "utf8")).slice(-20_000);
          } catch {
            return "No unhandled-rejection event reached the fixture probe.";
          }
        },
        readAppLogTail: async () => {
          const logDirectory = join(directory, ".orvlet", "v2", "logs");
          try {
            const fileNames = (await readdir(logDirectory))
              .filter((name) => name.endsWith(".log"))
              .sort();
            const contents = await Promise.all(
              fileNames.map((name) => readFile(join(logDirectory, name), "utf8")),
            );
            return contents.join("\n").slice(-20_000);
          } catch (error) {
            return `Unable to read disposable-home startup logs: ${String(error)}`;
          }
        },
      };
    },
  };
}

async function writePluginFileViewerJson(path, value) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function seedPluginFileViewerAcceptancePlugin({
  directory,
  marketplaceName,
  pluginName,
  trapUrl,
}) {
  const pluginId = `${pluginName}@${marketplaceName}`;
  const pluginStorageRoot = join(directory, ".orvlet", "cli", "plugins");
  const installedPluginRoot = join(
    pluginStorageRoot,
    "cache",
    marketplaceName,
    pluginName,
    "1.0.0",
  );
  await writePluginFileViewerJson(join(installedPluginRoot, ".claude-plugin", "plugin.json"), {
    name: pluginName,
    version: "1.0.0",
    description: "Disposable local file-viewer acceptance plugin",
  });
  await writePluginFileViewerJson(join(installedPluginRoot, "viewers", "table.json"), {
    title: "Safe Table",
    entry: "table.html",
    extensions: [".csv"],
    // The viewer reports its receipt with `ui/message`, a declared action (specs/plugin-surfaces.md).
    capabilities: ["storage", "suggest-messages"],
  });
  const html = `<!doctype html><meta charset="utf-8"><title>Viewer sandbox acceptance</title>
<h1>Local CSV viewer</h1><pre id="viewer-state">Waiting for file data.</pre>
      <script>
const state = { input: null, resultText: null, storage: null, denied: null, receiptSent: false };
const send = (message) => window.parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
function finishWhenReady() {
  if (!state.input || state.resultText === null || !state.storage || !state.denied || state.receiptSent) return;
  state.receiptSent = true;
  void (async () => {
    let network = "blocked";
    try {
      await fetch(${JSON.stringify(trapUrl)});
      network = "unexpectedly-connected";
    } catch {}
    const popup = window.open(${JSON.stringify(trapUrl)}, "_blank");
    let parentDocumentBlocked = false;
    try {
      void window.parent.document.documentElement;
    } catch {
      parentDocumentBlocked = true;
    }
    const rendered = {
      origin: location.origin,
      parentDocumentBlocked,
      process: typeof process,
      require: typeof require,
      ipcRenderer: typeof ipcRenderer,
      orvlet: typeof window.orvlet,
      input: state.input,
      inputKeys: Object.keys(state.input).sort(),
      resultText: state.resultText,
      storage: state.storage.result,
      denied: state.denied.result,
      network,
      popupBlocked: popup === null,
    };
    document.querySelector("#viewer-state").textContent = "Viewer data received and checks completed.";
    send({
      id: "viewer-receipt",
      method: "ui/message",
      params: { role: "user", content: [{ type: "text", text: JSON.stringify(rendered) }] },
    });
  })();
}
window.addEventListener("message", (event) => {
  const message = event.data;
  if (message?.id === "viewer-initialize") {
    send({ method: "ui/notifications/initialized" });
  } else if (message?.method === "ui/notifications/tool-input") {
    state.input = message.params?.arguments ?? null;
  } else if (message?.method === "ui/notifications/tool-result") {
    state.resultText = (message.params?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\\n");
    if (state.input && !state.storage) {
      send({
        id: "viewer-storage",
        method: "tools/call",
        params: { name: "orvlet_storage_set", arguments: { key: "opened-file", value: state.input.fileName } },
      });
    }
  } else if (message?.id === "viewer-storage") {
    state.storage = message;
    send({ id: "viewer-forbidden-tool", method: "tools/call", params: { name: "Bash", arguments: { command: "must never execute" } } });
  } else if (message?.id === "viewer-forbidden-tool") {
    state.denied = message;
    finishWhenReady();
  }
});
send({ id: "viewer-initialize", method: "ui/initialize", params: { protocolVersion: "2025-06-18" } });
</script>`;
  await writeFile(join(installedPluginRoot, "viewers", "table.html"), html);
  await writePluginFileViewerJson(join(pluginStorageRoot, "installed_plugins.json"), {
    version: 1,
    plugins: [
      {
        id: pluginId,
        name: pluginName,
        marketplace: marketplaceName,
        version: "1.0.0",
        installPath: installedPluginRoot,
        installedAt: "2026-09-30T00:00:00.000Z",
        scope: "user",
      },
    ],
  });
  await writePluginFileViewerJson(join(directory, ".orvlet", "cli", "config.json"), {
    plugins: { enabledPlugins: { [pluginId]: true } },
  });
}

export function assertPluginFileViewerAcceptanceReceipt({
  canarySecret,
  fileName,
  networkHits,
  viewerReceipt,
  workspace,
}) {
  assert.match(
    viewerReceipt.origin,
    /^orvlet-artifact:\/\/mcp-[a-f0-9]{40}$/u,
    "plugin content uses the dedicated artifact origin",
  );
  assert.equal(
    viewerReceipt.parentDocumentBlocked,
    true,
    "plugin iframe cannot read its host document",
  );
  for (const privilege of ["process", "require", "ipcRenderer", "orvlet"]) {
    assert.equal(viewerReceipt[privilege], "undefined", `plugin iframe exposes no ${privilege}`);
  }
  assert.deepEqual(
    viewerReceipt.inputKeys,
    ["extension", "fileName"],
    "viewer receives only basename and extension",
  );
  assert.deepEqual(viewerReceipt.input, { fileName, extension: ".csv" });
  assert.equal(
    viewerReceipt.resultText.includes("VIEWER_SAFE_MARKER"),
    true,
    "viewer receives the selected file text",
  );
  assert.equal(
    viewerReceipt.resultText.includes(canarySecret),
    false,
    "secret-shaped file content was redacted before delivery",
  );
  assert.equal(
    viewerReceipt.resultText.includes("[REDACTED]"),
    true,
    "the viewer receives the redaction marker",
  );
  assert.equal(
    JSON.stringify(viewerReceipt.input).includes(workspace),
    false,
    "no filesystem path is sent to the viewer",
  );
  assert.equal(
    viewerReceipt.storage?.structuredContent?.ok,
    true,
    "plugin-owned storage remains available through the bridge",
  );
  assert.equal(
    viewerReceipt.denied?.isError,
    true,
    "non-storage tools are refused in the plugin surface bridge",
  );
  assert.match(
    viewerReceipt.denied?.content?.[0]?.text ?? "",
    /only use their plugin's storage/u,
    "the refusal names the storage-only policy",
  );
  assert.equal(
    viewerReceipt.network,
    "blocked",
    "the plugin sandbox cannot fetch the local network trap",
  );
  assert.equal(viewerReceipt.popupBlocked, true, "the sandbox cannot open a popup");
  assert.equal(networkHits, 0, "the plugin sandbox did not reach the loopback trap");
}
