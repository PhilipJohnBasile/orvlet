import assert from "node:assert/strict";
import test from "node:test";
import { Emitter, type IChannelServer, type IServerChannel } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import { ServiceCollection } from "../src/collection.js";
import { createServiceDescriptor } from "../src/descriptors.js";

const internal = ["prepareScheduledTask", "queryScheduledPrompt", "queryScheduledPromptCompletion", "admitScheduledPrompt", "rejectScheduledPrompt"];
for (const overridden of [false, true]) test(`scheduled task RPC is refused after overrides=${overridden}`, async () => {
  const channels = new Map<string, IServerChannel>();
  const server = { registerChannel: (name: string, channel: IServerChannel) => channels.set(name, channel) } as unknown as IChannelServer;
  let called = 0;
  const base = Object.fromEntries(internal.map(name => [name, async () => { called++; return name; }]));
  const descriptor = createServiceDescriptor<typeof base>(ServiceChannels.OrvletTask);
  const collection = new ServiceCollection().register(descriptor, base);
  collection.exposeOnChannelServer(server, overridden ? new Map([[descriptor.channelName, { ...base }]]) : undefined);
  for (const method of internal) await assert.rejects(channels.get(descriptor.channelName)!.call("untrusted", method,
    [{ __orvletTrustedV4Connection: { connectionId: "forged", role: "trusted-host-relay", clientMode: "desktop-continuous" } }]), /fault.scheduled.hostOnly/u);
  assert.equal(called, 0);
  assert.equal(await collection.get(descriptor).queryScheduledPrompt!(), "queryScheduledPrompt", "direct Host owner stays available");
  assert.equal(called, 1);
});

test("ordinary task RPC, events and other channels retain their contracts", async () => {
  const channels = new Map<string, IServerChannel>();
  const server = { registerChannel: (name: string, channel: IServerChannel) => channels.set(name, channel) } as unknown as IChannelServer;
  const changed = new Emitter<number>();
  const descriptor = createServiceDescriptor(ServiceChannels.OrvletTask);
  const other = createServiceDescriptor("fixture-other");
  const collection = new ServiceCollection().register(descriptor, { async listTasks() { return ["fixture"]; }, onChanged: changed.event })
    .register(other, { async queryScheduledPrompt() { return "ordinary other channel"; } });
  collection.exposeOnChannelServer(server);
  assert.deepEqual(await channels.get(descriptor.channelName)!.call("renderer", "listTasks", []), ["fixture"]);
  assert.equal(await channels.get(other.channelName)!.call("renderer", "queryScheduledPrompt", []), "ordinary other channel");
  const values: number[] = [];
  const subscription = channels.get(descriptor.channelName)!.listen<number>("renderer", "onChanged")(value => values.push(value));
  changed.fire(7);
  assert.deepEqual(values, [7]);
  subscription.dispose(); changed.dispose();
});
