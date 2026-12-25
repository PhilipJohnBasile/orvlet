// Real recorder, xterm, export UI and Chromium encoders; the fixture owns only benign shell
// output and platform wiring. Source screenshots and IPC file results are asserted by Main.
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../../packages/ui/src/hooks/usePlatform.js";
import { TerminalPanelDialogs } from "../../packages/ui/src/terminal/TerminalPanelDialogs.js";
import { TerminalPanelToolbar } from "../../packages/ui/src/terminal/TerminalPanelToolbar.js";
import { terminalRecorder } from "../../packages/ui/src/terminal/terminalRecorder.js";
import {
  terminalInstanceRegistry,
  createTerminalInstanceEntry,
} from "../../packages/ui/src/terminal/terminalInstanceRegistry.js";

interface EncodedStill {
  mimeType: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
}
declare global {
  interface Window {
    recordingWebpFixture: {
      output(): Promise<Array<{ data: string; waitMs: number }>>;
      saveFile(request: {
        data: ArrayBuffer;
        suggestedName: string;
      }): Promise<{ success: boolean; canceled?: boolean; error?: string; path?: string }>;
    };
    recordingWebpAcceptance: {
      stills: EncodedStill[];
      pendingSession(): string | null;
      outputCompleted: boolean;
    };
  }
}
const stills: EncodedStill[] = [];
window.recordingWebpAcceptance = {
  stills,
  pendingSession: () => terminalRecorder.nextStopped()?.sessionId ?? null,
  outputCompleted: false,
};
// Observe Chromium's production canvas encoder without replacing its output or its implementation.
const encode = OffscreenCanvas.prototype.convertToBlob;
OffscreenCanvas.prototype.convertToBlob = async function (options) {
  const blob = await encode.call(this, options);
  if (options?.type === "image/webp") {
    const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    stills.push({
      mimeType: blob.type,
      width: this.width,
      height: this.height,
      bytes: blob.size,
      sha256: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
      ),
    });
  }
  return blob;
};
const platform = { saveFile: window.recordingWebpFixture.saveFile } as IPlatformService;
function Fixture() {
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const term = new Terminal({ cols: 40, rows: 8, allowProposedApi: true });
    term.open(document.getElementById("fixture-terminal")!);
    const entry = createTerminalInstanceEntry({
      sessionId: "row-1262-chromium",
      terminalId: "row-1262-terminal",
      term,
      services: {} as never,
      workspaceKey: "row-1262-isolated",
      cwd: ".",
      label: "Chromium WebP fixture",
      shell: "/bin/zsh",
      shellIntegration: null,
      tracker: {} as never,
      surface: "panel",
    });
    const unregister = terminalInstanceRegistry.register(entry);
    term.write("$ local WebP acceptance\r\n", () => setReady(true));
    return () => {
      unregister();
      term.dispose();
    };
  }, []);
  const produce = async () => {
    setBusy(true);
    try {
      const entry = terminalInstanceRegistry.get("row-1262-chromium")!;
      for (const chunk of await window.recordingWebpFixture.output()) {
        await new Promise((resolve) => setTimeout(resolve, chunk.waitMs));
        for (const tap of entry.dataTaps) tap(chunk.data);
        await new Promise<void>((resolve) => entry.term.write(chunk.data, resolve));
      }
      window.recordingWebpAcceptance.outputCompleted = true;
    } finally {
      setBusy(false);
    }
  };
  return (
    <PlatformProvider platform={platform}>
      <main>
        <h1>Orvlet terminal WebP acceptance</h1>
        <p>Isolated real export components, local shell output, and Chromium encoding.</p>
        <TerminalPanelToolbar
          activeSessionId={ready ? "row-1262-chromium" : null}
          terminalCount={1}
          split={false}
          onToggleSplit={() => {}}
          broadcast={false}
          onToggleBroadcast={() => {}}
          onOpenWorkflows={() => {}}
          onOpenClips={() => {}}
          onOpenOverview={() => {}}
        />
        <button type="button" disabled={!ready || busy} onClick={() => void produce()}>
          Produce local terminal output
        </button>
        <div id="fixture-terminal" />
        <TerminalPanelDialogs
          dialog={null}
          onClose={() => {}}
          workspacePath={undefined}
          workspaceKey="row-1262-isolated"
          activeSessionId="row-1262-chromium"
        />
      </main>
    </PlatformProvider>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
