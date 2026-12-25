// Run with: ORVLET_TEST_SSHD=1 ORVLET_TEST_REMOTE_RELEASE=<dir of this build's remote asset release> \
//   pnpm exec tsx --test tests/herd-ssh-two-hosts.test.ts
// Row 1439 acceptance (specs/herd.md, "Remote hosts"), service level: two real OpenSSH servers each run
// the deployed remote Host with a terminal agent. Both endpoints' IHerdPaneService are followed and kept
// apart by endpoint key even though workspace paths and terminal IDs are equal. Read, acknowledge and
// send go to the originating endpoint only; one remote Host is killed while the other keeps answering;
// calls to the lost host reject instead of hanging; the lost host reconnects independently.
// The rendered Agent Manager over the same real endpoints is
// packages/ui/test/agentManagerTerminalAgentsSsh.row1439.test.tsx.
import "./support/herdSshVersion.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletPaneView } from "../packages/services/src/herd/paneContract.ts";
import {
  connectHerdSshEndpoint,
  createHerdSshEndpoint,
  herdSshEnabled,
  killHerdSshRemoteHost,
  startHerdSshAgent,
  stopHerdSshEndpoint,
  waitFor,
  type HerdSshEndpoint,
} from "./support/herdSshEndpoints.ts";
import { withoutSshAgent } from "./support/unprivilegedSshd.ts";

test("one agent list across two real SSH hosts with independent reconnect", { skip: !herdSshEnabled, timeout: 420_000 }, async () => {
  await withoutSshAgent(async () => {
    const endpoints: HerdSshEndpoint[] = [];
    const views = new Map<string, OrvletPaneView[]>();
    const subscriptions: Array<{ dispose(): void }> = [];
    try {
      endpoints.push(await createHerdSshEndpoint("remote:a"), await createHerdSshEndpoint("remote:b"));
      const [a, b] = endpoints as [HerdSshEndpoint, HerdSshEndpoint];
      const follow = async (endpoint: HerdSshEndpoint) => {
        const service = endpoint.connection!.services.herdPaneService;
        assert.ok(service, "the remote Host registers IHerdPaneService");
        subscriptions.push(service.onDidChangeOrvletPanes((panes) => views.set(endpoint.key, panes)));
        views.set(endpoint.key, await service.watchOrvletPanes());
      };

      await connectHerdSshEndpoint(a);
      await connectHerdSshEndpoint(b);
      const terminalA = await startHerdSshAgent(a, "AGENT_ON_A");
      const terminalB = await startHerdSshAgent(b, "AGENT_ON_B");
      await follow(a);
      await follow(b);

      await waitFor("agents on both hosts", () =>
        ["remote:a", "remote:b"].every((key) => views.get(key)?.some((pane) => pane.agent === "claude")),
      );
      const paneOf = (key: string) => views.get(key)!.find((pane) => pane.agent === "claude")!;
      assert.equal(paneOf("remote:a").terminalId, terminalA);
      assert.equal(paneOf("remote:b").terminalId, terminalB);

      const serviceA = () => a.connection!.services.herdPaneService!;
      const serviceB = () => b.connection!.services.herdPaneService!;
      assert.match(await serviceA().readOrvletPane({ terminalId: terminalA, lines: 20 }), /AGENT_ON_A/u);
      assert.doesNotMatch(await serviceA().readOrvletPane({ terminalId: terminalA, lines: 20 }), /AGENT_ON_B/u);
      assert.match(await serviceB().readOrvletPane({ terminalId: terminalB, lines: 20 }), /AGENT_ON_B/u);
      await serviceB().acknowledgeOrvletPane({ terminalId: terminalB });
      await serviceB().sendOrvletPaneText({ terminalId: terminalB, text: "typed-on-b" });
      await waitFor("text typed on B reaches B only", async () => {
        const [onB, onA] = await Promise.all([
          serviceB().readOrvletPane({ terminalId: terminalB, lines: 20 }),
          serviceA().readOrvletPane({ terminalId: terminalA, lines: 20 }),
        ]);
        return onB.includes("typed-on-b") && !onA.includes("typed-on-b");
      });

      // Host A is lost: its remote Host process is killed. Host B is unaffected.
      const bView = views.get("remote:b");
      await killHerdSshRemoteHost(a);
      await waitFor("host A reported closed", () => a.closed);
      assert.equal(b.closed, false, "host B stays connected");
      assert.match(await serviceB().readOrvletPane({ terminalId: terminalB, lines: 20 }), /AGENT_ON_B/u);
      await assert.rejects(
        () => serviceA().readOrvletPane({ terminalId: terminalA, lines: 5 }),
        /ChannelClient/u,
        "a call to the lost host rejects instead of hanging",
      );
      assert.equal(views.get("remote:b"), bView, "host B's section was not rewritten by A's loss");

      // Independent reconnect of A only.
      a.connection!.dispose();
      views.delete("remote:a");
      await connectHerdSshEndpoint(a);
      const terminalA2 = await startHerdSshAgent(a, "AGENT_ON_A_AGAIN");
      await follow(a);
      await waitFor("agent on reconnected A", () => views.get("remote:a")?.some((pane) => pane.agent === "claude"));
      assert.equal(paneOf("remote:a").terminalId, terminalA2);
      assert.equal(paneOf("remote:b").terminalId, terminalB);
      assert.match(await serviceA().readOrvletPane({ terminalId: terminalA2, lines: 20 }), /AGENT_ON_A_AGAIN/u);
      assert.equal(b.closed, false);
    } finally {
      for (const subscription of subscriptions) subscription.dispose();
      for (const endpoint of endpoints) await stopHerdSshEndpoint(endpoint);
    }
  });
});
