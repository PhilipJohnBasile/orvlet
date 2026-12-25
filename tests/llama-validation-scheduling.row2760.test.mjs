// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { llamaValidationPatch, patchLlamaValidation } from "../packages/desktop/scripts/prepare-llama-validation.mjs";

const packageDir = new URL("../packages/desktop/native/orvlet-engine/", import.meta.url).pathname;
const config = await llamaValidationPatch(packageDir);
const archive = join(packageDir, `.build/llama/source-${config.manifest.revision}.tar.gz`);
const hasArchive = existsSync(archive);
const original = hasArchive
  ? execFileSync("/usr/bin/tar", ["-xOzf", archive, `llama.cpp-${config.manifest.revision}/${config.manifest.file}`], { maxBuffer: 2 * 1024 ** 2 })
  : null;
const patched = original ? patchLlamaValidation(original, config) : null;
test("exact pinned patch is idempotent and refuses unknown loader bytes", { skip: !hasArchive && `llama.cpp archive not found at ${archive}` }, () => {
  assert.notDeepEqual(original, patched);
  const previous = Buffer.from(original.toString().replaceAll("std::launch::async", "std::launch::deferred"));
  assert.deepEqual(patchLlamaValidation(previous, config), patched);
  assert.deepEqual(patchLlamaValidation(patched, config), patched);
  assert.throws(() => patchLlamaValidation(Buffer.concat([original, Buffer.from("changed")]), config), /Unknown llama loader/u);
});
test("actual queued validator/drain code preserves both branches, ordered execution and invalid-data refusal", { skip: !hasArchive && `llama.cpp archive not found at ${archive}` }, async () => {
  const source = patched.toString();
  const jobs = [...source.matchAll(/validation_result.emplace_back\(std::async\([\s\S]*?\}\)\);/gu)].map(m => m[0]);
  assert.equal(jobs.length, 2);
  const begin = source.indexOf("    // check validation results");
  const end = source.indexOf("    // check if this is the last call", begin);
  assert.ok(begin > 0 && end > begin);
  const drain = source.slice(begin, end);
  const directory = await mkdtemp(join(tmpdir(), "orvlet-validation-"));
  const prefetch = source.match(/const size_t prefetch_size = [^;]+;/u)?.[0];
  assert.ok(prefetch);
  const fixture = `#include <future>
#include <vector>
#include <utility>
#include <stdexcept>
#include <cassert>
struct ggml_tensor { int type; void * data; };
std::vector<int> observed;
bool ggml_validate_row_data(int type, const void *, size_t) { observed.push_back(type); return type != -1; }
const char * ggml_get_name(ggml_tensor *) { return "fixture"; }
#define LLAMA_LOG_ERROR(...) ((void)0)
void run(bool corrupt) {
std::vector<std::future<std::pair<ggml_tensor *, bool>>> validation_result;
std::vector<ggml_tensor> tensors(24);
for (int i = 0; i < 24; ++i) {
 tensors[i].type = corrupt && i == 5 ? -1 : i;
 auto * cur = &tensors[i]; void * data = nullptr; size_t n_size = 1;
 if (i % 2 == 0) { ${jobs[0]} } else { ${jobs[1]} }
}
assert(observed.empty());
${drain}
}
int main() {
enum { LLAMA_LAZY_MODE_ON=2 };
for(int mode=0;mode<3;++mode) {
 bool prefetch=true, use_mmap=true; struct { int mode; } lazy{mode};
 ${prefetch}
 assert((prefetch_size==0)==(mode==LLAMA_LAZY_MODE_ON));
}
run(false); assert(observed.size() == 24);
for (int i=0;i<24;++i) assert(observed[i]==i);
observed.clear(); bool refused=false;
try { run(true); } catch (const std::runtime_error &) { refused=true; }
assert(refused && observed.size()==24 && observed[5]==-1);
}
`;
  const cpp = join(directory, "validation.cpp"), binary = join(directory, "validation");
  await writeFile(cpp, fixture);
  execFileSync("/usr/bin/clang++", ["-std=c++17", cpp, "-o", binary], { timeout: 30_000 });
  execFileSync(binary, [], { timeout: 10_000 });
  const bridge = await readFile(join(packageDir, "Sources/CLabGGUF/lab_gguf.cpp"), "utf8");
  assert.match(bridge, /params\.check_tensors = true/u);
  assert.match(bridge, /if \(streams_experts\) params\.lazy_mode = LLAMA_LAZY_MODE_ON;/u);
});
