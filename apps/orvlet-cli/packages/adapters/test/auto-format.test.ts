// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/auto-format.test.ts
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { AutoFormatSettingsStore, FormatterDetector, createFormatterPort, createGitCheckpointSettings } from "../src/format/index.ts";

async function workspace(): Promise<{ base: string; root: string; bin: string; cleanup(): Promise<void> }> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-format-"));
  const root = join(base, "project");
  const bin = join(base, "bin");
  await mkdir(root, { recursive: true });
  await mkdir(bin, { recursive: true });
  return { base, root, bin, cleanup: () => rm(base, { recursive: true, force: true }) };
}

async function put(path: string, text = ""): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

async function executable(path: string): Promise<string> {
  await put(path, "#!/bin/sh\nexit 0\n");
  await chmod(path, 0o755);
  return path;
}

function detector(bin: string) {
  return new FormatterDetector({ env: { PATH: bin, HOME: "/nonexistent-home" }, homeDir: "/nonexistent-home" });
}

test("settings: off by default, per project key, invalid file is off", async () => {
  const w = await workspace();
  try {
    const settingsPath = join(w.base, "auto-format.json");
    const port = createFormatterPort({ settingsPath, env: { PATH: w.bin } });
    assert.equal(await port.autoFormatEnabled({ workspaceRoot: w.root }), false);
    await writeFile(
      settingsPath,
      JSON.stringify({ version: 1, projects: { [w.root]: { enabled: true }, "ssh://host/repo": { enabled: true } } }),
    );
    assert.equal(await port.autoFormatEnabled({ workspaceRoot: w.root }), true);
    assert.equal(await port.autoFormatEnabled({ workspaceRoot: `${w.root}/` }), true, "a trailing separator is ignored");
    assert.equal(
      await port.autoFormatEnabled({ workspaceRoot: w.root, workspaceIdentity: "remote-other" }),
      false,
      "a path never stands in for an identity",
    );
    assert.equal(await port.autoFormatEnabled({ workspaceRoot: "/x", workspaceIdentity: "ssh://host/repo" }), true);
    await writeFile(settingsPath, "{ not json");
    assert.equal(await new AutoFormatSettingsStore(settingsPath).read(), null);
    assert.equal(await port.autoFormatEnabled({ workspaceRoot: w.root }), false);
  } finally {
    await w.cleanup();
  }
});

test("Git step checkpoints read the same file: on by default, off per project key or for all, off when damaged", async () => {
  const w = await workspace();
  try {
    const settingsPath = join(w.base, "auto-format.json");
    const settings = createGitCheckpointSettings({ settingsPath });
    assert.equal(await settings.enabled({ workspacePath: w.root }), true, "no file: on");
    await writeFile(settingsPath, JSON.stringify({ version: 1, projects: { "ssh://host/repo": { gitCheckpointsOff: true } } }));
    assert.equal(await settings.enabled({ workspacePath: "/x", workspaceIdentity: "ssh://host/repo" }), false);
    assert.equal(await settings.enabled({ workspacePath: w.root }), true);
    await writeFile(settingsPath, JSON.stringify({ version: 1, projects: {}, gitCheckpointsOff: true }));
    assert.equal(await settings.enabled({ workspacePath: w.root }), false, "off for every project");
    await writeFile(settingsPath, "{ not json at all");
    assert.equal(await settings.enabled({ workspacePath: w.root }), false, "a damaged file means off");
  } finally {
    await w.cleanup();
  }
});

test("Prettier: configuration found upward, program in the nearest node_modules", async () => {
  const w = await workspace();
  try {
    await put(join(w.root, ".prettierrc"), "{}");
    const prettier = await executable(join(w.root, "node_modules", ".bin", "prettier"));
    const file = await put(join(w.root, "src", "deep", "a.ts"), "const a=1");
    const found = await detector(w.bin).resolve(w.root, file);
    assert.deepEqual(found, { formatter: "Prettier", file: prettier, args: ["--write", file], cwd: w.root });
    const other = await put(join(w.root, "src", "deep", "b.ts"), "x");
    assert.deepEqual((await detector(w.bin).resolve(w.root, other))?.args, ["--write", other]);
    assert.equal(await detector(w.bin).resolve(w.root, await put(join(w.root, "a.rs"))), undefined);
  } finally {
    await w.cleanup();
  }
});

test("Prettier key in package.json counts; nothing above the workspace root is used", async () => {
  const w = await workspace();
  try {
    await put(join(w.base, ".prettierrc"), "{}");
    await executable(join(w.base, "node_modules", ".bin", "prettier"));
    const file = await put(join(w.root, "a.js"), "x");
    assert.equal(await detector(w.bin).resolve(w.root, file), undefined);
    await put(join(w.root, "package.json"), JSON.stringify({ name: "p", prettier: {} }));
    assert.equal(await detector(w.bin).resolve(w.root, file), undefined, "program only inside the workspace");
    await executable(join(w.root, "node_modules", ".bin", "prettier"));
    assert.equal((await detector(w.bin).resolve(w.root, file))?.formatter, "Prettier");
    assert.equal(await detector(w.bin).resolve(w.root, join(w.base, "outside.js")), undefined);
  } finally {
    await w.cleanup();
  }
});

test("Biome wins over Prettier; Ruff over Black; Black from the project venv", async () => {
  const w = await workspace();
  try {
    await put(join(w.root, ".prettierrc"), "{}");
    await executable(join(w.root, "node_modules", ".bin", "prettier"));
    await put(join(w.root, "biome.json"), "{}");
    await executable(join(w.root, "node_modules", ".bin", "biome"));
    const ts = await put(join(w.root, "a.ts"), "x");
    assert.deepEqual((await detector(w.bin).resolve(w.root, ts))?.args, ["format", "--write", ts]);

    await put(join(w.root, "pyproject.toml"), "[tool.black]\nline-length = 88\n");
    await executable(join(w.root, ".venv", "bin", "black"));
    const py = await put(join(w.root, "m.py"), "x=1");
    assert.equal((await detector(w.bin).resolve(w.root, py))?.formatter, "Black");
    await put(join(w.root, "ruff.toml"), "");
    await executable(join(w.bin, "ruff"));
    const py2 = await put(join(w.root, "pkg", "n.py"), "x=1");
    assert.deepEqual(await detector(w.bin).resolve(w.root, py2), {
      formatter: "Ruff",
      file: join(w.bin, "ruff"),
      args: ["format", py2],
      cwd: w.root,
    });
  } finally {
    await w.cleanup();
  }
});

test("gofmt, rustfmt with the Cargo edition, swift-format and clang-format need config and program", async () => {
  const w = await workspace();
  try {
    const go = await put(join(w.root, "main.go"), "package main");
    assert.equal(await detector(w.bin).resolve(w.root, go), undefined);
    await put(join(w.root, "go.mod"), "module x");
    assert.equal(await detector(w.bin).resolve(w.root, go), undefined, "no gofmt on the path");
    await executable(join(w.bin, "gofmt"));
    assert.deepEqual((await detector(w.bin).resolve(w.root, go))?.args, ["-w", go]);

    await put(join(w.root, "Cargo.toml"), '[package]\nname = "x"\nedition = "2021"\n');
    await executable(join(w.bin, "rustfmt"));
    const rs = await put(join(w.root, "src", "lib.rs"), "fn a(){}");
    assert.deepEqual((await detector(w.bin).resolve(w.root, rs))?.args, ["--edition", "2021", rs]);

    await put(join(w.root, ".swift-format"), "{}");
    await executable(join(w.bin, "swift-format"));
    const swift = await put(join(w.root, "A.swift"), "let a=1");
    assert.deepEqual((await detector(w.bin).resolve(w.root, swift))?.args, ["format", "--in-place", swift]);

    await put(join(w.root, ".clang-format"), "BasedOnStyle: LLVM");
    await executable(join(w.bin, "clang-format"));
    const c = await put(join(w.root, "a.c"), "int a;");
    assert.deepEqual((await detector(w.bin).resolve(w.root, c))?.args, ["-i", "--style=file", c]);
  } finally {
    await w.cleanup();
  }
});

test("files larger than 2 MiB are never formatted", async () => {
  const w = await workspace();
  try {
    await put(join(w.root, ".prettierrc"), "{}");
    await executable(join(w.root, "node_modules", ".bin", "prettier"));
    const big = await put(join(w.root, "big.js"), "x".repeat(2 * 1024 * 1024 + 1));
    assert.equal(await detector(w.bin).resolve(w.root, big), undefined);
  } finally {
    await w.cleanup();
  }
});
