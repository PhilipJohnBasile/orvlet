import assert from "node:assert/strict";
import test from "node:test";
import { admitBackbone, admitLLM, admitVLM, cvRegistry, llmRegistry, VLMTypeRegistry } from "../src/wave-a4/llm-vlm-and-cv-family-registries.js";
import { admitAudio, audioRegistry, planVideo, videoRegistry } from "../src/wave-a4/audio-sts-and-video-pipeline-registries.js";
import { admitSyncManifest, auditMetalLibraryLoadSafety, compatibleDependencies, MultimodalEmbeddingFactory,
  validateEmbedding, validateMTPDrafterCompatibility, type DrafterConfig } from "../src/wave-a4/tensorfold-msl-guard-and-mlx-swift-sync.js";

function keys(registry: object, expected: string) {
  assert.deepEqual(Object.keys(registry).sort(), expected.split(" ").sort());
}

test("Seven ledger rows retain every enumerated model type and alias", () => {
  keys(llmRegistry, "internlm3 minicpm3 telechat3 youtu_llm klear afm7 mellum exaone olmo nemotron nemotron_nas dbrx phi3small phixtral talkie xing4_0 hrm_text raon1_mini k2_horizon");
  keys(VLMTypeRegistry, "kimi_vl minicpmv4_6 minicpmv4_7 phi4mm phi4_siglip phi3_v molmo molmo2 molmo_point moondream2 moondream3 aya_vision granite_vision granite4_vision ernie4_5_moe_vl hunyuan_vl llava llava_next llava_onevision llava_onevision2 idefics2 jina_vlm plamo2vl youtu_vl zaya1_vl florence2 minimax_m3_vl");
  keys(cvRegistry, "sam3 sam3_1 sam3d_body sam3d_objects dinov2 yolo11 rfdetr rt_detr_v2 moge3 video_depth_anything sapiens2 gliner2_5 locateanything");
  keys(audioRegistry, "moshi lfm_audio lfm3_audio nemotron_voicechat mimo_audio ming_v3_audio step_audio_2 sam_audio deepfilternet mel_roformer mossformer2_se minimax_music3 stable_audio_3 native_yue2");
  keys(videoRegistry, "ltx_video ltx_2 wan2.1 wan2.2 hunyuan_video cogvideox mochi videox_fun");
});

test("Decoder preflight reads nested DBRX metadata and rejects inconsistent attention geometry", () => {
  const config = { model_type:"dbrx", n_heads:8, d_model:128, n_layers:2, vocab_size:256,
    attn_config:{ kv_n_heads:4, rope_theta:10000 }, ffn_config:{ moe_top_k:2, moe_num_experts:4 } };
  const weights = ["transformer.wte.weight","transformer.blocks.0.attn.weight"];
  assert.ok(admitLLM(config, weights));
  for (const change of [{ d_model:129 }, { n_heads:3 }, { ffn_config:{} }, { attn_config:{} }, { model_type:"constructor" }]) {
    assert.equal(admitLLM({ ...config, ...change }, weights), false);
  }
  assert.equal(admitLLM(config, weights.slice(1)), false);
  assert.equal(admitLLM(config, ["transformer.wte.","transformer.blocks.00.weight"]), false);
});

test("Every vision contract binds encoder, projection, token and image limits", () => {
  for (const [family,p] of Object.entries(VLMTypeRegistry)) {
    const config = {model_type:family, vision_config:{ model_type:p.encoder }, image_token_id:51};
    const weights = [p.projector.endsWith(".") ? p.projector + "weight" : p.projector];
    const image = {width:224,height:224,tiles:1,placeholderId:51};
    assert.ok(admitVLM(family, config, weights, image), family);
    for (const change of [{placeholderId:52},{width:0},{height:p.maxSide+1},{tiles:p.maxTiles+1}]) {
      assert.equal(admitVLM(family,config,weights,{...image,...change}), false);
    }
    assert.equal(admitVLM(family,config,[],image),false);
    assert.equal(admitVLM(family,{...config,vision_config:{}},weights,image),false);
  }
});

test("Backbones distinguish token, image and frame geometries and output semantics", () => {
  for (const [family,p] of Object.entries(cvRegistry)) {
    const shape = p.input === "text" ? { tokens:32 } : { width:448,height:448,frames:p.input === "video" ? 2 : undefined };
    const manifest = {...p,...shape};
    assert.ok(admitBackbone(family,manifest),family);
    assert.equal(admitBackbone(family,{...manifest,output:"text"}),false);
    assert.equal(admitBackbone(family,{...manifest,tokens:NaN,width:0}),false);
  }
});

test("Every audio profile charges sample buffers and enforces frontend, mode and duration", () => {
  for (const [family,p] of Object.entries(audioRegistry)) {
    const r = {...p, tokenizerSize:32,samples:10,channels:2,modelBytes:1000,workspaceBytes:100,availableBytes:1180};
    assert.ok(admitAudio(family,r),family);
    for (const change of [{ availableBytes:1179 },{ frontend:"missing" }, { samples:p.seconds*p.rate+1 },{rate:123}]) {
      assert.equal(admitAudio(family,{...r,...change}),false);
    }
    if (p.tokenizer) assert.equal(admitAudio(family,{...r,tokenizerSize:0}),false);
    assert.equal(admitAudio(family,{...r,mode:p.mode === "offline" ? "duplex" : "offline"}),false);
  }
});

test("Video variants account for the first latent frame, CFG and exact headroom", () => {
  for (const [family,profiles] of Object.entries(videoRegistry)) {
    for (const p of profiles) {
      const r = {...p,width:p.spatial*2,height:p.spatial*3,frames:1+p.temporal,latentElementBytes:2,
        steps:20,cfg:7,transformerBytes:1000,workspaceBytes:100,headroomBytes:1100+72*p.channels};
      assert.deepEqual(planVideo(family,r),{latentFrames:2,latentBytes:24*p.channels,residentBytes:r.headroomBytes});
      for (const change of [{width:r.width+1},{frames:r.frames+1},{headroomBytes:r.headroomBytes-1},
        {height:NaN},{steps:201},{channels:p.channels+1},{cfg:Infinity},{transformerBytes:Number.MAX_SAFE_INTEGER}]) {
        assert.equal(planVideo(family,{...r,...change}),null);
      }
    }
  }
});

test("MSL resource accounting is lexical and scoped per entrypoint", () => {
  const attr = "[[max_total_threads_per_threadgroup(64)]]";
  const kernel = (name: string) => 'kernel void '+name+'() '+attr+' { threadgroup float3 scratch[2048]; }';
  const shader = '// '+attr+'\n/* kernel void dup() {} */ '+kernel("one")+kernel("two");
  assert.deepEqual(auditMetalLibraryLoadSafety(shader),{safe:true,kernels:["one","two"],errors:[]});
  assert.ok(auditMetalLibraryLoadSafety('kernel void one() { const char *x="[[threadgroup(0)]]"; }').safe);
  for (const bad of [kernel("one")+kernel("one"), attr+kernel("one"), kernel("one").replace("2048","2049"),
    "kernel void a(); kernel void a() {}", "kernel void a(){typedef threadgroup float T; T s[9000];}",
    kernel("one").replace("2048","N"), kernel("one").replace("float3","Unknown"), "/* unclosed",
    "#define SZ 1\nkernel void k() {}",'kernel void k() { "unterminated; }',
    "kernel void k() {threadgroup float a[8192]; threadgroup char b;}", "kernel void k() {"]) {
    assert.equal(auditMetalLibraryLoadSafety(bad).safe,false,bad);
  }
  const arg = "threadgroup float* a [[threadgroup(0)]]";
  assert.ok(auditMetalLibraryLoadSafety('kernel void k('+arg+') {}',{0:32768}).safe);
  assert.equal(auditMetalLibraryLoadSafety('kernel void k('+arg+') {}').safe,false);
  assert.equal(auditMetalLibraryLoadSafety('kernel void k('+arg+', '+arg.replace("* a","* b")+') {}',{0:1}).safe,false);
  assert.equal(auditMetalLibraryLoadSafety('kernel void k('+arg+') {threadgroup float a;}',{0:32768}).safe,false);
});

test("Dependency version syntax, lexicographic precedence and floor prereleases", () => {
  assert.ok(compatibleDependencies("0.33.0","3.33.0+tag","0.32.5"));
  assert.ok(compatibleDependencies("0.34.0-rc.1","4.0.0","0.32.10"));
  for (const v of ["0.33.0-rc.1","0.033.0","0.34.0-01","0.33","v0.33.0","0.33.0\n"]) {
    assert.equal(compatibleDependencies(v,"3.33.0","0.32.5"),false);
  }
  assert.equal(compatibleDependencies("0.33.0","3.32.99","0.32.5"),false);
  assert.equal(compatibleDependencies("0.33.0","3.33.0","0.32.4"),false);
});

test("Embedding routes bind modality, dimensions and finite unit vectors", () => {
  for (const [mode,input] of Object.entries(MultimodalEmbeddingFactory)) {
    assert.ok(validateEmbedding(mode,input,2,[0.6,0.8]));
    for (const values of [[1],[1,1],[0,NaN]]) assert.equal(validateEmbedding(mode,input,2,values),false);
    assert.equal(validateEmbedding(mode,"wrong",2,[1,0]),false);
  }
});

test("Metal vision and loop-affine manifests require companion tensors", () => {
  assert.ok(admitSyncManifest("lfm3_vl","metal",["vision_tower.proj","language_model.layer"],{visionWidth:256}));
  assert.equal(admitSyncManifest("lfm3_vl","metal",["language_model.layer"],{visionWidth:256}),false);
  const weights = ["model.layers.0.weight","model.layers.0.scales","model.layers.0.biases","model.embed_tokens.weight"];
  const config = {loopCount:2,bits:4,groupSize:32};
  assert.ok(admitSyncManifest("sensenova_loop","mlx-affine",weights,config));
  assert.equal(admitSyncManifest("sensenova_loop","mlx-affine",weights.slice(1),config),false);
  assert.equal(admitSyncManifest("sensenova_loop","mlx-affine",weights,{...config,loopCount:1}),false);
});

test("MTP validates each side independently and refuses every incompatible axis", () => {
  const target: DrafterConfig = {vocabSize:100,hiddenSize:512,heads:8,kvHeads:4,dtype:"float16",quantization:"affine",
    bits:4,groupSize:32,ropeTheta:10000,ropeDimension:64,tieEmbeddings:true,draftHorizon:4};
  assert.ok(validateMTPDrafterCompatibility(target,{...target,draftHorizon:1}));
  const changes: Partial<DrafterConfig>[] = [{vocabSize:99},{hiddenSize:256},{heads:4},{kvHeads:2},{dtype:"bfloat16"},
    {quantization:"none"},{bits:8},{groupSize:64},{ropeTheta:10001},{ropeDimension:32},{tieEmbeddings:false},{draftHorizon:5}];
  for (const change of changes) assert.equal(validateMTPDrafterCompatibility(target,{...target,...change}),false);
  for (const change of [{vocabSize:NaN},{kvHeads:3},{dtype:"unknown"},{ropeTheta:Infinity},{draftHorizon:0}]) {
    const invalid = {...target,...change};
    assert.equal(validateMTPDrafterCompatibility(invalid,invalid),false);
  }
});

test("All decoder profiles require complete metadata and every tensor namespace", () => {
  for (const [family,p] of Object.entries(llmRegistry)) {
    const config: Record<string,unknown> = {model_type:family};
    const set = (path: string, value: unknown) => {
      const [parent,key] = path.split(".");
      if (!parent) throw Error("Empty config field");
      if (key) config[parent] = {...(config[parent] as object),[key]:value};
      else config[parent] = value;
    };
    for (const k of p.required) set(k,2);
    set(p.width,128);
    set(p.heads,8);
    set(p.kv,8);
    set(p.depth,1);
    set(p.vocabulary,256);
    set(p.rope, p.rope === "rotary_dim" ? 8 : 10000);
    if (family === "raon1_mini") Object.assign(config,{mla_use_nope:true,rope_parameters:null});
    if (family === "mellum") config.rope_parameters = {full_attention:{rope_theta:10000}};
    if (family === "k2_horizon") Object.assign(config,{num_experts:0,num_experts_per_tok:0});
    if (family === "nemotron_nas") config.block_configs = [{attention:{no_op:false,n_heads_in_group:4},ffn:{no_op:false}}];
    const weights = p.prefixes.map(prefix => prefix + "weight");
    assert.ok(admitLLM(config,weights),family);
    for (const key of Object.keys(config)) {
      if (key === "num_key_value_heads" && family === "nemotron_nas") continue;
      const incomplete = {...config};
      delete incomplete[key];
      assert.equal(admitLLM(incomplete,weights),false,family+" missing "+key);
    }
    for (const remove of weights) assert.equal(admitLLM(config,weights.filter(w => w !== remove)),false,family);
  }
});
