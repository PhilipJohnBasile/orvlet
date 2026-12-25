// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/enginePowerSlotLimitRow1217.test.tsx
// Row 1217: the Engine page's observed power line names the decode slot limit and the battery
// discharge rate when the native policy reports them, and says nothing extra when it does not.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { IServiceAccessor, ISettingService } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { orvletEnginePowerSchema, type OrvletEnginePower } from "@orvlet/shared/orvlet-engine";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { EnginePowerMode } from "../src/settings/local-models/EnginePowerMode.js";

function markup(power: OrvletEnginePower) {
  const settingService = { get: async () => ({}), update: async () => {} } as unknown as ISettingService;
  const services = { settingService, broadcastService: { send: async () => {} } } as unknown as IServiceAccessor;
  const platform = {} as IPlatformService;
  return renderToStaticMarkup(
    createElement(ServiceProvider, { services },
      createElement(PlatformProvider, { platform }, createElement(EnginePowerMode, { power, running: true, readOnly: true }))),
  );
}

test("a drained battery shows the slot limit, the reason and the discharge rate", () => {
  const power = orvletEnginePowerSchema.parse({
    mode: "balanced", dutyCycle: 1, backgroundPaused: true, decodeSlotLimit: 1, reasons: ["battery", "battery-drain"],
    conditions: { thermalState: 0, lowPowerMode: false, powerSource: "battery", batteryDischargeWatts: 50 },
  });
  const html = markup(power);
  assert.match(html, /not throttling \(on battery\)/);
  assert.match(html, /data-testid="engine-power-warning"[^>]*>.*?High battery drain/);
  assert.match(html, /batched decode limited to 1 request at a time/);
  assert.match(html, /battery discharging at about 50 W/);
});

test("a two-slot limit is plural and an engine without the new fields renders as before", () => {
  const limited = markup(orvletEnginePowerSchema.parse({
    mode: "balanced", dutyCycle: 0.75, backgroundPaused: true, decodeSlotLimit: 2, reasons: ["thermal-serious"],
    conditions: { thermalState: 2, lowPowerMode: false, powerSource: "ac" },
  }));
  assert.match(limited, /decode at 75%/);
  assert.match(limited, /batched decode limited to 2 requests at a time/);
  assert.doesNotMatch(limited, /discharging/);
  const plain = markup(orvletEnginePowerSchema.parse({
    mode: "performance", dutyCycle: 1, backgroundPaused: false, reasons: [],
    conditions: { thermalState: 0, lowPowerMode: false, powerSource: "ac" },
  }));
  assert.doesNotMatch(plain, /batched decode|discharging/);
  assert.match(plain, /Observed: Performance · not throttling/);
});
