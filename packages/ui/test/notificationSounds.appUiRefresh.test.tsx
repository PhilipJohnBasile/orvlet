// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/notificationSounds.appUiRefresh.test.tsx
// specs/app-ui-refresh-2026-10.md §12 (ledger row 1843, extends the notification sound of row 1018):
// per-event sound choices (Default, Classic, None, system sounds, imported files), the rules that
// route them, the bundled players and the Settings picker.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  normalizeNotificationPreferences,
  notificationPreferencesPatchSchema,
  resolveAttentionDelivery,
  resolveNotificationSoundChoice,
  seedNotificationPreferencesFromLegacy,
} from "@orvlet/shared/notification-preferences";
import {
  isNotificationSoundChoice,
  parseTaskNotificationSoundMessage,
  planNotificationSound,
  notificationSoundRequestSchema,
  type NotificationSoundResponse,
} from "@orvlet/shared/notification-sounds";
import type { IPlatformService } from "@orvlet/shared";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(mp3|wav|png|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const FILE = "file:0a1b2c3d-0a1b-4c3d-8a1b-0a1b2c3d4e5f.wav";

test("a choice is a bundled sound, None, a system sound name or a generated file id, and nothing else", () => {
  for (const valid of ["default", "classic", "none", "system:Glass", "system:Basso 2", FILE]) {
    assert.equal(isNotificationSoundChoice(valid), true, valid);
  }
  for (const invalid of ["", "loud", "system:", "system:../etc/passwd", "system:a/b", "file:ding.wav", "file:../x.wav", "file:0a1b2c3d-0a1b-4c3d-8a1b-0a1b2c3d4e5f.exe", 3, null]) {
    assert.equal(isNotificationSoundChoice(invalid), false, String(invalid));
  }
  assert.deepEqual(planNotificationSound("classic"), { kind: "bundled", sound: "classic" });
  assert.deepEqual(planNotificationSound("none"), { kind: "none" });
  assert.deepEqual(planNotificationSound("system:Glass"), { kind: "system", name: "Glass" });
  assert.deepEqual(planNotificationSound(FILE as never), { kind: "file", fileName: FILE.slice(5) });
});

test("each event keeps its own choice; invalid stored values read as Default and never reset the rest", () => {
  const prefs = normalizeNotificationPreferences({
    levels: { taskFinished: "always" },
    sounds: { error: false },
    soundChoices: { taskFinished: "classic", approvalNeeded: "none", question: "system:Glass", error: "../../x" },
  });
  assert.deepEqual(prefs.soundChoices, { taskFinished: "classic", approvalNeeded: "none", question: "system:Glass", error: "default" });
  assert.equal(prefs.levels.taskFinished, "always");
  assert.equal(prefs.sounds.error, false);
  // An older build's settings, written before the field existed, read as Default for every event.
  const legacy = normalizeNotificationPreferences({ levels: { question: "never" } });
  assert.deepEqual(legacy.soundChoices, DEFAULT_NOTIFICATION_PREFERENCES.soundChoices);
  assert.deepEqual(seedNotificationPreferencesFromLegacy({ legacySoundEnabled: false }).soundChoices, DEFAULT_NOTIFICATION_PREFERENCES.soundChoices);
});

test("the settings patch accepts valid choices, tolerates their absence and refuses bad ones", () => {
  const base = { ...DEFAULT_NOTIFICATION_PREFERENCES };
  assert.equal(notificationPreferencesPatchSchema.safeParse(base).success, true);
  const { soundChoices: _omitted, ...withoutChoices } = base;
  assert.equal(notificationPreferencesPatchSchema.safeParse(withoutChoices).success, true);
  assert.equal(
    notificationPreferencesPatchSchema.safeParse({ ...base, soundChoices: { ...base.soundChoices, question: "system:Glass" } }).success,
    true,
  );
  assert.equal(
    notificationPreferencesPatchSchema.safeParse({ ...base, soundChoices: { ...base.soundChoices, question: "/etc/passwd" } }).success,
    false,
  );
});

test("None silences an event's sound but still shows its notification; other events are unaffected", () => {
  const prefs = normalizeNotificationPreferences({
    soundChoices: { taskFinished: "none", approvalNeeded: "classic", question: "default", error: "system:Glass" },
  });
  const finished = resolveAttentionDelivery(prefs, "taskFinished", false);
  assert.deepEqual({ show: finished.show, sound: finished.sound }, { show: true, sound: false });
  assert.equal(resolveAttentionDelivery(prefs, "approvalNeeded", false).sound, true);
  assert.equal(resolveAttentionDelivery(prefs, "question", false).sound, true);
  assert.equal(resolveAttentionDelivery(prefs, "error", false).sound, true);
  assert.equal(resolveNotificationSoundChoice(prefs, "approvalNeeded"), "classic");
  assert.equal(resolveNotificationSoundChoice(prefs, "error"), "system:Glass");
  assert.equal(resolveNotificationSoundChoice(prefs, null), "default");
});

test("the relay message names a bundled sound and anything else plays Default", () => {
  assert.equal(parseTaskNotificationSoundMessage("orvlet:task-notification-sound"), "default");
  assert.equal(parseTaskNotificationSoundMessage({ channel: "orvlet:task-notification-sound", sound: "classic" }), "classic");
  assert.equal(parseTaskNotificationSoundMessage({ channel: "orvlet:task-notification-sound", sound: "../x" }), "default");
  assert.equal(parseTaskNotificationSoundMessage({ channel: "other", sound: "classic" }), null);
  assert.equal(parseTaskNotificationSoundMessage("hello"), null);
  assert.equal(parseTaskNotificationSoundMessage(undefined), null);
});

test("sound requests are validated: a path is only ever the file the user picked", () => {
  assert.equal(notificationSoundRequestSchema.safeParse({ op: "list" }).success, true);
  assert.equal(notificationSoundRequestSchema.safeParse({ op: "import", path: "/Users/me/ding.wav" }).success, true);
  assert.equal(notificationSoundRequestSchema.safeParse({ op: "preview", choice: "system:Glass" }).success, true);
  assert.equal(notificationSoundRequestSchema.safeParse({ op: "preview", choice: "/Users/me/ding.wav" }).success, false);
  assert.equal(notificationSoundRequestSchema.safeParse({ op: "list", extra: 1 }).success, false);
  assert.equal(notificationSoundRequestSchema.safeParse({ op: "import" }).success, false);
});

class RecordingAudio {
  static instances: RecordingAudio[] = [];
  preload = "";
  currentTime = 0;
  plays = 0;
  constructor(readonly src: string) {
    RecordingAudio.instances.push(this);
  }
  pause() {}
  async play() {
    this.plays += 1;
  }
}

test("each bundled sound has its own player, Classic included, and a preview works while notifications are off", async () => {
  const globals = { Audio: RecordingAudio, localStorage: testDom.window.localStorage };
  const prior = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  try {
    const { playTaskNotificationSound, previewBundledNotificationSound } = await import("../src/lib/taskNotificationSound.ts");
    const { persistTaskNotificationEnabled } = await import("../src/lib/taskNotificationPreferences.ts");
    await playTaskNotificationSound("classic");
    await playTaskNotificationSound("default");
    await playTaskNotificationSound("classic");
    assert.equal(RecordingAudio.instances.length, 2, "one element per bundled sound");
    const classic = RecordingAudio.instances.find((audio) => /classic-chime\.wav/u.test(audio.src))!;
    const pop = RecordingAudio.instances.find((audio) => /task-notification-pop\.mp3/u.test(audio.src))!;
    assert.equal(classic.plays, 2);
    assert.equal(pop.plays, 1);
    persistTaskNotificationEnabled(false);
    await playTaskNotificationSound("classic");
    assert.equal(classic.plays, 2, "notifications off: no sound");
    await previewBundledNotificationSound("classic");
    assert.equal(classic.plays, 3, "a preview plays anyway");
    persistTaskNotificationEnabled(true);
  } finally {
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

// ── The Settings picker ──

const flush = async () => {
  for (let index = 0; index < 3; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};

function platformStub(calls: unknown[], responses: Record<string, NotificationSoundResponse>) {
  return {
    selectFile: async () => "/Users/me/ding.wav",
    notificationSoundOp: async (request: { op: string }) => {
      calls.push(request);
      return responses[request.op] ?? { ok: true, system: [], imported: [] };
    },
  } as unknown as IPlatformService;
}

async function mountPicker(platform: IPlatformService | null, value: string, onChange: (choice: string) => void) {
  const [{ OrvletIntlProvider }, { PlatformProvider }, { NotificationSoundPicker }, { useNotificationSoundOptions }] = await Promise.all([
    import("../src/i18n/IntlProvider.tsx"),
    import("../src/hooks/usePlatform.tsx"),
    import("../src/settings/NotificationSoundPicker.tsx"),
    import("../src/hooks/useNotificationSoundOptions.ts"),
  ]);
  function Harness() {
    const options = useNotificationSoundOptions();
    return (
      <NotificationSoundPicker
        eventLabel="Task finished"
        value={value as never}
        disabled={false}
        testId="sound-choice"
        options={options}
        onChange={(choice) => onChange(choice)}
      />
    );
  }
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const tree = (
    <OrvletIntlProvider>
      {platform ? (
        <PlatformProvider platform={platform}>
          <Harness />
        </PlatformProvider>
      ) : (
        <Harness />
      )}
    </OrvletIntlProvider>
  );
  await act(async () => root.render(tree));
  await flush();
  return { container, unmount: () => act(async () => root.unmount()) };
}

test("the picker shows the chosen sound, previews a native sound through the desktop and a bundled one in the window", async () => {
  const calls: unknown[] = [];
  const picked: string[] = [];
  const platform = platformStub(calls, {
    list: {
      ok: true,
      system: [{ choice: "system:Glass", label: "Glass" }],
      imported: [{ choice: FILE as never, label: "ding.wav" }],
    },
    preview: { ok: true, system: [], imported: [], playedByMain: true },
  });
  const system = await mountPicker(platform, "system:Glass", (choice) => picked.push(choice));
  try {
    assert.deepEqual(calls[0], { op: "list" }, "the desktop is asked for its sounds");
    const trigger = system.container.querySelector("[data-testid=sound-choice]")!;
    assert.equal(trigger.textContent?.trim(), "Glass");
    await act(async () => (system.container.querySelector("[data-testid=sound-choice-preview]") as HTMLButtonElement).click());
    await flush();
    assert.deepEqual(calls.at(-1), { op: "preview", choice: "system:Glass" });
  } finally {
    await system.unmount();
  }
  const imported = await mountPicker(platform, FILE, () => {});
  try {
    assert.equal(imported.container.querySelector("[data-testid=sound-choice]")?.textContent?.trim(), "ding.wav");
  } finally {
    await imported.unmount();
  }
});

test("without the desktop only the bundled sounds and None are offered, and None has no preview", async () => {
  const none = await mountPicker(null, "none", () => {});
  try {
    assert.equal(none.container.querySelector("[data-testid=sound-choice]")?.textContent?.trim(), "No sound");
    assert.equal((none.container.querySelector("[data-testid=sound-choice-preview]") as HTMLButtonElement).disabled, true);
  } finally {
    await none.unmount();
  }
  const classic = await mountPicker(null, "classic", () => {});
  try {
    assert.equal(classic.container.querySelector("[data-testid=sound-choice]")?.textContent?.trim(), "Classic sound");
    assert.equal((classic.container.querySelector("[data-testid=sound-choice-preview]") as HTMLButtonElement).disabled, false);
  } finally {
    await classic.unmount();
  }
});

test("importing a file asks the desktop to copy the picked file and returns the new choice", async () => {
  const calls: unknown[] = [];
  const platform = platformStub(calls, {
    list: { ok: true, system: [], imported: [] },
    import: { ok: true, system: [], imported: [{ choice: FILE as never, label: "ding.wav" }], imported_choice: FILE as never },
  });
  const { useNotificationSoundOptions } = await import("../src/hooks/useNotificationSoundOptions.ts");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.tsx");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.tsx");
  let api: ReturnType<typeof useNotificationSoundOptions> | null = null;
  function Probe() {
    api = useNotificationSoundOptions();
    return null;
  }
  const root = createRoot(testDom.window.document.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <Probe />
        </PlatformProvider>
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  try {
    assert.equal(api!.native, true);
    let choice: unknown = null;
    await act(async () => {
      choice = await api!.importFile();
    });
    assert.equal(choice, FILE);
    assert.deepEqual(calls.at(-1), { op: "import", path: "/Users/me/ding.wav" });
    assert.deepEqual(api!.imported.map((option) => option.label), ["ding.wav"]);
  } finally {
    await act(async () => root.unmount());
  }
});
