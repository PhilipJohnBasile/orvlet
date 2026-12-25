// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Regression (Dec 11 live probe): the real app's renderer accessor must expose the council channel proxy so the
// workspace header council slot mounts.
import assert from "node:assert/strict";
import test from "node:test";
import { RemoteServiceAccess, resolveCouncilChannelServiceFromAccessor } from "../src/index.js";
import { ICouncilChannelService } from "@orvlet/services/council-channel";

test("RemoteServiceAccess exposes a council channel proxy resolvable by the header slot hook", () => {
  const requested: string[] = [];
  const channelClient = {
    getChannel(name: string) {
      requested.push(name);
      return { call: async () => undefined, listen: () => () => undefined };
    },
  };
  const access = new RemoteServiceAccess(channelClient as never);
  assert.ok(requested.includes(ICouncilChannelService.channelName));
  const resolved = resolveCouncilChannelServiceFromAccessor(access);
  assert.ok(resolved, "council channel service must resolve from RemoteServiceAccess");
  assert.equal(typeof resolved.getWorkspaceSnapshot, "function");
});
