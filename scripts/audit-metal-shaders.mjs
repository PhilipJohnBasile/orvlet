#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { readdir, readFile, realpath } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { dirname, join, normalize, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// Allow Node's strip-only TypeScript loader to resolve sibling .ts files imported with .js specifiers.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL?.endsWith(".ts")) {
      try {
        return nextResolve(specifier, context);
      } catch {
        return nextResolve(new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const shared = createRequire(new URL("../packages/shared/package.json", import.meta.url));
const { auditMetalTranslationUnit } = await import(pathToFileURL(
  shared.resolve("@orvlet/shared/wave-a4/tensorfold-msl-guard-and-mlx-swift-sync"),
).href);

const { values, positionals } = parseArgs({
  options: { json: { type: "boolean" }, markdown: { type: "boolean" } },
  allowPositionals: true,
});
if (positionals.length > 1 || (values.json && values.markdown)) {
  throw Error("Usage: node scripts/audit-metal-shaders.mjs [--json | --markdown] [native-root]");
}
const checkoutRoot = fileURLToPath(new URL("../packages/desktop/native/", import.meta.url));
const nativeRoot = await realpath(positionals[0] ?? process.env.ORVLET_SHADER_AUDIT_ROOT ?? checkoutRoot);

async function discoverNativeSources(directory) {
  const shaders = [], headers = [];
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) await walk(fullPath);
      else if (entry.isFile()) {
        if (entry.name.endsWith(".metal")) shaders.push(fullPath);
        else if (/\.(?:h|hpp|cuh)$/u.test(entry.name)) headers.push(fullPath);
      }
    }
  }
  await walk(directory);
  return { shaders, headers };
}

function explicitEntrypoints(source) {
  const code = source.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/gu, " ");
  return [...code.matchAll(/\b(?:kernel|vertex|fragment)\s+\w+(?:\s*<[^;{}]*?>)?\s+(\w+)\s*\(/gu)].length;
}

const { shaders, headers } = await discoverNativeSources(nativeRoot);
const allPaths = [...shaders, ...headers];
const rawContents = await Promise.all(allPaths.map((p) => readFile(p, "utf8")));
const contentByRel = new Map();
for (let i = 0; i < allPaths.length; i++) {
  const rel = relative(nativeRoot, allPaths[i]).split(sep).join("/");
  contentByRel.set(rel, rawContents[i]);
}

function resolveInclude(specifier, fromRel) {
  const cleanSpec = specifier.replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (fromRel) {
    const sibling = normalize(join(dirname(fromRel), cleanSpec)).split(sep).join("/");
    if (!sibling.startsWith("..") && contentByRel.has(sibling)) {
      return { path: sibling, content: contentByRel.get(sibling) };
    }
  }
  const treePrefix = fromRel?.split("/").slice(0, 3).join("/") ?? "";
  let fallback;
  for (const [rel, content] of contentByRel) {
    if (rel === cleanSpec || rel.endsWith(`/${cleanSpec}`)) {
      if (treePrefix && rel.startsWith(treePrefix)) return { path: rel, content };
      fallback ??= { path: rel, content };
    }
  }
  return fallback;
}

const files = [];
for (const fullPath of shaders) {
  const relPosix = relative(nativeRoot, fullPath).split(sep).join("/");
  const source = contentByRel.get(relPosix);
  const result = auditMetalTranslationUnit(source, {}, { filePath: relPosix, resolveInclude });
  const deduped = [];
  const seenDiag = new Set();
  for (const d of result.diagnostics) {
    const key = `${d.line}:${d.precision}:${d.reason}`;
    if (!seenDiag.has(key)) {
      seenDiag.add(key);
      deduped.push({ line: d.line, precision: d.precision, reason: d.reason });
    }
  }
  files.push({
    path: relative(nativeRoot, fullPath),
    entrypointCount: explicitEntrypoints(source),
    validatedKernels: result.kernels,
    safe: result.safe,
    diagnostics: deduped,
  });
}

const summary = {
  fileCount: files.length,
  entrypointCount: files.reduce((total, file) => total + file.entrypointCount, 0),
  validatedKernelCount: files.reduce((total, file) => total + file.validatedKernels.length, 0),
  cleanFileCount: files.filter((file) => file.safe).length,
  flaggedFileCount: files.filter((file) => !file.safe).length,
};

function markdown() {
  const allDiags = files.flatMap((file) => file.diagnostics);
  const exceedCount = allDiags.filter((d) => d.reason === "Threadgroup storage exceeds 32 KiB").length;
  const missingResCount = allDiags.filter((d) => d.reason === "Missing threadgroup reservation size").length;
  const dynamicAllocCount = allDiags.filter((d) => d.reason.startsWith("Dynamic or template-dependent threadgroup allocation")).length;
  const otherCount = allDiags.length - exceedCount - missingResCount - dynamicAllocCount;
  const findings = files.flatMap((file) => file.diagnostics.map(({ line, precision, reason }) =>
    `- \`${file.path}:${line}\` — ${reason}${precision === "file" ? " (file-level)" : ""}`));
  return [
    "# Metal shader library-load source audit",
    "",
    `Scanned native root \`${nativeRoot}\`.`,
    "",
    `- Files scanned: ${summary.fileCount}`,
    `- Explicit lexical entrypoint declarations: ${summary.entrypointCount}`,
    `- Validated kernel entrypoints and instantiations: ${summary.validatedKernelCount}`,
    `- Clean files: ${summary.cleanFileCount}`,
    `- Flagged files: ${summary.flaggedFileCount}`,
    `- Diagnostic breakdown (${allDiags.length} findings): ${exceedCount} \`> 32 KiB\` static threadgroup overflows, ${missingResCount} missing host \`[[threadgroup(N)]]\` reservation sizes, ${dynamicAllocCount} dynamic/template-dependent \`threadgroup\` allocations, ${otherCount} syntax/other diagnostics`,
    "",
    "Physical backslash line splices, comments, string literals, preprocessor directives (`#include`, `#pragma`, `#define`, `#undef`, `#if`/`#ifdef`/`#ifndef`/`#elif`/`#else`/`#endif` with mutually exclusive branch tracking), C++ `template <...>` kernels, and `instantiate_kernel(...)` / `[[host_name(...)]]` instantiations are preprocessed and audited statically in pure CPU TypeScript without invoking Metal or GPU toolchains. Flagged files identify static `> 32,768`-byte threadgroup overflows (such as `steel_attention` `float32` `bq=32, bk=16, bd=192, bv=192, wm=4, wn=1` at `40,448` bytes), kernels that bind dynamic host `[[threadgroup(N)]]` slots without static host reservation metadata, or template/specialization-dependent `threadgroup` arrays whose byte upper bound cannot be resolved from shader source alone.",
    "",
    "## Findings",
    "",
    ...(findings.length > 0 ? findings : ["- None."]),
  ].join("\n").trimEnd();
}

console.log(values.markdown ? markdown() : JSON.stringify({ nativeRoot, summary, files }, null, 2));
