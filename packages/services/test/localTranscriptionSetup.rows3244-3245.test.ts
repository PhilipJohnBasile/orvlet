import assert from "node:assert/strict";
import test from "node:test";
import {
  browseTranscriptionModels,
  transcriptionCatalogSchema,
  transcriptionModelSchema,
  type LocalTranscriptionPort,
  type TranscriptionFilter,
  type TranscriptionModel,
} from "../../shared/src/local-transcription.js";
import { LocalTranscriptionSetup } from "../src/localTranscriptionSetup.js";

const measured = {
  value: 0.2,
  source: "Synthetic fixture",
  conditions: "Disposable synthetic corpus; no real measurement",
  measuredAt: "2026-11-06T00:00:00Z",
  provenance: "external" as const,
};
const model = (id: string, patch: Partial<TranscriptionModel> = {}): TranscriptionModel =>
  transcriptionModelSchema.parse({
    id,
    name: id,
    source: "User-selected fixture",
    license: "Fixture only",
    backend: "synthetic",
    compatible: true,
    languages: ["de-DE", "fr"],
    installed: false,
    ...patch,
  });
const filter: TranscriptionFilter = {
  search: "",
  languages: [],
  installedOnly: false,
  sort: "recommendation",
  accuracyLanguage: "de",
};
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
function fixture(models = [model("german")]) {
  const calls = {
    catalog: 0,
    preferences: 0,
    download: 0,
    select: 0,
    verify: 0,
    capture: 0,
    permission: 0,
    network: 0,
  };
  let selected = "existing";
  let transcript = "Retained recorded transcript";
  const port: LocalTranscriptionPort = {
    ownerKey: "synthetic-owner-1",
    async catalog() {
      calls.catalog++;
      return { models, selectedModelId: selected, recordedTestTranscript: transcript };
    },
    async speechPreferences() {
      calls.preferences++;
      return ["de-DE"];
    },
    async download(id, signal) {
      assert.equal(signal.aborted, false);
      calls.download++;
      models = models.map((entry) => (entry.id === id ? { ...entry, installed: true } : entry));
    },
    async verify() {
      calls.verify++;
      return true;
    },
    async select(id, _language, signal) {
      assert.equal(signal.aborted, false);
      calls.select++;
      selected = id;
    },
  };
  return {
    port,
    calls,
    get selected() {
      return selected;
    },
    get transcript() {
      return transcript;
    },
    setTranscript(value: string) {
      transcript = value;
    },
  };
}

test("discovery requires every language and known compatible metadata, never bypassing for active model", () => {
  const models = [
    model("both"),
    model("german", { languages: ["de"] }),
    model("unknown", { languages: null }),
    model("incompatible", { compatible: false }),
  ];
  assert.deepEqual(
    browseTranscriptionModels(models, { ...filter, languages: ["de", "fr"] }).map(
      (entry) => entry.id,
    ),
    ["both"],
  );
  assert.deepEqual(browseTranscriptionModels(models, { ...filter, languages: ["de-AT"] }), []);
  assert.deepEqual(
    browseTranscriptionModels(models, { ...filter, search: "GERMAN" }).map((entry) => entry.id),
    ["german"],
  );
  assert.deepEqual(browseTranscriptionModels(models, { ...filter, installedOnly: true }), []);
  assert.equal(
    transcriptionCatalogSchema.safeParse({ models: [model("x"), model("x")] }).success,
    false,
  );
  assert.equal(
    transcriptionModelSchema.safeParse({ ...model("x"), languages: ["not a tag"] }).success,
    false,
  );
});

test("all sorts put missing last, retain stable ties and match benchmark language", () => {
  const models = [
    model("missing"),
    model("first", {
      recommendation: 2,
      downloadBytes: 20,
      speed: measured,
      accuracy: [{ ...measured, language: "de-DE" }],
    }),
    model("second", {
      recommendation: 2,
      downloadBytes: 20,
      speed: measured,
      accuracy: [{ ...measured, language: "de-DE" }],
    }),
    model("wrong-language", { accuracy: [{ ...measured, value: 0.01, language: "fr" }] }),
  ];
  for (const sort of ["recommendation", "size", "speed", "accuracy"] as const) {
    assert.deepEqual(
      browseTranscriptionModels(models, { ...filter, sort }).map((entry) => entry.id),
      ["first", "second", "missing", "wrong-language"],
    );
  }
  assert.equal(models[1]!.speed!.provenance, "external");
  assert.equal(
    transcriptionModelSchema.parse(
      model("local", { speed: { ...measured, provenance: "this-mac" } }),
    ).speed!.provenance,
    "this-mac",
  );
  assert.equal(
    transcriptionModelSchema.safeParse({
      ...model("invalid"),
      speed: { ...measured, conditions: "" },
    }).success,
    false,
  );
});

test("opening and changing every filter preserves persistent selection/transcript and makes zero network/capture/permission calls", async () => {
  const f = fixture();
  const setup = new LocalTranscriptionSetup(f.port);
  await setup.open("de");
  for (const sort of ["recommendation", "size", "accuracy", "speed"] as const) {
    browseTranscriptionModels(setup.getSnapshot().models, {
      ...filter,
      search: "none",
      languages: ["fr"],
      installedOnly: true,
      sort,
    });
  }
  assert.equal(f.selected, "existing");
  assert.equal(f.transcript, "Retained recorded transcript");
  assert.equal(setup.getSnapshot().selectedModelId, "existing");
  assert.equal(setup.getSnapshot().recordedTestTranscript, f.transcript);
  assert.deepEqual(f.calls, {
    catalog: 1,
    preferences: 0,
    download: 0,
    select: 0,
    verify: 0,
    capture: 0,
    permission: 0,
    network: 0,
  });
});

test("selected spoken language overrides OS speech preferences; system uses German independently of UI English", async () => {
  const f = fixture([
    model("german", { languages: ["de-DE"] }),
    model("french", { languages: ["fr"] }),
  ]);
  const setup = new LocalTranscriptionSetup(f.port);
  await setup.open("fr");
  assert.equal(setup.getSnapshot().modelId, "french");
  assert.equal(f.calls.preferences, 0);
  await setup.open("system");
  assert.equal(setup.getSnapshot().modelId, "german");
  assert.equal(f.calls.preferences, 1);
  await setup.open("en");
  assert.equal(setup.getSnapshot().failure, "catalog");
  assert.equal(f.calls.download, 0);
});

test("off, absent catalog, invalid metadata and missing OS preferences refuse without guessed fallback", async () => {
  const f = fixture();
  const setup = new LocalTranscriptionSetup(f.port);
  await setup.open(undefined, false);
  assert.equal(setup.getSnapshot().phase, "disabled");
  assert.equal(f.calls.catalog, 0);
  assert.equal(f.calls.preferences, 0);
  const unavailable = new LocalTranscriptionSetup(undefined);
  await unavailable.open();
  assert.equal(unavailable.getSnapshot().failure, "catalog");
  f.port.speechPreferences = async () => [];
  await setup.open();
  assert.equal(setup.getSnapshot().failure, "catalog");
  f.port.catalog = async () => ({ models: [{ id: "guessed" }] });
  await setup.open("de");
  assert.equal(setup.getSnapshot().failure, "catalog");
  assert.equal(f.calls.capture + f.calls.permission + f.calls.network + f.calls.download, 0);
});

test("download success then selection failure retains installation and transcript for explicit selection retry", async () => {
  const f = fixture();
  const setup = new LocalTranscriptionSetup(f.port);
  await setup.open("de");
  assert.equal(f.calls.download, 0);
  await setup.download();
  assert.equal(setup.getSnapshot().installed, true);
  assert.equal(f.calls.select, 0);
  const select = f.port.select;
  f.port.select = async () => {
    throw new Error("synthetic selection failure");
  };
  await setup.select();
  assert.equal(setup.getSnapshot().failure, "selection");
  assert.equal(setup.getSnapshot().installed, true);
  f.port.select = select;
  await setup.select();
  assert.equal(setup.getSnapshot().phase, "ready");
  assert.equal(f.calls.download, 1);
  assert.equal(f.selected, "german");
  assert.equal(f.transcript, "Retained recorded transcript");
  assert.equal(f.calls.capture + f.calls.permission + f.calls.network, 0);
  setup.cancel();
  const reopened = new LocalTranscriptionSetup(f.port);
  await reopened.open("de");
  assert.equal(reopened.getSnapshot().installed, true);
  assert.equal(reopened.getSnapshot().selectedModelId, "german");
});

test("already-ready model is verified and selected without download; malformed verification refuses", async () => {
  const f = fixture([model("ready", { installed: true })]);
  const setup = new LocalTranscriptionSetup(f.port);
  await setup.open("de");
  assert.equal(f.calls.verify, 0);
  await setup.select();
  assert.equal(f.calls.verify, 1);
  assert.equal(f.calls.download, 0);
  assert.equal(setup.getSnapshot().phase, "ready");
  f.port.verify = async () => "yes" as unknown as boolean;
  await setup.select();
  assert.equal(setup.getSnapshot().failure, "verification");
  assert.equal(f.calls.select, 1);
});

test("catalog and download errors remain distinct and explicit retry works", async () => {
  const f = fixture();
  const setup = new LocalTranscriptionSetup(f.port);
  const catalog = f.port.catalog;
  f.port.catalog = async () => {
    throw new Error("catalog");
  };
  await setup.open("de");
  assert.equal(setup.getSnapshot().failure, "catalog");
  f.port.catalog = catalog;
  await setup.open("de");
  const download = f.port.download;
  f.port.download = async () => {
    throw new Error("download");
  };
  await setup.download();
  assert.equal(setup.getSnapshot().failure, "download");
  f.port.download = download;
  await setup.download();
  assert.equal(setup.getSnapshot().installed, true);
});

for (const stage of ["catalog", "download", "verify", "select"] as const) {
  test(`cancel and owner replacement fence a late ${stage} response`, async () => {
    const f = fixture([model("german", { installed: stage === "verify" || stage === "select" })]);
    const setup = new LocalTranscriptionSetup(f.port);
    const pending = deferred<any>();
    const entered = deferred<void>();
    let signal!: AbortSignal;
    if (stage === "catalog")
      f.port.catalog = async (abort) => {
        signal = abort;
        entered.resolve();
        return pending.promise;
      };
    else {
      await setup.open("de");
      if (stage === "download")
        f.port.download = async (_id, abort) => {
          signal = abort;
          entered.resolve();
          return pending.promise;
        };
      if (stage === "verify")
        f.port.verify = async (_id, abort) => {
          signal = abort;
          entered.resolve();
          return pending.promise;
        };
      if (stage === "select")
        f.port.select = async (_id, _language, abort) => {
          signal = abort;
          entered.resolve();
          return pending.promise;
        };
    }
    const work =
      stage === "catalog"
        ? setup.open("de")
        : stage === "download"
          ? setup.download()
          : setup.select();
    await entered.promise;
    setup.cancel();
    setup.dispose();
    assert.equal(signal.aborted, true);
    const replacement = new LocalTranscriptionSetup(fixture().port);
    await replacement.open("de");
    pending.resolve(stage === "catalog" ? { models: [model("late")] } : true);
    await work;
    assert.equal(setup.getSnapshot().phase, "closed");
    assert.equal(replacement.getSnapshot().modelId, "german");
    assert.equal(f.calls.capture + f.calls.permission + f.calls.network, 0);
  });
}

test("new open on the same owner fences an older catalog, and cancellation during download verification prevents selection", async () => {
  const f = fixture();
  const setup = new LocalTranscriptionSetup(f.port);
  const old = deferred<unknown>();
  const catalog = f.port.catalog;
  f.port.catalog = async () => old.promise;
  const work = setup.open("de");
  f.port.catalog = catalog;
  await setup.open("fr");
  old.resolve({ models: [model("late")] });
  await work;
  assert.equal(setup.getSnapshot().language, "fr");
  const verified = deferred<boolean>();
  const entered = deferred<void>();
  f.port.verify = async () => {
    entered.resolve();
    return verified.promise;
  };
  const download = setup.download();
  await entered.promise;
  setup.cancel();
  verified.resolve(true);
  await download;
  assert.equal(setup.getSnapshot().phase, "closed");
  assert.equal(f.calls.select, 0);
});

test("reconnect generation change fences late results even before the renderer replaces its owner", async () => {
  const f = fixture();
  const pending = deferred<unknown>();
  f.port.catalog = async () => pending.promise;
  const setup = new LocalTranscriptionSetup(f.port);
  const work = setup.open("de");
  Object.assign(f.port, { ownerKey: "synthetic-owner-2" });
  pending.resolve({ models: [model("late")] });
  await work;
  assert.equal(setup.getSnapshot().modelId, undefined);
  assert.equal(f.calls.select, 0);
  setup.dispose();
  assert.equal(setup.getSnapshot().phase, "closed");
});

test("reconnect during verification cannot admit model selection", async () => {
  const f = fixture([model("ready", { installed: true })]);
  const pending = deferred<boolean>();
  const entered = deferred<void>();
  f.port.verify = async () => {
    entered.resolve();
    return pending.promise;
  };
  const setup = new LocalTranscriptionSetup(f.port);
  await setup.open("de");
  const work = setup.select();
  await entered.promise;
  Object.assign(f.port, { ownerKey: "reconnected" });
  pending.resolve(true);
  await work;
  assert.equal(f.calls.select, 0);
  setup.dispose();
});

test("selection uses the verified model's advertised language spelling", async () => {
  const f = fixture([model("regional", { installed: true, languages: ["de-DE"] })]);
  let selectedLanguage: string | undefined;
  f.port.select = async (_id, language) => {
    selectedLanguage = language;
  };
  const setup = new LocalTranscriptionSetup(f.port);
  await setup.open("de");
  await setup.select();
  assert.equal(selectedLanguage, "de-DE");
});

for (const action of ["open", "propose", "download", "select"] as const) {
  test(`retired controller refuses a new ${action} before any replacement-owner port dispatch`, async () => {
    const f = fixture([model("german", { installed: action === "select" })]);
    const setup = new LocalTranscriptionSetup(f.port);
    await setup.open("de");
    const before = { ...f.calls };
    Object.assign(f.port, { ownerKey: "replacement-owner" });
    if (action === "open") await setup.open("system");
    if (action === "propose") setup.propose("german");
    if (action === "download") await setup.download();
    if (action === "select") await setup.select();
    assert.deepEqual(f.calls, before, "a stale controller must not call even read-only ports");
    assert.equal(setup.getSnapshot().phase, "closed");
  });
}

for (const outcome of ["resolve", "reject"] as const) {
  test(`cancel fences a late OS speech preference ${outcome} before catalog dispatch`, async () => {
    const f = fixture();
    let resolve!: (tags: string[]) => void;
    let reject!: (error: Error) => void;
    let signal!: AbortSignal;
    f.port.speechPreferences = async (abort) => {
      signal = abort;
      return new Promise<string[]>((done, fail) => { resolve = done; reject = fail; });
    };
    const setup = new LocalTranscriptionSetup(f.port);
    const work = setup.open("system");
    setup.cancel();
    assert.equal(signal.aborted, true);
    if (outcome === "resolve") resolve(["de-DE"]);
    else reject(new Error("Late preference failure"));
    await work;
    assert.equal(f.calls.catalog, 0);
    assert.equal(setup.getSnapshot().phase, "closed");
  });
}

test("failed post-download verification cannot select; explicit download retry verifies again", async () => {
  const f = fixture();
  const setup = new LocalTranscriptionSetup(f.port);
  await setup.open("de");
  f.port.verify = async () => false;
  await setup.download();
  assert.equal(setup.getSnapshot().failure, "verification");
  assert.equal(setup.getSnapshot().installed, false);
  await setup.select();
  assert.equal(f.calls.select, 0);
  f.port.verify = async () => true;
  await setup.download();
  assert.equal(setup.getSnapshot().installed, true);
  await setup.select();
  assert.equal(setup.getSnapshot().phase, "ready");
});
