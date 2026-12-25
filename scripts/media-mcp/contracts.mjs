const path = (description) => ({ type: "string", minLength: 1, maxLength: 4096, description });
const overwrite = { type: "boolean", default: false, description: "Replace an existing output file." };
const verify = {
  type: "object",
  additionalProperties: false,
  description: "Override the derived expectations the output is probed against.",
  properties: {
    expect_duration_seconds: { type: "number", minimum: 0 },
    duration_tolerance_seconds: { type: "number", minimum: 0, maximum: 60, default: 0.25 },
    expect_video_codec: { type: "string", minLength: 1, maxLength: 32 },
    expect_audio_codec: { type: "string", minLength: 1, maxLength: 32 },
  },
};
const num = (minimum, maximum, extra = {}) => ({ type: "number", minimum, maximum, ...extra });
const int = (minimum, maximum, extra = {}) => ({ type: "integer", minimum, maximum, ...extra });

const resultSchema = {
  type: "object",
  required: ["ok", "tool", "verified", "checks", "measured"],
  properties: {
    ok: { type: "boolean" },
    tool: { type: "string" },
    output: { type: "string", description: "Absolute path of the written file; absent on failure." },
    verified: { type: "boolean", description: "True only when every probe check passed." },
    checks: {
      type: "array",
      items: {
        type: "object",
        required: ["name", "expected", "actual", "pass"],
        properties: { name: { type: "string" }, expected: {}, actual: {}, pass: { type: "boolean" } },
      },
    },
    measured: { type: "object", description: "ffprobe values and, for normalize, ebur128 loudness of the output." },
    error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } },
  },
};

const tool = (name, description, properties, required, contract) => ({
  name,
  description,
  inputSchema: { type: "object", additionalProperties: false, required: [...required, "output"], properties: { ...properties, output: path("Output path inside the workspace."), overwrite, verify } },
  outputSchema: resultSchema,
  contract: { verifies: ["duration", "streams"], ...contract },
});

const AUDIO_EXT = ".mp3, .wav, .flac, .m4a, .aac, .opus, .ogg";
const ANY_EXT = `.mp4, .mov, .m4v, .mkv, .webm, ${AUDIO_EXT}`;

export const TOOLS = [
  tool("media_trim", "Cut a time range out of a clip (re-encoded, frame accurate).", {
    input: path("Input media file."),
    start_seconds: num(0, 86400, { default: 0 }),
    end_seconds: num(0, 86400, { description: "Exclusive end; give this or duration_seconds." }),
    duration_seconds: num(0.01, 86400),
  }, ["input"], {
    inputs: "One media file; start_seconds plus exactly one of end_seconds or duration_seconds.",
    outputs: `File with extension in ${ANY_EXT}; codecs chosen from the extension; same stream kinds as the input.`,
    constraints: ["Range must overlap the input; an end past the input end is clamped.", "Audio-only output extensions require an audio-only input."],
    verifies: ["duration = min(end, input duration) - start within tolerance", "stream kinds equal the input", "codecs match the extension"],
  }),
  tool("media_concat", "Join clips end to end (re-encoded).", {
    inputs: { type: "array", minItems: 2, maxItems: 16, items: path("Input media file."), description: "Clips in order." },
  }, ["inputs"], {
    inputs: "2-16 files that all have the same stream kinds (all with video or all audio-only; audio present in all or none).",
    outputs: `File with extension in ${ANY_EXT}; video is fitted to the first clip's size, audio is 48 kHz stereo.`,
    constraints: ["Mixed stream kinds are rejected.", "Output audio-only extensions require audio-only inputs."],
    verifies: ["duration = sum of input durations within tolerance", "stream kinds", "codecs match the extension"],
  }),
  tool("media_resize", "Scale video to a new size, keeping other streams.", {
    input: path("Input video file."),
    width: int(2, 8192),
    height: int(2, 8192),
  }, ["input"], {
    inputs: "One video file; width and/or height (an omitted side keeps the aspect ratio, rounded to even).",
    outputs: "Video file (.mp4, .mov, .m4v, .mkv, .webm) of exactly the requested size.",
    constraints: ["At least one of width/height is required.", "Explicit sizes must be even.", "Input must contain video."],
    verifies: ["width and height equal the request (or the even-rounded aspect value)", "duration equals the input", "codecs match the extension"],
  }),
  tool("media_transcode", "Re-encode to another container/codec chosen by the output extension.", {
    input: path("Input media file."),
    video_crf: int(0, 51, { default: 23, description: "Quality for h264/vp9 video; lower is better." }),
    audio_bitrate_kbps: int(32, 512, { default: 128 }),
  }, ["input"], {
    inputs: "One media file.",
    outputs: `File with extension in ${ANY_EXT}. mp4/mov/m4v/mkv: h264+aac; webm: vp9+opus; mp3, wav (pcm_s16le), flac, m4a/aac, opus/ogg.`,
    constraints: ["Dropping video requires media_extract_audio.", "Video output needs a video input."],
    verifies: ["duration equals the input within tolerance", "stream kinds equal the input", "codecs match the extension"],
  }),
  tool("media_loudness_normalize", "Normalize integrated loudness (two-pass EBU R128 loudnorm).", {
    input: path("Input media file with audio."),
    target_lufs: num(-70, -5, { default: -16 }),
    true_peak_dbtp: num(-9, 0, { default: -1.5 }),
    loudness_range_lu: num(1, 20, { default: 11 }),
    loudness_tolerance_lu: num(0.1, 6, { default: 1 }),
  }, ["input"], {
    inputs: "One media file with an audio stream.",
    outputs: `File with extension in ${ANY_EXT}; video is stream-copied; audio is re-encoded at the input sample rate.`,
    constraints: ["Input must contain audio.", "Very short or very quiet clips may not reach the target; that is reported as a failed verify."],
    verifies: ["integrated loudness measured with ebur128 within loudness_tolerance_lu of target_lufs", "duration equals the input", "audio present"],
  }),
  tool("media_extract_audio", "Extract the audio track to an audio file.", {
    input: path("Input media file with audio."),
    audio_bitrate_kbps: int(32, 512, { default: 128 }),
  }, ["input"], {
    inputs: "One media file with an audio stream.",
    outputs: `Audio file with extension in ${AUDIO_EXT}.`,
    constraints: ["Input must contain audio.", "Output must be an audio extension."],
    verifies: ["no video stream", "audio present with the extension's codec", "duration equals the input"],
  }),
];

export function listedTools() {
  return TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    outputSchema: t.outputSchema,
    _meta: { "orvlet/contract": { version: 1, ...t.contract } },
  }));
}

export function validate(schema, value, at = "arguments") {
  const fail = (m) => {
    throw Object.assign(new Error(`${at}: ${m}`), { code: "bad_arguments" });
  };
  if (schema.type === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) fail("must be an object");
    for (const k of schema.required ?? []) if (value[k] === undefined) fail(`missing required "${k}"`);
    for (const [k, v] of Object.entries(value)) {
      const s = schema.properties?.[k];
      if (!s) {
        if (schema.additionalProperties === false) fail(`unknown property "${k}"`);
        continue;
      }
      validate(s, v, `${at}.${k}`);
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) fail("must be an array");
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) fail(`needs ${schema.minItems}-${schema.maxItems} items`);
    value.forEach((v, i) => validate(schema.items, v, `${at}[${i}]`));
  } else if (schema.type === "string") {
    if (typeof value !== "string") fail("must be a string");
    if (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity)) fail("length out of range");
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean") fail("must be a boolean");
  } else if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) fail("must be a finite number");
    if (schema.type === "integer" && !Number.isInteger(value)) fail("must be an integer");
    if (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) fail(`must be within ${schema.minimum}..${schema.maximum}`);
  }
}
