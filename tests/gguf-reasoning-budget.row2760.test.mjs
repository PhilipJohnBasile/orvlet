// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { test } from "node:test";

test("GGUF budget projection drives the real sampler and refuses unenforceable protocols", async (t) => {
  const pkg = resolve("packages/desktop/native/orvlet-engine");
  const { revision } = JSON.parse(await readFile(join(pkg, "patches/llama-cpp-bounded-validation-row2760.json"), "utf8"));
  const src = join(pkg, `.build/llama/llama.cpp-${revision}`);
  const libDir = join(pkg, ".build/llama/install/lib");
  if (!existsSync(src) || !existsSync(libDir)) {
    t.skip(`built llama.cpp tree not found at ${src}`);
    return;
  }
  const out = await mkdtemp(join(tmpdir(), "orvlet-gguf-budget-"));
  const cpp = join(out, "budget.cpp"), binary = join(out, "budget");
  await writeFile(cpp, `
#include "lab_gguf_reasoning_budget.hpp"
#include "reasoning-budget.h"
#include <cassert>
#include <cmath>
#include <fstream>
#include <iostream>
#include <iterator>
using namespace orvlet_gguf;
int main(int argc, char **argv) {
 common_chat_params chat; chat.thinking_start_tag="<think>"; chat.thinking_end_tags={"</think>"};
 auto tokenize=[](const std::string &s) { return llama_tokens{s=="<think>" ? 100 : 101}; };
 auto options=common_json::parse(R"({"reasoning_budget_tokens":2})");
 common_params_sampling parameters;
 configure_reasoning_budget(parameters,chat,&options,false,tokenize);
 assert(parameters.reasoning_budget_tokens==2 && !parameters.reasoning_control);
 auto *sampler=common_reasoning_budget_init(nullptr,{parameters.reasoning_budget_start},
   parameters.reasoning_budget_end,parameters.reasoning_budget_forced,parameters.reasoning_budget_tokens);
 llama_sampler_accept(sampler,100); llama_sampler_accept(sampler,1); llama_sampler_accept(sampler,2);
 assert(common_reasoning_budget_get_state(sampler)==REASONING_BUDGET_FORCING);
 std::vector<llama_token_data> values; for(int i=0;i<102;++i) values.push_back({i,0,0});
 llama_token_data_array candidates{values.data(),values.size(),-1,false};
 llama_sampler_apply(sampler,&candidates);
 assert(std::isfinite(values[101].logit) && std::isinf(values[1].logit));
 llama_sampler_accept(sampler,101); assert(common_reasoning_budget_get_state(sampler)==REASONING_BUDGET_DONE);
 llama_sampler_free(sampler);
 common_params_sampling zero_budget;
 auto zero_options=common_json::parse(R"({"reasoning_budget_tokens":0})");
 configure_reasoning_budget(zero_budget,chat,&zero_options,false,tokenize);
 assert(zero_budget.reasoning_budget_tokens==0 && !zero_budget.reasoning_control);
 for(const char *bad : {R"({"reasoning_budget_tokens":-1})",
   R"({"reasoning_budget_tokens":1.5})",R"({"reasoning_budget_tokens":"8"})",R"({"reasoning_budget_tokens":1048577})"}) {
  bool refused=false; auto invalid=common_json::parse(bad); common_params_sampling p;
  try { configure_reasoning_budget(p,chat,&invalid,true,tokenize); } catch(const std::runtime_error &) { refused=true; }
  assert(refused);
 }
 common_params_sampling defaults; configure_reasoning_budget(defaults,chat,nullptr,true,tokenize);
 assert(defaults.reasoning_budget_tokens==-1 && defaults.reasoning_control);
 bool refused=false; common_chat_params unknown; common_params_sampling p;
 try { configure_reasoning_budget(p,unknown,&options,true,tokenize); } catch(const std::runtime_error &) { refused=true; }
 assert(refused);
 if(argc==2) {
  std::ifstream file(argv[1]); std::string text((std::istreambuf_iterator<char>(file)),{});
  auto templates=common_chat_templates_init(nullptr,text,"<s>","</s>");
  common_chat_templates_inputs input; common_chat_msg msg; msg.role="user"; msg.content="One short sentence.";
  input.messages={msg}; input.use_jinja=true; input.enable_thinking=true;
  input.chat_template_kwargs["reasoning_effort"]=R"("low")";
  auto rendered=common_chat_templates_apply(templates.get(),input);
  assert(has_reasoning_protocol(rendered));
  assert(rendered.prompt.str().find("low")!=std::string::npos);
  std::cout<<"captured-template protocol: "<<rendered.thinking_start_tag<<" -> "<<rendered.thinking_end_tags.front()<<"\\n";
 }
 std::cout<<"budget sampler, manual-control independence, bounds and refusal: passed\\n";
}
`);
  const libs = ["llama-common", "llama-common-base", "cpp-httplib", "mtmd", "vendor-hash", "llama", "ggml", "ggml-cpu", "ggml-metal", "ggml-rpc", "ggml-base"];
  execFileSync("/usr/bin/clang++", ["-std=c++17", "-mmacosx-version-min=27.0", "-I" + join(pkg, "Sources/CLabGGUF"),
    ...["include", "common", "ggml/include", "src", "vendor"].map(p => "-I" + join(src, p)), cpp,
    "-L" + join(pkg, ".build/llama/install/lib"), ...libs.map(x => "-l" + x),
    "-framework", "Metal", "-framework", "Foundation", "-framework", "Accelerate", "-o", binary], { timeout: 60_000, maxBuffer: 1024 ** 2 });
  const args = [];
  if (process.env.ORVLET_REASONING_TEMPLATE_JSON) {
    const captured = JSON.parse(await readFile(process.env.ORVLET_REASONING_TEMPLATE_JSON, "utf8"));
    const text = captured.metadata["tokenizer.chat_template"];
    assert.equal(typeof text, "string"); assert.ok(Buffer.byteLength(text) < 64 * 1024);
    const path = join(out, "captured-template.txt"); await writeFile(path, text); args.push(path);
    console.log("template SHA256", createHash("sha256").update(text).digest("hex"));
  }
  console.log(execFileSync(binary, args, { encoding: "utf8", timeout: 30_000 }));
});
