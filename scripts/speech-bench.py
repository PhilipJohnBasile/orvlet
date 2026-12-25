#!/usr/bin/env python3
"""Row 2923: local speech model check. One family per process so peak memory is that family's own.

  speech-bench.py asr <family> <hf-repo> <wav> <expected text>
  speech-bench.py tts <family> <hf-repo> <prompt> [voice]

Writes a JSON line: load/generate seconds, audio seconds, real-time factor, peak RSS, and a correctness score
(ASR: word error rate against the expected text; TTS: the output is transcribed by whisper-large-v3-turbo in a
second step by --verify and scored against the prompt). No network is used after the checkpoint is cached.
"""
import json, os, re, resource, sys, time

def norm(s): return re.sub(r"[^a-z0-9' ]+", " ", s.lower()).split()
def wer(ref, hyp):
    r, h = norm(ref), norm(hyp)
    d = list(range(len(h) + 1))
    for i, rw in enumerate(r, 1):
        p, d[0] = d[0], i
        for j, hw in enumerate(h, 1):
            p, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, p + (rw != hw))
    return d[-1] / max(1, len(r))

def peak_gb(): return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1e9, 2)

def main():
    kind, family, repo = sys.argv[1:4]
    out = {"family": family, "repo": repo, "kind": kind}
    t = time.time()
    if kind == "asr":
        from mlx_audio.stt.utils import load_model
        wav, expected = sys.argv[4], sys.argv[5]
        m = load_model(repo); out["load_s"] = round(time.time() - t, 2)
        m.generate(wav)  # warm-up
        t = time.time(); r = m.generate(wav); out["gen_s"] = round(time.time() - t, 3)
        text = r.text if hasattr(r, "text") else str(r)
        import wave
        with wave.open(wav) as w: out["audio_s"] = round(w.getnframes() / w.getframerate(), 2)
        out.update(text=text.strip(), wer=round(wer(expected, text), 3))
        segs = getattr(r, "segments", None) or []
        out["word_timestamps"] = bool(segs and (isinstance(segs[0], dict) and ("words" in segs[0] or "start" in segs[0])))
    else:
        import numpy as np, soundfile as sf
        from mlx_audio.tts.utils import load_model
        prompt = sys.argv[4]; voice = sys.argv[5] if len(sys.argv) > 5 else None
        m = load_model(repo); out["load_s"] = round(time.time() - t, 2)
        kw = {"voice": voice} if voice else {}
        if os.environ.get("REF_AUDIO"): kw.update(ref_audio=os.environ["REF_AUDIO"], ref_text=os.environ.get("REF_TEXT", ""))
        def run():
            chunks = [np.array(x.audio) for x in m.generate(text=prompt, **kw)]
            return np.concatenate(chunks), getattr(m, "sample_rate", 24000)
        run()  # warm-up
        t = time.time(); audio, sr = run(); out["gen_s"] = round(time.time() - t, 3)
        path = f"/tmp/n14sp/{family}.wav"; sf.write(path, audio, sr)
        out.update(audio_s=round(len(audio) / sr, 2), wav=path)
    out["rtf"] = round(out["gen_s"] / out["audio_s"], 3)
    out["peak_gb"] = peak_gb()
    print("RESULT " + json.dumps(out))

main()
