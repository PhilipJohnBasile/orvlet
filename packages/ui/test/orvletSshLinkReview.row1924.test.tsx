import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseOrvletShareLink } from "@orvlet/shared";
import { Dialog, DialogContent } from "../src/components/ui/dialog.js";
import { SshLinkReview } from "../src/sharing/OrvletSshLinkReview.js";
import { addOpenSshLinkListener, type OpenSshLinkRequest } from "../src/lib/sshLinkEvents.js";

const URL_TEXT = "orvlet://ssh/open?host=dev.example.com&user=me&port=2222&folder=/srv/app&prompt=Fix%20the%20build";

async function mount(onClose: () => void) {
  const parsed = parseOrvletShareLink(URL_TEXT);
  assert.ok(parsed.ok && parsed.link.kind === "ssh");
  const host = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <Dialog open>
        <DialogContent>{parsed.ok && parsed.link.kind === "ssh" ? <SshLinkReview link={parsed.link} url={URL_TEXT} onClose={onClose} /> : null}</DialogContent>
      </Dialog>,
    );
  });
  return { root };
}

const byTestId = (id: string) => testDom.window.document.querySelector(`[data-testid="${id}"]`);

test("the sheet shows every field and Connect raises exactly one request", async () => {
  const requests: OpenSshLinkRequest[] = [];
  const stop = addOpenSshLinkListener((request) => requests.push(request));
  let closed = 0;
  const { root } = await mount(() => (closed += 1));
  assert.equal(byTestId("orvlet-link-ssh-host")?.textContent?.includes("dev.example.com"), true);
  assert.equal(byTestId("orvlet-link-ssh-user")?.textContent?.includes("me"), true);
  assert.equal(byTestId("orvlet-link-ssh-port")?.textContent?.includes("2222"), true);
  assert.equal(byTestId("orvlet-link-ssh-folder")?.textContent?.includes("/srv/app"), true);
  assert.equal(byTestId("orvlet-link-ssh-prompt")?.textContent, "Fix the build");
  assert.deepEqual(requests, []);
  await act(async () => (byTestId("orvlet-link-ssh-connect") as HTMLElement).click());
  assert.deepEqual(requests, [{ host: "dev.example.com", username: "me", port: 2222, folder: "/srv/app", prompt: "Fix the build" }]);
  assert.equal(closed, 1);
  stop();
  await act(async () => root.unmount());
});

test("Cancel raises no request", async () => {
  const requests: OpenSshLinkRequest[] = [];
  const stop = addOpenSshLinkListener((request) => requests.push(request));
  let closed = 0;
  const { root } = await mount(() => (closed += 1));
  const cancel = [...testDom.window.document.querySelectorAll("button")].find((button) => button.textContent === "Cancel");
  assert.ok(cancel);
  await act(async () => cancel.click());
  assert.deepEqual(requests, []);
  assert.equal(closed, 1);
  stop();
  await act(async () => root.unmount());
});

test("the connection form hook fills host, user and port from the link prefill and nothing else", async () => {
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { useRemoteConnectionForm } = await import("../src/hooks/useRemoteConnectionForm.js");
  type Form = ReturnType<typeof useRemoteConnectionForm>;
  let latest: Form | null = null;
  const platform = { listSshConfigAliases: async () => [], getRemoteConnectionOptions: async () => ({}) } as never;
  function Probe({ prefill }: { prefill: { host: string; username?: string; port?: number } }) {
    latest = useRemoteConnectionForm({ open: true, sshPrefill: prefill });
    return null;
  }
  const host = testDom.window.document.createElement("div");
  const root = createRoot(host);
  const prefill = { host: "dev.example.com", username: "me", port: 2222 };
  await act(async () => {
    root.render(<PlatformProvider platform={platform}><Probe prefill={prefill} /></PlatformProvider>);
  });
  const form = latest as Form | null;
  assert.ok(form);
  assert.deepEqual([form.kind, form.host, form.port, form.username, form.password, form.privateKeyPath], ["ssh", "dev.example.com", "2222", "me", "", ""]);
  await act(async () => root.unmount());
});
