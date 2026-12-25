// Embedded so the bundled CLI can write it next to each job (specs/local-speech-routes.md). Python
// source of the local speech helper; its SHA-256 is recorded with every result.
export const SPEECH_HELPER_SOURCE = String.raw`# Orvlet local speech helper (specs/local-speech-routes.md). One JSON object per stdout line.
# Every network connection except loopback is refused before any model code is imported, so a route
# that tries to download (weights, tokenizers, language packs) fails instead of reaching the network.
import argparse, hashlib, importlib.util, inspect, json, os, random, socket, sys, time, wave


def emit(**kw):
    sys.stdout.write(json.dumps(kw) + "\n")
    sys.stdout.flush()


class NetworkRefused(OSError):
    pass


def _loopback(address):
    host = address[0] if isinstance(address, tuple) and address else address
    return isinstance(host, str) and (host in ("localhost", "::1") or host.startswith("127."))


_connect = socket.socket.connect
_connect_ex = socket.socket.connect_ex


def _guard(self, address):
    if self.family == getattr(socket, "AF_UNIX", None) or _loopback(address):
        return _connect(self, address)
    raise NetworkRefused("network access is disabled for the Orvlet speech helper")


def _guard_ex(self, address):
    if self.family == getattr(socket, "AF_UNIX", None) or _loopback(address):
        return _connect_ex(self, address)
    raise NetworkRefused("network access is disabled for the Orvlet speech helper")


socket.socket.connect = _guard
socket.socket.connect_ex = _guard_ex
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def require_packages(names, route_label):
    missing = [name for mod, name in names if importlib.util.find_spec(mod) is None]
    if missing:
        emit(
            event="error",
            code="missing-package",
            message="%s requires %s installed in this Python (%s); Orvlet never installs packages automatically or falls back to macOS system voices." % (route_label, ", ".join(missing), sys.executable),
        )
        sys.exit(4)


def apply_determinism(seed, temperature):
    deterministic = (seed is not None) or (temperature is not None and float(temperature) == 0.0)
    eff_seed = int(seed) if seed is not None else (0 if deterministic else None)
    if eff_seed is not None:
        random.seed(eff_seed)
        if importlib.util.find_spec("numpy") is not None:
            import numpy as np

            np.random.seed(eff_seed % (2**32))
        if importlib.util.find_spec("mlx") is not None:
            import mlx.core as mx

            mx.random.seed(eff_seed)
    return deterministic, eff_seed


def write_wav(path, audio, rate):
    import numpy as np

    pcm = (np.clip(np.asarray(audio, dtype=np.float32), -1.0, 1.0) * 32767.0).astype("<i2")
    tmp = path + ".part"
    with wave.open(tmp, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(rate))
        w.writeframes(pcm.tobytes())
    os.replace(tmp, path)
    return len(pcm) / float(rate)


def collect(results):
    import numpy as np

    parts = [np.asarray(r.audio, dtype=np.float32).reshape(-1) for r in results]
    if not parts:
        raise RuntimeError("the model produced no audio")
    audio = np.concatenate(parts)
    if audio.size == 0 or not np.isfinite(audio).all():
        raise RuntimeError("the model produced empty or non-finite audio")
    return audio


def kokoro(args):
    require_packages([("mlx", "mlx"), ("mlx_audio", "mlx-audio"), ("numpy", "numpy")], "Kokoro")
    if importlib.util.find_spec("misaki") is None or importlib.util.find_spec("en_core_web_sm") is None:
        emit(event="error", code="missing-package", message="Kokoro needs the misaki[en] package and the en_core_web_sm spaCy model installed in this Python.")
        sys.exit(4)
    # misaki's espeak-ng fallback (for words outside its dictionary) can end the whole process from
    # C when its library cannot find its data, so it is probed in a child first. When the probe fails
    # the fallback is turned off: Kokoro then skips out-of-dictionary words, and the result says so.
    espeak_ok = espeak_fallback_works()
    if not espeak_ok:
        import misaki.espeak as misaki_espeak

        class _NoFallback:
            def __init__(self, *a, **k):
                raise RuntimeError("espeak-ng is not usable in this Python")

        misaki_espeak.EspeakFallback = _NoFallback
    from mlx_audio.tts.utils import load_model

    deterministic, eff_seed = apply_determinism(args.seed, args.temperature)
    emit(event="start", weightsSha256=sha256(os.path.join(args.model_dir, "kokoro-v1_0.safetensors")), espeakFallback=espeak_ok)
    t0 = time.time()
    model = load_model(args.model_dir)
    loaded = time.time() - t0
    t = time.time()
    results = list(model.generate(text=args.text, voice=args.voice_file, speed=args.speed, lang_code=args.lang_code))
    audio = collect(results)
    seconds = write_wav(args.out, audio, model.sample_rate)
    emit(event="done", sampleRate=int(model.sample_rate), seconds=seconds, elapsed=time.time() - t, loadSeconds=loaded, espeakFallback=espeak_ok, deterministic=deterministic, seed=eff_seed)


def espeak_fallback_works():
    import subprocess

    probe = "from misaki import espeak; espeak.EspeakFallback(british=False)"
    try:
        done = subprocess.run([sys.executable, "-I", "-c", probe], capture_output=True, timeout=60)
    except Exception:
        return False
    return done.returncode == 0


def clone(args):
    require_packages([("mlx", "mlx"), ("mlx_audio", "mlx-audio"), ("numpy", "numpy")], "Qwen3-TTS Base")
    from mlx_audio.tts.utils import load_model

    deterministic, eff_seed = apply_determinism(args.seed, args.temperature)
    emit(event="start", weightsSha256=sha256(os.path.join(args.model_dir, "model.safetensors")), referenceSha256=sha256(args.ref_audio))
    t0 = time.time()
    model = load_model(args.model_dir)
    loaded = time.time() - t0
    t = time.time()
    results = list(model.generate(text=args.text, ref_audio=args.ref_audio, ref_text=args.ref_text))
    audio = collect(results)
    seconds = write_wav(args.out, audio, model.sample_rate)
    emit(event="done", sampleRate=int(model.sample_rate), seconds=seconds, elapsed=time.time() - t, loadSeconds=loaded, deterministic=deterministic, seed=eff_seed)


def design(args):
    require_packages([("mlx", "mlx"), ("mlx_audio", "mlx-audio"), ("numpy", "numpy")], "Qwen3-TTS VoiceDesign")
    # Qwen3-TTS VoiceDesign: the description is the instruction; each sample uses its own seed so the
    # previews differ and any one of them can be made again from its seed.
    import mlx.core as mx
    from mlx_audio.tts.utils import load_model

    emit(event="start", weightsSha256=sha256(os.path.join(args.model_dir, "model.safetensors")))
    t = time.time()
    model = load_model(args.model_dir)
    for index, seed in enumerate(args.seeds, start=1):
        mx.random.seed(seed)
        results = list(model.generate(text=args.text, instruct=args.description, lang_code=args.design_language))
        audio = collect(results)
        out = os.path.join(args.out_dir, "sample-%d.wav" % index)
        seconds = write_wav(out, audio, model.sample_rate)
        emit(event="sample", index=index, seed=seed, file=out, sampleRate=int(model.sample_rate), seconds=seconds)
    emit(event="done", sampleRate=int(model.sample_rate), elapsed=time.time() - t)


def sensevoice(args):
    require_packages([("mlx", "mlx"), ("mlx_audio", "mlx-audio")], "SenseVoice")
    from mlx_audio.stt import load

    emit(event="start", weightsSha256=sha256(os.path.join(args.model_dir, "model.safetensors")))
    t = time.time()
    model = load(args.model_dir)
    result = model.generate(args.audio, language=args.language, use_itn=True)
    segments = getattr(result, "segments", None) or []
    first = segments[0] if segments and isinstance(segments[0], dict) else {}
    emit(
        event="transcript",
        text=str(getattr(result, "text", "") or "").strip(),
        language=str(getattr(result, "language", "") or first.get("language", "") or ""),
        emotion=str(first.get("emotion", "") or ""),
        audioEvent=str(first.get("event", "") or ""),
        elapsed=time.time() - t,
    )


def _resolve_zonos2_dac(model_dir, dac_repo_id):
    parent = os.path.dirname(os.path.abspath(model_dir))
    slug = dac_repo_id.replace("/", "--")
    for candidate in (
        os.path.join(model_dir, "dac"),
        os.path.join(parent, slug),
        os.path.join(parent, os.path.basename(dac_repo_id)),
    ):
        if os.path.isfile(os.path.join(candidate, "config.json")) and os.path.isfile(os.path.join(candidate, "model.safetensors")):
            return candidate
    try:
        from huggingface_hub import snapshot_download

        return snapshot_download(repo_id=dac_repo_id, allow_patterns=["*.safetensors", "*.json"], local_files_only=True)
    except Exception:
        return None


def _load_local_dac(dac_dir):
    import mlx.core as mx
    from mlx_audio.codec.models.descript import DAC

    with open(os.path.join(dac_dir, "config.json"), "r", encoding="utf-8") as f:
        cfg = json.load(f)
    dac = DAC(**cfg)
    weights = mx.load(os.path.join(dac_dir, "model.safetensors"), format="safetensors")
    dac.load_weights(list(weights.items()))
    mx.eval(dac.parameters())
    dac.eval()
    return dac


def mlxtts(args):
    require_packages([("mlx", "mlx"), ("mlx_audio", "mlx-audio"), ("numpy", "numpy")], "mlxtts")
    cfg = {}
    cfg_path = os.path.join(args.model_dir, "config.json")
    if os.path.isfile(cfg_path):
        try:
            with open(cfg_path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
        except Exception:
            cfg = {}
    arch = str(cfg.get("model_type") or cfg.get("architecture") or "").strip()
    if arch in ("voxcpm2", "fish_qwen3_omni"):
        require_packages([("transformers", "transformers")], arch)
    elif arch == "indextts":
        require_packages([("sentencepiece", "sentencepiece")], "IndexTTS")
    dac_dir = None
    if arch == "zonos2":
        dac_repo = str(cfg.get("dac_model_id") or "mlx-community/descript-audio-codec-44khz")
        dac_dir = _resolve_zonos2_dac(args.model_dir, dac_repo)
        if not dac_dir:
            emit(
                event="error",
                code="missing-dependency",
                message="Zonos 2 requires the local Descript Audio Codec checkpoint (%s) in %s/dac, beside the model folder as %s, or in the local Hugging Face cache; network downloads are disabled." % (dac_repo, args.model_dir, dac_repo.replace("/", "--")),
            )
            sys.exit(4)

    from mlx_audio.tts.utils import load_model

    deterministic, eff_seed = apply_determinism(args.seed, args.temperature)
    t = time.time()
    model = load_model(args.model_dir)
    if arch == "zonos2" and dac_dir and getattr(model, "_dac", None) is None:
        model._dac = _load_local_dac(dac_dir)
    loaded = time.time() - t
    weights = sorted(f for f in os.listdir(args.model_dir) if f.endswith(".safetensors"))
    emit(event="start", weightsSha256=sha256(os.path.join(args.model_dir, weights[0])) if weights else "", loadSeconds=loaded, architecture=arch)
    t = time.time()
    kw = {"ref_audio": args.ref_audio} if args.ref_audio else {}
    if args.ref_text:
        kw["ref_text"] = args.ref_text

    sig_params = set()
    try:
        sig_params = set(inspect.signature(model.generate).parameters.keys())
    except Exception:
        sig_params = set()

    if arch == "indextts" and args.temperature is not None:
        from mlx_audio.lm.sample_utils import make_sampler

        temp_val = float(args.temperature)
        kw["sampler"] = make_sampler(temp=temp_val, top_k=0 if temp_val == 0.0 else 30)
    elif arch == "voxcpm2" and args.temperature is not None and hasattr(model, "feat_decoder") and hasattr(model.feat_decoder, "sample"):
        # VoxCPM2 uses Conditional Flow Matching (CFM): scaling initial Gaussian noise z0 by 0.0
        # collapses the ODE to degenerate silence. Keep standard-normal prior scale (1.0) under
        # deterministic mx.random.seed(eff_seed) when temperature <= 0 so output is both bit-identical
        # and intelligible.
        temp_val = float(args.temperature)
        if temp_val > 0.0:
            orig_sample = model.feat_decoder.sample
            model.feat_decoder.sample = lambda *a, **k: orig_sample(*a, **{**k, "temperature": temp_val})
    else:
        if args.temperature is not None and "temperature" in sig_params:
            kw["temperature"] = float(args.temperature)
        if eff_seed is not None and "seed" in sig_params:
            kw["seed"] = int(eff_seed)

    if deterministic and eff_seed is not None:
        apply_determinism(eff_seed, args.temperature)
    results = list(model.generate(text=args.text, **kw))
    audio = collect(results)
    seconds = write_wav(args.out, audio, model.sample_rate)
    emit(
        event="done",
        sampleRate=int(model.sample_rate),
        seconds=seconds,
        elapsed=time.time() - t,
        loadSeconds=loaded,
        architecture=arch,
        deterministic=deterministic,
        seed=eff_seed,
        temperature=float(args.temperature) if args.temperature is not None else None,
    )


def indextts2(args):
    require_packages([("mlx", "mlx"), ("numpy", "numpy"), ("yaml", "PyYAML"), ("sentencepiece", "sentencepiece")], "IndexTTS2")
    has_mlx_indextts = importlib.util.find_spec("mlx_indextts") is not None
    has_mlx_audio_v2 = importlib.util.find_spec("mlx_audio.tts.models.indextts2") is not None
    if not has_mlx_indextts and not has_mlx_audio_v2:
        mlx_audio_ver = "not installed"
        if importlib.util.find_spec("mlx_audio") is not None:
            import importlib.metadata as meta

            try:
                mlx_audio_ver = meta.version("mlx-audio")
            except Exception:
                mlx_audio_ver = "installed"
        emit(
            event="error",
            code="missing-package",
            message="IndexTTS2 (%s/config.yaml) requires an IndexTTS2 MLX runtime package (mlx-indextts or mlx-audio with indextts2 support) in this Python; mlx-audio %s supports IndexTTS v1 (--route indextts) only. Orvlet never fakes synthesis or falls back to macOS system voices." % (args.model_dir, mlx_audio_ver),
        )
        sys.exit(4)

    deterministic, eff_seed = apply_determinism(args.seed, args.temperature)
    weights = sorted(f for f in os.listdir(args.model_dir) if f.endswith(".safetensors"))
    t0 = time.time()
    if has_mlx_audio_v2:
        from mlx_audio.tts.utils import load_model

        model = load_model(args.model_dir)
        loaded = time.time() - t0
        emit(event="start", weightsSha256=sha256(os.path.join(args.model_dir, weights[0])) if weights else "", loadSeconds=loaded, architecture="indextts2")
        t = time.time()
        kw = {"ref_audio": args.ref_audio} if args.ref_audio else {}
        if args.temperature is not None:
            kw["temperature"] = float(args.temperature)
        results = list(model.generate(text=args.text, **kw))
        audio = collect(results)
        rate = int(getattr(model, "sample_rate", 22050))
    else:
        import mlx_indextts

        engine = mlx_indextts.IndexTTS2(model_dir=args.model_dir)
        loaded = time.time() - t0
        emit(event="start", weightsSha256=sha256(os.path.join(args.model_dir, weights[0])) if weights else "", loadSeconds=loaded, architecture="indextts2")
        t = time.time()
        out_res = engine.infer(spk_audio_prompt=args.ref_audio, text=args.text, temperature=float(args.temperature) if args.temperature is not None else 0.8)
        audio, rate = (out_res[1], int(out_res[0])) if isinstance(out_res, tuple) else (out_res, int(getattr(engine, "sample_rate", 22050)))
    seconds = write_wav(args.out, audio, rate)
    emit(
        event="done",
        sampleRate=rate,
        seconds=seconds,
        elapsed=time.time() - t,
        loadSeconds=loaded,
        architecture="indextts2",
        deterministic=deterministic,
        seed=eff_seed,
        temperature=float(args.temperature) if args.temperature is not None else None,
    )


def maya2_converted(args):
    # mlx-audio's conversion (for example aruntemme/maya2-native-mlx-8bit); the Mimi codec comes from the local HF cache only.
    import mlx.core as mx, numpy as np
    from mlx_audio.tts.utils import load_model
    t = time.time(); model = load_model(args.model_dir); loaded = time.time() - t
    emit(event="start", weightsSha256=sha256(os.path.join(args.model_dir, "model.safetensors")), loadSeconds=loaded, layout="mlx-audio")
    seed = args.maya_seed if args.maya_seed is not None else args.seed
    if seed is not None: mx.random.seed(int(seed))
    t = time.time(); chunks = [np.asarray(result.audio, dtype=np.float32).reshape(-1) for result in model.generate(args.text, voice=args.maya_voice, lang_code=args.maya_lang)]
    if not chunks: raise RuntimeError("Maya 2 produced no audio")
    rate = int(model.sample_rate); seconds = write_wav(args.out, np.concatenate(chunks), rate)
    emit(event="done", sampleRate=rate, seconds=seconds, elapsed=time.time() - t, loadSeconds=loaded, frames=int(round(seconds * 12.5)), voice=args.maya_voice, language=args.maya_lang, layout="mlx-audio")


def maya2(args):
    require_packages([("mlx", "mlx"), ("mlx_lm", "mlx-lm"), ("mlx_audio", "mlx-audio"), ("transformers", "transformers"), ("numpy", "numpy")], "Maya 2 Native")
    if os.path.isfile(os.path.join(args.model_dir, "model.safetensors")): return maya2_converted(args)  # converted layout
    spec = importlib.util.spec_from_file_location("maya2_mlx", os.path.join(os.path.dirname(os.path.abspath(__file__)), "maya2_mlx.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    t = time.time()
    engine = module.Maya2(args.model_dir, args.mimi_file)
    loaded = time.time() - t
    weights = sorted(f for f in os.listdir(args.model_dir) if f.endswith(".safetensors"))
    emit(event="start", weightsSha256=sha256(os.path.join(args.model_dir, weights[0])) if weights else "", loadSeconds=loaded)
    t = time.time()
    eff_seed = args.maya_seed if args.maya_seed is not None else args.seed
    audio = engine.synthesize(args.text, args.maya_lang, args.maya_voice, eff_seed)
    seconds = write_wav(args.out, audio, module.SAMPLE_RATE)
    emit(event="done", sampleRate=module.SAMPLE_RATE, seconds=seconds, elapsed=time.time() - t, loadSeconds=loaded, frames=engine.last["frames"], voice=args.maya_voice, language=args.maya_lang)


def mlxstt(args):
    import inspect
    require_packages([("mlx", "mlx"), ("mlx_audio", "mlx-audio")], "mlxstt")
    from mlx_audio.stt import load

    weights = sorted(f for f in os.listdir(args.model_dir) if f.endswith(".safetensors"))
    emit(event="start", weightsSha256=sha256(os.path.join(args.model_dir, weights[0])) if weights else "")
    t = time.time()
    model = load(args.model_dir)
    loaded = time.time() - t
    t = time.time()
    gen_kwargs = {}
    requested_lang = (getattr(args, "language", None) or "").strip()
    if requested_lang and requested_lang != "auto":
        try:
            sig = inspect.signature(model.generate)
            if "language" in sig.parameters or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            ):
                gen_kwargs["language"] = requested_lang
        except (TypeError, ValueError):
            pass
    result = model.generate(args.audio, **gen_kwargs)
    detected_lang = str(getattr(result, "language", "") or "").strip()
    reported_lang = detected_lang or ("" if not requested_lang or requested_lang == "auto" else requested_lang)
    emit(event="transcript", text=str(getattr(result, "text", "") or "").strip(), language=reported_lang, emotion="", audioEvent="", elapsed=time.time() - t, loadSeconds=loaded)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--task", required=True, choices=["kokoro", "clone", "design", "sensevoice", "mlxtts", "mlxstt", "maya2", "indextts2"])
    p.add_argument("--model-dir", required=True)
    p.add_argument("--text")
    p.add_argument("--out")
    p.add_argument("--voice-file")
    p.add_argument("--speed", type=float, default=1.0)
    p.add_argument("--lang-code", default="a")
    p.add_argument("--maya-voice", default="Ahana")
    p.add_argument("--maya-lang", default="hi")
    p.add_argument("--maya-seed", type=int, default=None)
    p.add_argument("--mimi-file")
    p.add_argument("--ref-audio")
    p.add_argument("--ref-text")
    p.add_argument("--temperature", type=float, default=None)
    p.add_argument("--seed", type=int, default=None)
    p.add_argument("--audio")
    p.add_argument("--language", default="auto")
    p.add_argument("--description")
    p.add_argument("--design-language", default="english")
    p.add_argument("--out-dir")
    p.add_argument("--seeds", type=lambda v: [int(x) for x in v.split(",")], default=[0])
    args = p.parse_args()
    try:
        {"kokoro": kokoro, "clone": clone, "design": design, "sensevoice": sensevoice, "mlxtts": mlxtts, "mlxstt": mlxstt, "maya2": maya2, "indextts2": indextts2}[args.task](args)
    except NetworkRefused as e:
        emit(event="error", code="network-refused", message=str(e))
        sys.exit(5)
    except Exception as e:
        emit(event="error", code="model-failed", message=(type(e).__name__ + ": " + str(e))[:2000])
        sys.exit(3)


main()
`;
