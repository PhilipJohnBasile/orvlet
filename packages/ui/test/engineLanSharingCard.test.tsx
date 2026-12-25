import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import {
  DEFAULT_ORVLET_ENGINE_LAN_SETTINGS,
  type OrvletEngineLanStartRequest,
  type OrvletEngineLanView,
} from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { EngineLanSharingCard } from "../src/settings/model-library/EngineLanSharingCard.js";

const off: OrvletEngineLanView = {
  settings: DEFAULT_ORVLET_ENGINE_LAN_SETTINGS,
  hasKey: false,
  namedKeys: [],
  interfaces: [{ address: "192.168.1.20", interfaceName: "en0", kind: "lan" }],
  status: { enabled: false, advertised: [], clients: [] },
};

test("LAN sharing card renders with a local interface and routes explicit start and stop actions", async () => {
  const calls: Array<{ action: "read" | "start" | "stop"; request?: OrvletEngineLanStartRequest }> = [];
  let current = off;
  const services = {
    providerSettingsService: {
      async getOrvletEngineLanSharing() {
        calls.push({ action: "read" });
        return structuredClone(current);
      },
      async startOrvletEngineLanSharing(request: OrvletEngineLanStartRequest) {
        calls.push({ action: "start", request });
        current = {
          ...off,
          hasKey: true,
          settings: { ...off.settings, address: request.address, port: request.port },
          status: {
            enabled: true,
            address: request.address,
            port: request.port,
            preferredPort: request.port,
            scheme: "http",
            advertised: request.advertise ? ["_orvlet._tcp"] : [],
            clients: [
              {
                address: "192.168.1.30",
                firstSeen: 1_790_000_000,
                lastSeen: 1_790_000_001,
                requests: 2,
                refused: 1,
                active: 0,
              },
            ],
          },
        };
        return structuredClone(current);
      },
      async stopOrvletEngineLanSharing() {
        calls.push({ action: "stop" });
        current = structuredClone(off);
        return structuredClone(current);
      },
    },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const switchControl = () => container.querySelector<HTMLButtonElement>('[data-testid="engine-lan-sharing-switch"]');

  try {
    await act(async () => root.render(
      <ServiceProvider services={services}>
        <EngineLanSharingCard active visible />
      </ServiceProvider>,
    ));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));

    const control = switchControl();
    assert.ok(control, "the Settings card and its sharing switch render");
    assert.equal(control.getAttribute("role"), "switch");
    assert.equal(control.getAttribute("aria-checked"), "false");
    assert.equal(control.disabled, false, "the selected local interface makes sharing available");
    assert.match(container.textContent ?? "", /macOS may ask to allow Orvlet on the local network/u);

    await act(async () => control.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    assert.deepEqual(calls.map(({ action }) => action), ["read", "start"]);
    assert.deepEqual(calls[1]?.request, {
      address: "192.168.1.20",
      port: 47_832,
      advertise: true,
      advertiseOpenAI: false,
      https: false,
    });
    assert.equal(switchControl()?.getAttribute("aria-checked"), "true");
    assert.match(container.textContent ?? "", /http:\/\/192\.168\.1\.20:47832\/v1/u);
    assert.match(container.textContent ?? "", /192\.168\.1\.30/u);
    assert.match(container.textContent ?? "", /Advertised with Bonjour as _orvlet\._tcp/u);

    const stop = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Stop sharing"));
    assert.ok(stop, "a running share can be stopped from the card");
    await act(async () => stop.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    assert.deepEqual(calls.map(({ action }) => action), ["read", "start", "stop"]);
    assert.equal(switchControl()?.getAttribute("aria-checked"), "false");
  } finally {
    await act(async () => root.unmount());
  }
});

test("named LAN keys are listed by name, prefix and scope, added with a chosen scope, and revoked on their own", async () => {
  const view: OrvletEngineLanView = {
    ...off,
    hasKey: true,
    namedKeys: [{ name: "lounge iPad", prefix: "orvlet-lan-0123abcd", scopes: ["models:read"] }],
  };
  const calls: Array<{ action: "add" | "revoke"; detail: unknown }> = [];
  const services = {
    providerSettingsService: {
      async getOrvletEngineLanSharing() {
        return structuredClone(view);
      },
      async addOrvletEngineLanNamedKey(create: { name: string; scopes: readonly string[] }) {
        calls.push({ action: "add", detail: create });
        return {
          view: { ...view, namedKeys: [...view.namedKeys, { name: create.name, prefix: "orvlet-lan-9876fedc", scopes: create.scopes }] },
          key: `orvlet-lan-9876fedc${"0".repeat(56)}`,
        };
      },
      async revokeOrvletEngineLanNamedKey(name: string) {
        calls.push({ action: "revoke", detail: name });
        return { ...view, namedKeys: view.namedKeys.filter((entry) => entry.name !== name) };
      },
    },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <ServiceProvider services={services}>
        <EngineLanSharingCard active visible />
      </ServiceProvider>,
    ));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    assert.match(container.textContent ?? "", /lounge iPad/u, "a named key is listed by name");
    assert.match(container.textContent ?? "", /orvlet-lan-0123abcd…/u, "by prefix");
    assert.match(container.textContent ?? "", /models:read/u, "and by scope");

    const revoke = container.querySelector<HTMLButtonElement>('[data-testid="engine-lan-named-key-revoke"]');
    assert.ok(revoke, "each named key can be revoked on its own");
    await act(async () => revoke.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    assert.deepEqual(calls, [{ action: "revoke", detail: "lounge iPad" }]);

    const name = container.querySelector<HTMLInputElement>('[data-testid="engine-lan-named-key-name"]');
    assert.ok(name, "the add form has a name field");
    const nameSetter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      nameSetter?.call(name, "reading room");
      name.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    const models = container.querySelector<HTMLElement>('[data-testid="engine-lan-named-key-scope-models:read"]');
    assert.ok(models, "each scope has its own switch");
    await act(async () => models.click());
    const inference = container.querySelector<HTMLElement>('[data-testid="engine-lan-named-key-scope-inference"]');
    assert.ok(inference);
    await act(async () => inference.click());
    const add = container.querySelector<HTMLButtonElement>('[data-testid="engine-lan-named-key-add"]');
    assert.ok(add);
    await act(async () => add.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    assert.deepEqual(calls[1], { action: "add", detail: { name: "reading room", scopes: ["models:read"] } });
    assert.match(container.textContent ?? "", /Key reading room was made/u, "the new key's text is shown once");
    assert.match(container.textContent ?? "", /orvlet-lan-9876fedc0{10}/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("LAN sharing card tells the user, when HTTPS is chosen, that devices must arrive on the network that owns the address", async () => {
  const services = {
    providerSettingsService: {
      async getOrvletEngineLanSharing() {
        return structuredClone(off);
      },
    },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const interfaceLimit =
    /Devices must reach this Mac on the network that owns this address; a virtual machine or Internet Sharing client on this Mac should use the address of its own network\./u;
  try {
    await act(async () => root.render(
      <ServiceProvider services={services}>
        <EngineLanSharingCard active visible />
      </ServiceProvider>,
    ));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    assert.match(container.textContent ?? "", /Traffic is not encrypted/u, "HTTP is the default and says it is unencrypted");
    assert.doesNotMatch(container.textContent ?? "", interfaceLimit, "the HTTPS interface limit is not shown for HTTP");

    const httpsControl = container.querySelector<HTMLElement>('[data-testid="engine-lan-sharing-https"]');
    assert.ok(httpsControl, "the HTTPS choice renders");
    await act(async () => httpsControl.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    assert.match(container.textContent ?? "", /Traffic is encrypted with a certificate this Mac made for itself/u);
    assert.match(container.textContent ?? "", interfaceLimit, "the HTTPS note states the interface limit (specs/orvlet-engine-lan-sharing.md)");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a running share whose Bonjour registration macOS denied says so and stops claiming it is advertised", async () => {
  const denied: OrvletEngineLanView = {
    ...off,
    hasKey: true,
    settings: { ...off.settings, address: "192.168.1.20" },
    status: {
      enabled: true,
      address: "192.168.1.20",
      port: 47_832,
      preferredPort: 47_832,
      scheme: "http",
      advertised: [],
      advertiseErrors: [{ type: "_orvlet._tcp", code: -65_570 }],
      clients: [],
    },
  };
  const services = {
    providerSettingsService: { getOrvletEngineLanSharing: async () => structuredClone(denied) },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <ServiceProvider services={services}>
        <EngineLanSharingCard active visible={false} />
      </ServiceProvider>,
    ));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    const note = container.querySelector('[data-testid="engine-lan-sharing-advertise-error"]');
    assert.ok(note, "the registration failure is shown");
    assert.equal(note.getAttribute("role"), "alert");
    assert.match(note.textContent ?? "", /macOS has not allowed Orvlet on the local network/u);
    assert.match(note.textContent ?? "", /System Settings → Privacy & Security → Local Network/u);
    assert.doesNotMatch(container.textContent ?? "", /Advertised with Bonjour as/u);
    assert.match(container.textContent ?? "", /http:\/\/192\.168\.1\.20:47832\/v1/u, "the address and port still work");
  } finally {
    await act(async () => root.unmount());
  }
});
