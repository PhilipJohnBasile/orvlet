// SPDX-License-Identifier: Apache-2.0
// specs/ssh-remote-workspaces.md, "Disconnect and quit".
import assert from "node:assert/strict";
import test from "node:test";
import { ProxyChannel } from "@orvlet/rpc";
import { ServiceCollection } from "../src/collection.js";
import { IGitService } from "../src/git/git.js";
import { disposeServiceResourcesAndWait } from "../src/node.js";
import { ITerminalService } from "../src/terminal/terminal.js";

test("closing a remote scope sends no cleanup calls to the keeper", async () => {
  const calls: string[] = [];
  function remote<T extends object>(name: string, implementation: object): T {
    const channel = ProxyChannel.fromService<string>(implementation);
    return ProxyChannel.toService<T>({
      call<R>(command: string, args?: unknown[]) {
        calls.push(`${name}.${command}`);
        return channel.call<R>("stdio", command, args);
      },
      listen: () => assert.fail("No events expected"),
    });
  }
  // The terminal has an async cleanup method. Git supports only synchronous cleanup.
  const scope = new ServiceCollection()
    .register(ITerminalService, remote<ITerminalService>("terminal", { async disposeAllAndWait() {} }))
    .register(IGitService, remote<IGitService>("git", { disposeAll() {} }));
  await disposeServiceResourcesAndWait(scope);
  assert.deepEqual(calls, []);
});

test("shutdown still awaits local prototype methods, falls back to sync cleanup and reports failures", async () => {
  const calls: string[] = [];
  class LocalTerminal {
    async disposeAllAndWait() { await Promise.resolve(); calls.push("terminal"); }
    disposeAll() { assert.fail("Prefer the awaited method"); }
  }
  const scope = new ServiceCollection()
    .register({ channelName: ITerminalService.channelName }, new LocalTerminal())
    .register({ channelName: IGitService.channelName }, { disposeAll() { calls.push("git"); } });
  await disposeServiceResourcesAndWait(scope);
  assert.deepEqual(calls, ["terminal", "git"]);
  const failure = new Error("Local cleanup failed");
  const broken = new ServiceCollection().register({ channelName: ITerminalService.channelName }, {
    async disposeAllAndWait() { throw failure; },
  });
  await assert.rejects(disposeServiceResourcesAndWait(broken), failure);
});
