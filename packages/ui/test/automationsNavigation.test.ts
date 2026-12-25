import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import {
  addAutomationsOpenListener,
  consumePendingAutomationCreate,
  consumePendingAutomationsOpen,
  requestAutomationsOpen,
} from "../src/lib/automationsNavigation.js";

test("creation requested before mount survives navigation and is consumed once by the form", () => {
  requestAutomationsOpen({ create: true });
  assert.equal(consumePendingAutomationsOpen(), true);
  assert.equal(consumePendingAutomationsOpen(), false);
  assert.equal(consumePendingAutomationCreate(), true);
  assert.equal(consumePendingAutomationCreate(), false);
});

test("ordinary navigation does not request creation and supersedes a pending create request", () => {
  requestAutomationsOpen({ create: true });
  requestAutomationsOpen();
  assert.equal(consumePendingAutomationsOpen(), true);
  assert.equal(consumePendingAutomationCreate(), false);
});

test("mounted navigation and form owners receive the same event without consuming one another's intent", () => {
  const observations: boolean[] = [];
  const removeNavigation = addAutomationsOpenListener(() =>
    observations.push(consumePendingAutomationsOpen()),
  );
  const removeForm = addAutomationsOpenListener(() =>
    observations.push(consumePendingAutomationCreate()),
  );
  try {
    requestAutomationsOpen({ create: true });
    assert.deepEqual(observations, [true, true]);
    assert.equal(consumePendingAutomationsOpen(), false);
    assert.equal(consumePendingAutomationCreate(), false);
    requestAutomationsOpen();
    assert.deepEqual(observations, [true, true, true, false]);
  } finally {
    removeNavigation();
    removeForm();
  }
  requestAutomationsOpen({ create: true });
  assert.deepEqual(observations, [true, true, true, false], "disposed owners receive no event");
  assert.equal(consumePendingAutomationsOpen(), true);
  assert.equal(consumePendingAutomationCreate(), true);
});
