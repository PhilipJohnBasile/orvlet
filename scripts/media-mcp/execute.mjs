import { rename, rm } from "node:fs/promises";
import { TOOLS, validate } from "./contracts.mjs";
import { PLANS } from "./plan.mjs";
import { MediaError, resolveInput, resolveOutput } from "./run.mjs";
import { verifyOutput } from "./verify.mjs";

function failure(tool, error, extra = {}) {
  const code = error instanceof MediaError || error?.code ? error.code : "internal";
  return { ok: false, tool, verified: false, checks: [], measured: {}, error: { code, message: error.message }, ...extra };
}

function applyOverride(expect, v = {}) {
  const e = { ...expect };
  if (v.expect_duration_seconds !== undefined) e.duration = v.expect_duration_seconds;
  if (v.duration_tolerance_seconds !== undefined) e.durationTolerance = v.duration_tolerance_seconds;
  if (v.expect_video_codec) e.videoCodec = v.expect_video_codec;
  if (v.expect_audio_codec) e.audioCodec = v.expect_audio_codec;
  return e;
}

export async function executeTool(name, args) {
  const def = TOOLS.find((t) => t.name === name);
  if (!def) throw new MediaError("unknown_tool", `Unknown tool ${name}`);
  let partial = null;
  try {
    validate(def.inputSchema, args ?? {});
    const inputs = await Promise.all((args.inputs ?? [args.input]).map(resolveInput));
    const out = await resolveOutput(args.output, args.overwrite === true);
    partial = out.partial;
    const expect = applyOverride(await PLANS[name](args, inputs, partial), args.verify);
    const v = await verifyOutput(partial, expect);
    if (!v.pass) {
      await rm(partial, { force: true });
      return failure(name, new MediaError("verify_failed", "Output probe did not match the contract; the output was discarded."), { checks: v.checks, measured: v.measured });
    }
    await rename(partial, out.target);
    partial = null;
    return { ok: true, tool: name, output: out.target, verified: true, checks: v.checks, measured: v.measured };
  } catch (e) {
    if (partial) await rm(partial, { force: true });
    return failure(name, e);
  }
}
