// Settings -> Connectors -> Google Docs and Slides (specs/google-docs-slides-export.md): the consent is
// shown before anything is contacted, Cancel contacts nothing, Continue starts the sign-in once
// (opening the browser through IPlatformService only when the Host did not), the secret field is a
// password input that is cleared after saving, and the connected account is shown with Sign out.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/googleWorkspaceSettings.row1577.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { GoogleWorkspaceConsent, GoogleWorkspaceState, IPlatformService } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { GoogleWorkspaceSettings } from "../src/settings/GoogleWorkspaceSettings.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));
const CLIENT = "1234567890-abcdef.apps.googleusercontent.com";

async function click(container: HTMLElement, testId: string) {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  assert.ok(button, `missing ${testId}`);
  assert.equal(button.disabled, false, `${testId} is enabled`);
  await act(async () => {
    button.click();
    await pause();
    await pause();
  });
}
async function type(container: HTMLElement, testId: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
  assert.ok(input, `missing ${testId}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    await pause();
  });
}

async function render(options: { followed?: boolean; isRemoteWorkspace?: boolean; initial?: Partial<GoogleWorkspaceState> } = {}) {
  const calls: [string, unknown?][] = [];
  const opened: string[] = [];
  let state: GoogleWorkspaceState = { hasClientSecret: false, signedIn: false, signInNeeded: false, signInPending: false, ...options.initial };
  const consent: GoogleWorkspaceConsent = {
    clientId: CLIENT,
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    scopes: [{ scope: "https://www.googleapis.com/auth/drive.file", description: "See and edit only the files Orvlet creates." }],
    redirectDescription: "A one-time page on this Mac receives Google's answer.",
    testSeam: false,
  };
  const googleWorkspaceService = {
    getState: async () => { calls.push(["getState"]); return state; },
    saveClient: async (input: { clientId: string; clientSecret?: string }) => {
      calls.push(["saveClient", input]);
      state = { ...state, clientId: input.clientId, hasClientSecret: state.hasClientSecret || Boolean(input.clientSecret) };
      return state;
    },
    describeSignIn: async () => { calls.push(["describeSignIn"]); return consent; },
    beginSignIn: async (request: { confirmClientId: string }) => {
      calls.push(["beginSignIn", request]);
      state = { ...state, signInPending: true };
      return { authUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=x", followed: options.followed === true };
    },
    cancelSignIn: async () => { calls.push(["cancelSignIn"]); state = { ...state, signInPending: false }; return state; },
    signOut: async () => { calls.push(["signOut"]); state = { ...state, signedIn: false, identity: undefined }; return state; },
  };
  const platform = { openExternal: async (url: string) => { opened.push(url); return { opened: true }; } };
  const services = { googleWorkspaceService } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ServiceProvider services={services}>
        <PlatformProvider platform={platform as unknown as IPlatformService}>
          <OrvletIntlProvider>
            <GoogleWorkspaceSettings isRemoteWorkspace={options.isRemoteWorkspace === true} />
          </OrvletIntlProvider>
        </PlatformProvider>
      </ServiceProvider>,
    );
    await pause();
    await pause();
  });
  return { container, calls, opened, setState: (next: Partial<GoogleWorkspaceState>) => { state = { ...state, ...next }; }, unmount: () => act(async () => root.unmount()) };
}

test("the consent is shown before any sign-in call, Cancel starts nothing, Continue starts one sign-in and opens the browser", async () => {
  const view = await render();
  try {
    const names = () => view.calls.map(([name]) => name);
    assert.deepEqual(names(), ["getState"], "opening the page only reads the status");
    assert.match(view.container.textContent ?? "", /Not connected/u);
    assert.equal(view.container.querySelector<HTMLButtonElement>('[data-testid="settings-google-sign-in"]')?.disabled, true, "no sign-in without a saved client");

    await type(view.container, "settings-google-client-id", CLIENT);
    await type(view.container, "settings-google-client-secret", "super-secret-value");
    assert.equal(view.container.querySelector<HTMLInputElement>('[data-testid="settings-google-client-secret"]')?.type, "password");
    await click(view.container, "settings-google-save");
    assert.deepEqual(view.calls.find(([name]) => name === "saveClient")?.[1], { clientId: CLIENT, clientSecret: "super-secret-value" });
    assert.equal(view.container.querySelector<HTMLInputElement>('[data-testid="settings-google-client-secret"]')?.value, "", "the secret field is cleared after saving");
    assert.equal((view.container.textContent ?? "").includes("super-secret-value"), false);

    await click(view.container, "settings-google-sign-in");
    assert.ok(names().includes("describeSignIn"));
    assert.equal(names().includes("beginSignIn"), false, "the consent alone starts no sign-in");
    const consentText = view.container.querySelector('[data-testid="settings-google-consent"]')?.textContent ?? "";
    assert.match(consentText, /Nothing has been sent to Google yet/u);
    assert.match(consentText, new RegExp(CLIENT.replaceAll(".", "\\."), "u"));
    assert.match(consentText, /drive\.file/u);
    assert.match(consentText, /accounts\.google\.com\/o\/oauth2\/v2\/auth/u);

    await click(view.container, "settings-google-consent-cancel");
    assert.equal(view.container.querySelector('[data-testid="settings-google-consent"]'), null);
    assert.equal(names().includes("beginSignIn"), false, "Cancel started nothing");
    assert.deepEqual(view.opened, []);

    await click(view.container, "settings-google-sign-in");
    await click(view.container, "settings-google-consent-continue");
    assert.deepEqual(view.calls.filter(([name]) => name === "beginSignIn").map(([, arg]) => arg), [{ confirmClientId: CLIENT }]);
    assert.equal(view.opened.length, 1, "the browser opens through the platform service");
    assert.match(view.container.textContent ?? "", /Waiting for the sign-in in your browser/u);
  } finally {
    await view.unmount();
  }
});

test("when the Host already completed the browser step the page does not open a browser", async () => {
  const view = await render({ followed: true, initial: { clientId: CLIENT, hasClientSecret: true } });
  try {
    await click(view.container, "settings-google-sign-in");
    await click(view.container, "settings-google-consent-continue");
    assert.equal(view.calls.filter(([name]) => name === "beginSignIn").length, 1);
    assert.deepEqual(view.opened, []);
  } finally {
    await view.unmount();
  }
});

test("a connected account is shown with its identity and Sign out; a remote workspace cannot start a sign-in", async () => {
  const view = await render({ isRemoteWorkspace: true, initial: { clientId: CLIENT, hasClientSecret: true, signedIn: true, identity: "owner@example.com" } });
  try {
    assert.match(view.container.textContent ?? "", /Connected as owner@example\.com/u);
    assert.equal(view.container.querySelector<HTMLButtonElement>('[data-testid="settings-google-sign-in"]')?.disabled, true);
    await click(view.container, "settings-google-sign-out");
    assert.ok(view.calls.some(([name]) => name === "signOut"));
  } finally {
    await view.unmount();
  }
});

test("composer cancels a pending picker and keeps the file selection empty", async t => {
  const { V4ComposerGoogleFileMenu } = await import("../src/v4/composer/V4ComposerGoogleFileMenu.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  let cancelled = 0;
  const googleWorkspaceService = {
    getState: async () => ({ signedIn: true, filePickPending: !cancelled }),
    cancelFilePick: async () => { cancelled++; return { signedIn: true, filePickPending: false }; },
  };
  await act(async () => root.render(<ServiceProvider services={{ googleWorkspaceService } as never}>
    <OrvletIntlProvider><TooltipProvider><V4ComposerGoogleFileMenu onInsertText={() => assert.fail("unexpected insertion")} /></TooltipProvider></OrvletIntlProvider>
  </ServiceProvider>));
  await click(document.body, "v4-composer-google-file");
  const cancel = Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Cancel picker");
  assert.ok(cancel);
  await act(async () => cancel.click());
  assert.equal(cancelled, 1);
  assert.equal(document.body.contains(cancel), false);
});
