// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Builds the generated game's WebAssembly physics kernel (specs/game-engine-mode.md, row 2849, web target) with a local
// wasm32-capable clang and wasm-ld. Nothing is downloaded; without such a toolchain the game keeps its TypeScript physics.
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

const CLANG_CANDIDATES = [process.env.ORVLET_WASM_CLANG, "/opt/homebrew/opt/llvm/bin/clang", "/usr/local/opt/llvm/bin/clang", "clang"].filter((value): value is string => Boolean(value));

/** The first clang that lists the wasm32 target, or null. */
export async function findWasmClang(): Promise<string | null> {
  for (const candidate of CLANG_CANDIDATES) {
    const targets = await exec(candidate, ["--print-targets"], { timeout: 20_000 }).then((result) => result.stdout, () => "");
    if (/\bwasm32\b/u.test(targets)) return candidate;
  }
  return null;
}

/** Compiles `src/kernel.c` to `<outDir>/kernel.wasm`; returns a line for the build log. */
export async function buildKernel(root: string, outDir: string): Promise<{ built: boolean; message: string }> {
  const source = join(root, "src/kernel.c");
  if (!(await stat(source).then(() => true, () => false))) return { built: false, message: "no src/kernel.c: TypeScript physics" };
  const clang = await findWasmClang();
  if (!clang) return { built: false, message: "no wasm32-capable clang found (install llvm with the WebAssembly target): TypeScript physics" };
  try {
    await exec(clang, ["--target=wasm32", "-O2", "-ffp-contract=off", "-nostdlib", "-Wl,--no-entry", "-Wl,--export-dynamic", "-o", join(outDir, "kernel.wasm"), source], { timeout: 120_000 });
    const size = (await stat(join(outDir, "kernel.wasm"))).size;
    return { built: true, message: `physics kernel: src/kernel.c -> kernel.wasm (${size} bytes, ${clang})` };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { built: false, message: `kernel.c did not compile, TypeScript physics is used: ${detail.slice(0, 400)}` };
  }
}

export interface LoadedKernel {
  memory: { buffer: ArrayBuffer };
  kernel_body(): number;
  kernel_tiles(): number;
  kernel_move_body(width: number, height: number): void;
}

/** Instantiates a built kernel for the headless replay runner. */
export async function loadKernel(path: string): Promise<LoadedKernel | null> {
  const bytes = await readFile(path).catch(() => null);
  if (!bytes) return null;
  // The services package builds without the WebAssembly lib typings; Node provides the global.
  const wasm = (globalThis as unknown as { WebAssembly: { Module: new (bytes: Uint8Array) => unknown; Instance: new (module: unknown, imports: object) => { exports: unknown } } }).WebAssembly;
  const instance = new wasm.Instance(new wasm.Module(bytes), {});
  return instance.exports as LoadedKernel;
}
