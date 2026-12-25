import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, OrvletEngineMonitorView } from "@orvlet/services";
import {
  DEFAULT_ORVLET_ENGINE_LAN_SETTINGS,
  type AppSettings,
  type IPlatformService,
  type OrvletEngineLanStartRequest,
  type OrvletEngineLanView,
} from "../../packages/shared/src/index.js";
import { PlatformProvider } from "../../packages/ui/src/hooks/usePlatform.js";
import { ServiceProvider } from "../../packages/ui/src/hooks/useServices.js";
import { EngineMonitorTab } from "../../packages/ui/src/settings/model-library/EngineMonitorTab.js";
declare global {
  interface Window {
    monitorFixture: {
      settings(): Promise<AppSettings>;
      read(limit: number): Promise<OrvletEngineMonitorView>;
      reveal(path: string): Promise<void>;
    };
  }
}
// RFC 5737 TEST-NET addresses keep this renderer-only exercise separate from a real listener.
let lanSharing: OrvletEngineLanView = {
  settings: DEFAULT_ORVLET_ENGINE_LAN_SETTINGS,
  hasKey: false,
  interfaces: [{ address: "192.0.2.20", interfaceName: "fixture0", kind: "lan" }],
  status: { enabled: false, advertised: [], clients: [] },
};
const services = {
  settingService: {
    get: window.monitorFixture.settings,
    async update() { throw new Error("This monitor fixture does not exercise settings writes."); },
  },
  providerSettingsService: {
    getOrvletEngineMonitor: window.monitorFixture.read,
    async getOrvletEngineLanSharing() {
      return structuredClone(lanSharing);
    },
    async startOrvletEngineLanSharing(request: OrvletEngineLanStartRequest) {
      lanSharing = {
        ...lanSharing,
        hasKey: true,
        settings: {
          ...lanSharing.settings,
          address: request.address,
          port: request.port,
          advertise: request.advertise,
          advertiseOpenAI: request.advertiseOpenAI,
          ...(request.https === undefined ? {} : { https: request.https }),
        },
        status: {
          enabled: true,
          address: request.address,
          port: request.port,
          preferredPort: request.port,
          scheme: request.https === true ? "https" : "http",
          advertised: request.advertise ? ["_orvlet._tcp"] : [],
          startedAt: Date.now() / 1000,
          clients: [{
            address: "192.0.2.30",
            firstSeen: Date.now() / 1000,
            lastSeen: Date.now() / 1000,
            requests: 1,
            refused: 0,
            active: 0,
          }],
        },
      };
      return structuredClone(lanSharing);
    },
    async stopOrvletEngineLanSharing() {
      lanSharing = { ...lanSharing, status: { enabled: false, advertised: [], clients: [] } };
      return structuredClone(lanSharing);
    },
    getOrvletEngineApiKeys: async () => ({ keys: [], port: { fixed: false, port: 47_840 }, gateway: null }),
  },
} as unknown as IServiceAccessor;
function Fixture() {
  const [active, setActive] = useState(true);
  return <PlatformProvider platform={{} as IPlatformService}><ServiceProvider services={services}><main>
    <h1>Orvlet Engine monitor acceptance</h1>
    <button data-testid="fixture-tab" onClick={() => setActive(!active)}>{active ? "Hide tab" : "Show tab"}</button>
    <EngineMonitorTab active={active} onReveal={(path) => void window.monitorFixture.reveal(path)} />
  </main></ServiceProvider></PlatformProvider>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
