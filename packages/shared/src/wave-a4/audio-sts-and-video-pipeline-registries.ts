function positive(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0;
}

type Mode = "duplex" | "turn-based" | "offline";
function audio(rate: number, mode: Mode, frontend: string, seconds: number, tokenizer: boolean) {
  return { rate, mode, frontend, seconds, tokenizer };
}

// Duration limits apply to one admitted window, including streaming windows.
export const audioRegistry = {
  moshi: audio(24000, "duplex", "mimi", 120, true),
  lfm_audio: audio(16000, "turn-based", "mimi", 120, true),
  lfm3_audio: audio(24000, "duplex", "mimi", 120, true),
  nemotron_voicechat: audio(24000, "duplex", "audio-codec", 120, true),
  mimo_audio: audio(24000, "duplex", "mimo-tokenizer", 120, true),
  ming_v3_audio: audio(24000, "turn-based", "audio-tokenizer", 120, true),
  step_audio_2: audio(24000, "turn-based", "step-audio-tokenizer", 120, true),
  sam_audio: audio(48000, "offline", "dac-vae", 300, true),
  deepfilternet: audio(48000, "offline", "stft", 300, false),
  mel_roformer: audio(44100, "offline", "stft", 300, false),
  mossformer2_se: audio(48000, "offline", "stft", 300, false),
  minimax_music3: audio(44100, "offline", "music-codec", 300, true),
  stable_audio_3: audio(44100, "offline", "audio-vae", 300, true),
  native_yue2: audio(44100, "offline", "music-codec", 300, true),
};
export interface AudioRequest {
  rate: number; mode: Mode; frontend: string; tokenizerSize?: number;
  samples: number; channels: number; modelBytes: number; workspaceBytes: number; availableBytes: number;
}
export function admitAudio(family: string, r: AudioRequest): boolean {
  if (!Object.hasOwn(audioRegistry, family)) return false;
  const p = audioRegistry[family as keyof typeof audioRegistry];
  if (r.rate !== p.rate || r.mode !== p.mode || r.frontend !== p.frontend ||
      (p.tokenizer && !positive(r.tokenizerSize ?? 0))) return false;
  if (![r.samples, r.modelBytes, r.workspaceBytes, r.availableBytes].every(positive) ||
      ![1, 2].includes(r.channels) || r.samples > p.seconds * p.rate) return false;
  const resident = r.modelBytes + r.workspaceBytes + 4 * r.samples * r.channels;
  return Number.isSafeInteger(resident) && resident <= r.availableBytes;
}

function vae(spatial: number, temporal: number, channels: number) {
  return { spatial, temporal, channels };
}
export const videoRegistry = {
  ltx_video: [vae(32, 8, 128)], ltx_2: [vae(32, 8, 128)],
  "wan2.1": [vae(8, 4, 16)], "wan2.2": [vae(8, 4, 16), vae(16, 4, 48)],
  hunyuan_video: [vae(8, 4, 16)], cogvideox: [vae(8, 4, 16)], mochi: [vae(8, 6, 12)],
  videox_fun: [vae(8, 4, 16), vae(16, 4, 48)],
};
export interface VideoRequest {
  width: number; height: number; frames: number; spatial: number; temporal: number; channels: number;
  cfg: number; steps: number; latentElementBytes: number; transformerBytes: number;
  workspaceBytes: number; headroomBytes: number;
}
export function planVideo(family: string, r: VideoRequest) {
  if (!Object.hasOwn(videoRegistry, family)) return null;
  const variants = videoRegistry[family as keyof typeof videoRegistry];
  if (!variants.some(p => p.spatial === r.spatial && p.temporal === r.temporal && p.channels === r.channels)) return null;
  if (![r.width, r.height, r.frames, r.steps, r.transformerBytes, r.workspaceBytes, r.headroomBytes].every(positive) ||
      r.width % r.spatial || r.height % r.spatial || (r.frames - 1) % r.temporal ||
      !Number.isFinite(r.cfg) || r.cfg < 1 || r.cfg > 30 || r.steps > 200 || ![2,4].includes(r.latentElementBytes)) return null;
  const latentFrames = 1 + (r.frames - 1) / r.temporal;
  const latentBytes = (r.width / r.spatial) * (r.height / r.spatial) * latentFrames * r.channels * r.latentElementBytes;
  // State and denoiser output, plus a second prediction when guidance is enabled.
  const residentBytes = r.transformerBytes + r.workspaceBytes + latentBytes * (r.cfg > 1 ? 3 : 2);
  if (!Number.isSafeInteger(residentBytes) || residentBytes > r.headroomBytes) return null;
  return { latentFrames, latentBytes, residentBytes };
}
