// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildUpdateEverythingItems,
  summarizeUpdateEverything,
} from "../src/updates/updateEverythingModel.js";

test("UpdateEverythingModel faithfully maps available, unavailable, error, and up-to-date states", () => {
  const available = buildUpdateEverythingItems({
    appVersion: "2026.12.7.1",
    appStatus: "available",
    appAvailableVersion: "2026.12.8.1",
    appDetail: "Version 2026.12.8.1 ready to download and verify",
    engineRunning: false,
    plugins: [],
    pluginsChecked: false,
    cliInstalled: false,
  });
  const appAvail = available.find((item) => item.id === "orvlet-app")!;
  assert.equal(appAvail.status, "available");
  assert.equal(appAvail.availableVersion, "2026.12.8.1");
  assert.equal(summarizeUpdateEverything(available).pendingCount, 1);
  assert.equal(summarizeUpdateEverything(available).hasUpdates, true);
  assert.equal(available.find((item) => item.id === "plugins-none")?.status, "unavailable");
  assert.equal(available.find((item) => item.id === "orvlet-cli")?.status, "unavailable");

  const unavailable = buildUpdateEverythingItems({
    appVersion: "2026.12.7.1",
    appStatus: "unavailable",
    appDetail: "Update checks are not available in this build because it has no release signing key.",
    engineRunning: false,
    plugins: [],
    cliInstalled: true,
  });
  const appUnavail = unavailable.find((item) => item.id === "orvlet-app")!;
  assert.equal(appUnavail.status, "unavailable");
  assert.match(appUnavail.detail ?? "", /no release signing key/u);
  assert.equal(summarizeUpdateEverything(unavailable).pendingCount, 0);
  assert.match(summarizeUpdateEverything(unavailable).summaryLabel, /not available/u);

  const failed = buildUpdateEverythingItems({
    appVersion: "2026.12.7.1",
    appStatus: "error",
    appDetail: "The release feed signature is not valid. Nothing was trusted.",
    engineRunning: true,
    plugins: [],
    cliInstalled: true,
  });
  const appErr = failed.find((item) => item.id === "orvlet-app")!;
  assert.equal(appErr.status, "error");
  assert.match(appErr.detail ?? "", /signature is not valid/u);
  assert.equal(summarizeUpdateEverything(failed).errorCount, 1);
  assert.equal(summarizeUpdateEverything(failed).summaryLabel, "Update check failed");

  const upToDate = buildUpdateEverythingItems({
    appVersion: "2026.12.7.1",
    appStatus: "up-to-date",
    engineRunning: true,
    plugins: [],
    cliInstalled: true,
  });
  assert.equal(upToDate.find((item) => item.id === "orvlet-app")?.status, "up-to-date");
  assert.equal(summarizeUpdateEverything(upToDate).errorCount, 0);
  assert.equal(summarizeUpdateEverything(upToDate).pendingCount, 0);
  assert.equal(summarizeUpdateEverything(upToDate).summaryLabel, "Everything is up to date");

  const downloaded = upToDate.map((item) =>
    item.id === "orvlet-app" ? { ...item, status: "downloaded" as const } : item,
  );
  assert.match(summarizeUpdateEverything(downloaded).summaryLabel, /ready to open or install/u);

  const checking = buildUpdateEverythingItems({
    appVersion: "2026.12.7.1",
    appStatus: "checking",
    engineRunning: false,
    plugins: [],
    pluginsChecked: false,
    cliInstalled: false,
  });
  assert.equal(checking.find((item) => item.id === "orvlet-app")?.status, "checking");
  assert.match(checking.find((item) => item.id === "orvlet-app")?.detail ?? "", /Checking/u);
  assert.equal(summarizeUpdateEverything(checking).summaryLabel, "Checking for updates…");
});
