// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Test harness for the LAN member relay (specs/lan-member-relay.md): the real Main controller on
// loopback, a stand-in for the owning window that forwards each relayed request to a real Local Host
// service and returns its answer, and pinned member clients. Everything binds 127.0.0.1.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { TestContext } from "node:test";
import type { LanMemberAnswer, LanMemberRequest, LanRelayFeature, RemoteControlInterfaceOption } from "../packages/shared/src/index.ts";
import { LanRelayController } from "../packages/desktop/src/main/lanRelay/lanRelayController.ts";
import { lanRelayAssets } from "../packages/desktop/src/main/lanRelay/lanRelayWebAssets.ts";
import { parseCollabInvitation, PeerHttpError, pinnedRequest, type CollabInvitation } from "../packages/desktop/src/main/collab/collabPeerClient.ts";
import { createRemoteControlCertificate, type RemoteControlCertificate } from "../packages/desktop/src/main/remoteControl/remoteControlCertificate.ts";

export const WINDOW = 7;
const LOOPBACK_ONLY: RemoteControlInterfaceOption[] = [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }];

let certificates: Promise<[RemoteControlCertificate, RemoteControlCertificate]> | null = null;
export const testCertificates = () =>
  (certificates ??= Promise.all([createRemoteControlCertificate("127.0.0.1"), createRemoteControlCertificate("127.0.0.1")]));

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** A member device: the pinned invitation and its token. */
export class RelayClient {
  token: string | null = null;
  ref = "";
  name = "";
  constructor(readonly invitation: CollabInvitation) {}
  async join() {
    const result = await pinnedRequest(this.invitation, { method: "POST", path: "join", body: { code: this.invitation.code } });
    this.token = String(result.token);
    this.ref = String((result.member as { ref: string }).ref);
    this.name = String((result.member as { name: string }).name);
    return result;
  }
  get(path: string, signal?: AbortSignal) {
    return pinnedRequest(this.invitation, { method: "GET", path, token: this.token, timeoutMs: 40_000, ...(signal ? { signal } : {}) });
  }
  post(path: string, body: unknown) {
    return pinnedRequest(this.invitation, { method: "POST", path, token: this.token, body, timeoutMs: 40_000 });
  }
  async status(run: () => Promise<unknown>): Promise<number> {
    try {
      await run();
      return 200;
    } catch (error) {
      if (error instanceof PeerHttpError) return error.status;
      throw error;
    }
  }
}

/**
 * One feature's relay: the controller on loopback and a window stand-in that hands every relayed
 * request to `handle` (the Local Host service) and resolves Main with its answer, as the real
 * renderer host does.
 */
export async function startRelay(t: TestContext, feature: LanRelayFeature, handle: (request: LanMemberRequest) => Promise<LanMemberAnswer>) {
  const [cert] = await testCertificates();
  const port = await freePort();
  const relayed: LanMemberRequest[] = [];
  let controller: LanRelayController;
  controller = new LanRelayController({
    listInterfaces: () => LOOPBACK_ONLY,
    now: () => Date.now(),
    logger: { info: () => {}, warn: () => {} },
    onStateChanged: () => {},
    assets: lanRelayAssets,
    createCertificate: async () => cert,
    sendRequest: (_windowId, request) => {
      const forwarded: LanMemberRequest = {
        memberRef: request.memberRef,
        memberName: request.memberName,
        route: request.route,
        method: request.method,
        query: request.query,
        ...(request.body !== undefined ? { body: request.body } : {}),
      };
      relayed.push(forwarded);
      void handle(forwarded).then(
        (answer) => controller.resolve(WINDOW, { requestId: request.requestId, status: answer.status, body: answer.body, ...(answer.notify ? { notify: answer.notify } : {}), ...(answer.revoke ? { revoke: answer.revoke } : {}) }),
        (error: unknown) => controller.resolve(WINDOW, { requestId: request.requestId, status: 500, body: { error: String(error) } }),
      );
      return true;
    },
  });
  t.after(() => controller.shutdown());
  const state = await controller.start(WINDOW, { feature, address: "127.0.0.1", port });
  assert.equal(state.error, null, state.error ?? "");
  const invite = async (ref: string, label: string): Promise<CollabInvitation> => {
    const { invitation } = await controller.issueCode(WINDOW, { feature, ref, label });
    const parsed = parseCollabInvitation(invitation ?? "");
    assert.ok(parsed.ok, "the window gets a pinned invitation");
    return parsed.invitation;
  };
  return { controller, relayed, invite, port };
}
