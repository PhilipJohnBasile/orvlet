// Design outputs beyond app screens (specs/design-mode.md, row 2895). Pure helpers: output kinds, social size
// presets, the steer message with the kind's quality bar, experimental code-powered starters, and the frame
// size read from a file's `orvlet-output` meta tag.
import type { DesignDevicePreset, DesignDocumentKind } from "@orvlet/shared/design-canvas";

export type DesignOutputKind = "wireframe" | "landing" | "social" | "deck" | "shader" | "three" | "voice" | "local-ai";
export type ExperimentalOutputKind = Extract<DesignOutputKind, "shader" | "three" | "voice" | "local-ai">;

export interface SocialPreset {
  id: string;
  label: string;
  width: number;
  height: number;
}

export const SOCIAL_PRESETS: readonly SocialPreset[] = [
  { id: "1080x1080", label: "Square post 1080x1080", width: 1080, height: 1080 },
  { id: "1200x630", label: "Link card 1200x630", width: 1200, height: 630 },
  { id: "1080x1920", label: "Story 1080x1920", width: 1080, height: 1920 },
];

export const DESIGN_OUTPUT_LABELS: Readonly<Record<DesignOutputKind, string>> = {
  wireframe: "Wireframe",
  landing: "Landing page",
  social: "Social asset",
  deck: "Pitch deck",
  shader: "Shader (experimental)",
  three: "3D scene (experimental)",
  voice: "Voice (experimental)",
  "local-ai": "Local AI (experimental)",
};

export const EXPERIMENTAL_OUTPUT_KINDS: readonly ExperimentalOutputKind[] = ["shader", "three", "voice", "local-ai"];
export const OUTPUT_KINDS: readonly DesignOutputKind[] = ["wireframe", "landing", "social", "deck", ...EXPERIMENTAL_OUTPUT_KINDS];

export function isExperimentalOutput(kind: DesignOutputKind): kind is ExperimentalOutputKind {
  return (EXPERIMENTAL_OUTPUT_KINDS as readonly string[]).includes(kind);
}

/** The existing starter kind that carries each output. */
export function documentKindFor(kind: DesignOutputKind): DesignDocumentKind {
  return kind === "deck" ? "slides" : "prototype";
}

export function socialPreset(id: string | undefined): SocialPreset {
  return SOCIAL_PRESETS.find((preset) => preset.id === id) ?? SOCIAL_PRESETS[0]!;
}

/** The value of the output meta tag the agent is asked to write. */
export function outputTag(kind: DesignOutputKind, social?: SocialPreset): string {
  if (kind === "social") return `social-${(social ?? SOCIAL_PRESETS[0]!).id}`;
  return isExperimentalOutput(kind) ? `experimental-${kind}` : kind;
}

const QUALITY_BAR: Readonly<Record<DesignOutputKind, string>> = {
  wireframe:
    "Greyscale only: use no hue anywhere, only black, white and greys. Draw boxes, lines and labelled placeholders instead of imagery, with a clear layout hierarchy and short annotations for behaviour. No brand colour, no photos, no decorative effects.",
  landing:
    "A single scrolling page with a hero (headline, one-line value, primary call to action), proof (logos or quotes), three or four features, a closing call to action and a footer. Responsive from phone to desktop, readable body text, one accent colour, real copy instead of lorem ipsum.",
  social:
    "Exactly one focal point, a headline readable at thumbnail size, high contrast, generous safe margins (at least 5% on every side) and no more than two type sizes. The page body must be exactly the target size with overflow hidden.",
  deck:
    "A Markdown deck with slides separated by lines that are exactly ---. Each slide has a single idea, a short heading and at most four short bullets; open with the title and the problem, then the solution, evidence, plan and the ask. The slides are 16:9 and are shown with Present mode.",
  shader:
    "An animated WebGL fragment shader on a full-bleed canvas with one line of overlaid copy and a hint on how to interact. Keep the code small and self-contained: shaders in script strings, no remote resources and no fetch. Provide a static gradient fallback when WebGL is unavailable, and honour prefers-reduced-motion by pausing animation.",
  three:
    "A three-dimensional object drawn in the page with WebGL or a canvas projection, turning slowly under a light, with depth-sorted faces or real depth testing. One focal object, generous space, one line of copy. Keep the geometry in code, no model files, no remote resources.",
  voice:
    "A page that speaks a short, genuinely useful script with the Mac's built-in Web Speech voices (speechSynthesis), with Play, Pause and Stop, a voice picker and a visible transcript. Never request the microphone, never record, and say on the page that speech is synthesised locally and nothing is recorded.",
  "local-ai":
    "A page whose demo runs a tiny model entirely inside the page: weights are embedded as plain data and inference is a few lines of arithmetic. Show the model's output live, label it as running locally with no network, and never call fetch, a remote API or the app. Keep the page useful without the demo.",
};

export function buildDesignOutputRequest(
  kind: DesignOutputKind,
  relativePath: string,
  brief: string,
  social?: SocialPreset,
): string {
  const lines = [`Design a ${DESIGN_OUTPUT_LABELS[kind].toLowerCase()} in ${relativePath}, replacing the starter content in place.`, "", `Quality bar: ${QUALITY_BAR[kind]}`];
  if (kind === "social") {
    const preset = social ?? SOCIAL_PRESETS[0]!;
    lines.push("", `Target size: ${preset.width}x${preset.height} pixels (${preset.label}).`);
  }
  if (kind !== "deck") {
    const scriptRule = isExperimentalOutput(kind)
      ? "Inline scripts are allowed for this experimental output, but they must stay self-contained: no src=, no fetch, no remote URL, no eval, and nothing may leave this page."
      : "Keep it a single self-contained HTML file with no scripts and no remote references.";
    lines.push("", `Put <meta name="orvlet-output" content="${outputTag(kind, social)}"> in the head. ${scriptRule}`);
  }
  if (isExperimentalOutput(kind)) lines.push("", "Keep the working code that the starter already contains; refine the visual design around it rather than replacing it with an image.");
  const trimmed = brief.trim();
  if (trimmed) lines.push("", `Brief from the user: ${trimmed.slice(0, 2_000)}`);
  return lines.join("\n");
}

/** The output kind and social size declared by a prototype's meta tag; null when absent or unknown. */
export function outputFromSource(source: string | undefined): { kind: DesignOutputKind; social?: SocialPreset; experimental?: boolean } | null {
  if (!source) return null;
  const match = /<meta\s+name=["']orvlet-output["']\s+content=["']([a-z0-9-]+)["']/iu.exec(source.slice(0, 20_000));
  const value = match?.[1]?.toLowerCase();
  if (!value) return null;
  if (value === "wireframe" || value === "landing") return { kind: value };
  if (value.startsWith("experimental-")) {
    const kind = value.slice("experimental-".length);
    return isExperimentalOutput(kind as DesignOutputKind) ? { kind: kind as DesignOutputKind, experimental: true } : null;
  }
  const social = /^social-(\d+x\d+)$/u.exec(value);
  const preset = social ? SOCIAL_PRESETS.find((entry) => entry.id === social[1]) : undefined;
  return preset ? { kind: "social", social: preset } : null;
}

/** The frame a prototype is shown in: a social asset at its real size, otherwise the chosen device. */
export function outputFrameDevice(
  declared: { kind: DesignOutputKind; social?: SocialPreset } | null,
  device: DesignDevicePreset,
): DesignDevicePreset {
  if (declared?.kind !== "social" || !declared.social) return device;
  return { id: device.id, label: declared.social.label, width: declared.social.width, height: declared.social.height };
}

const PAGE = (title: string, tag: string, body: string, script: string) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="orvlet-output" content="${tag}">
  <title>${title}</title>
  <style>
    :root { color-scheme: dark; --ink: #f4f1ea; --muted: #a8a29a; --accent: #ffb454; --bg: #12100e; }
    * { box-sizing: border-box; }
    html, body { margin: 0; height: 100%; background: var(--bg); color: var(--ink); font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
    .badge { position: fixed; top: 14px; left: 14px; z-index: 2; font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: var(--muted); border: 1px solid #3a332b; border-radius: 999px; padding: 5px 10px; background: rgba(18,16,14,.7); }
    .copy { position: fixed; left: 28px; bottom: 26px; z-index: 2; max-width: 460px; }
    h1 { margin: 0 0 8px; font-size: clamp(28px, 5vw, 54px); line-height: .98; letter-spacing: -.03em; font-weight: 600; }
    p { margin: 0; color: var(--muted); line-height: 1.5; font-size: 15px; }
    button { font: inherit; color: var(--ink); background: #241f19; border: 1px solid #3a332b; border-radius: 8px; padding: 8px 12px; cursor: pointer; }
    button:hover { border-color: var(--accent); }
  </style>
</head>
<body>
  <span class="badge">Experimental · runs on this Mac</span>
${body}
  <script>
${script}
  </script>
</body>
</html>
`;

const SHADER = PAGE(
  "Liquid chrome",
  "experimental-shader",
  `  <canvas id="stage" aria-label="Animated shader artwork"></canvas>
  <div class="copy"><h1>Liquid chrome</h1><p>A fragment shader drawn on this Mac. Move the pointer to bend the light.</p></div>
  <style>#stage { display:block; width:100%; height:100%; }</style>`,
  `(() => {
  const canvas = document.getElementById("stage");
  const gl = canvas.getContext("webgl", { antialias: true, alpha: false });
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const pointer = { x: 0.5, y: 0.5 };
  addEventListener("pointermove", (event) => { pointer.x = event.clientX / innerWidth; pointer.y = 1 - event.clientY / innerHeight; });
  if (!gl) { document.body.style.background = "radial-gradient(circle at 30% 20%, #ffb454, #7a3b2e 40%, #12100e 75%)"; return; }
  const vertex = "attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }";
  const fragment = "precision highp float; uniform vec2 r; uniform float t; uniform vec2 m;\\n" +
    "float wave(vec2 p){ float s=0.0; for(int i=0;i<5;i++){ float f=float(i)+1.0; s+=sin(p.x*f*2.1+t*(0.4+f*0.12))*cos(p.y*f*1.7-t*0.3)/f; } return s; }\\n" +
    "void main(){ vec2 p=(gl_FragCoord.xy*2.0-r)/min(r.x,r.y); p+= (m-0.5)*0.25; float w=wave(p*1.6);\\n" +
    "vec3 a=vec3(0.07,0.06,0.05), b=vec3(1.0,0.62,0.28), c=vec3(0.42,0.18,0.32);\\n" +
    "float band=smoothstep(-0.2,0.9,w); vec3 col=mix(a,mix(c,b,band),band*0.9);\\n" +
    "col+=0.08*sin(vec3(1.2,2.0,3.1)+w*2.0); gl_FragColor=vec4(col,1.0); }";
  const compile = (type, source) => { const shader = gl.createShader(type); gl.shaderSource(shader, source); gl.compileShader(shader); return shader; };
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl.VERTEX_SHADER, vertex));
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragment));
  gl.linkProgram(program);
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 3,-1, -1,3]), gl.STATIC_DRAW);
  const p = gl.getAttribLocation(program, "p");
  gl.enableVertexAttribArray(p);
  gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
  const resolution = gl.getUniformLocation(program, "r");
  const time = gl.getUniformLocation(program, "t");
  const mouse = gl.getUniformLocation(program, "m");
  const resize = () => { const d = Math.min(devicePixelRatio || 1, 2); canvas.width = innerWidth * d; canvas.height = innerHeight * d; gl.viewport(0, 0, canvas.width, canvas.height); gl.uniform2f(resolution, canvas.width, canvas.height); };
  addEventListener("resize", resize); resize();
  const start = performance.now();
  const draw = (now) => { gl.uniform1f(time, reduced ? 1.0 : (now - start) / 1000); gl.uniform2f(mouse, pointer.x, pointer.y); gl.drawArrays(gl.TRIANGLES, 0, 3); if (!reduced) requestAnimationFrame(draw); };
  draw(performance.now());
})();`,
);

const THREE_D = PAGE(
  "Orbit",
  "experimental-three",
  `  <canvas id="stage" aria-label="A three-dimensional object"></canvas>
  <div class="copy"><h1>Orbit</h1><p>A turning object projected in code, lit by one light. Drag to turn it yourself.</p></div>
  <style>#stage { display:block; width:100%; height:100%; }</style>`,
  `(() => {
  const canvas = document.getElementById("stage");
  const ctx = canvas.getContext("2d");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let drag = null, spin = 0.6, tilt = 0.35;
  canvas.addEventListener("pointerdown", (event) => { drag = { x: event.clientX, y: event.clientY, spin, tilt }; });
  addEventListener("pointerup", () => { drag = null; });
  addEventListener("pointermove", (event) => { if (!drag) return; spin = drag.spin + (event.clientX - drag.x) * 0.01; tilt = Math.max(-1.2, Math.min(1.2, drag.tilt + (event.clientY - drag.y) * 0.006)); });
  const vertices = [], faces = [];
  const rings = 9, sides = 20;
  for (let ring = 0; ring <= rings; ring++) {
    const v = ring / rings * Math.PI;
    for (let side = 0; side < sides; side++) {
      const u = side / sides * Math.PI * 2;
      vertices.push([Math.sin(v) * Math.cos(u) * 0.62, Math.cos(v) * 0.62, Math.sin(v) * Math.sin(u) * 0.62]);
    }
  }
  for (let ring = 0; ring < rings; ring++) for (let side = 0; side < sides; side++) {
    const a = ring * sides + side, b = ring * sides + (side + 1) % sides, c = (ring + 1) * sides + (side + 1) % sides, d = (ring + 1) * sides + side;
    faces.push([a, b, c, d]);
  }
  const resize = () => { const d = Math.min(devicePixelRatio || 1, 2); canvas.width = innerWidth * d; canvas.height = innerHeight * d; ctx.setTransform(d, 0, 0, d, 0, 0); };
  addEventListener("resize", resize); resize();
  const project = (point) => {
    const cy = Math.cos(spin), sy = Math.sin(spin), cx = Math.cos(tilt), sx = Math.sin(tilt);
    let [x, y, z] = point;
    [x, z] = [x * cy - z * sy, x * sy + z * cy];
    [y, z] = [y * cx - z * sx, y * sx + z * cx];
    const scale = Math.min(innerWidth, innerHeight) * 0.42;
    return { x: innerWidth / 2 + x * scale, y: innerHeight * 0.46 + y * scale, z };
  };
  const draw = (now) => {
    if (!reduced && !drag) spin += 0.004;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    const projected = vertices.map(project);
    const light = [0.4, 0.8, 0.5];
    faces.map((face) => ({ face, z: face.reduce((sum, index) => sum + projected[index].z, 0) / face.length }))
      .sort((a, b) => a.z - b.z)
      .forEach(({ face }) => {
        const p = face.map((index) => projected[index]);
        const ux = p[1].x - p[0].x, uy = p[1].y - p[0].y, uz = projected[face[1]].z - projected[face[0]].z;
        const vx = p[2].x - p[0].x, vy = p[2].y - p[0].y, vz = projected[face[2]].z - projected[face[0]].z;
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const length = Math.hypot(nx, ny, nz) || 1;
        const shade = Math.max(0, (nx * light[0] + ny * light[1] + nz * light[2]) / length);
        const tone = Math.round(30 + shade * 210);
        ctx.beginPath();
        ctx.moveTo(p[0].x, p[0].y);
        for (let i = 1; i < p.length; i++) ctx.lineTo(p[i].x, p[i].y);
        ctx.closePath();
        ctx.fillStyle = "rgb(" + tone + "," + Math.round(tone * 0.72) + "," + Math.round(tone * 0.42) + ")";
        ctx.fill();
      });
    if (!reduced) requestAnimationFrame(draw);
  };
  draw(performance.now());
})();`,
);

const VOICE = PAGE(
  "Say it plainly",
  "experimental-voice",
  `  <main class="copy" style="position:static;margin:14vh auto 0;max-width:560px;padding:0 24px">
    <h1>Say it plainly</h1>
    <p>This page reads a short note with the built-in voices on this Mac. Nothing is recorded and nothing leaves the page.</p>
    <div style="display:flex;gap:8px;margin:18px 0 10px"><button id="play">Play</button><button id="pause">Pause</button><button id="stop">Stop</button></div>
    <label style="display:block;color:var(--muted);font-size:12px;margin-bottom:6px" for="voice">Voice</label>
    <select id="voice" style="max-width:100%;background:#241f19;color:var(--ink);border:1px solid #3a332b;border-radius:8px;padding:6px"></select>
    <p id="status" style="margin-top:14px" aria-live="polite">Ready.</p>
  </main>`,
  `(() => {
  const text = "Welcome. Every detail on this page is set for one job: to be understood on the first pass. Speak the idea plainly, and let the design stay quiet around it.";
  const voices = speechSynthesis.getVoices().filter((voice) => voice.localService);
  const picker = document.getElementById("voice");
  const status = document.getElementById("status");
  const fill = () => { picker.innerHTML = ""; (voices.length ? voices : speechSynthesis.getVoices()).forEach((voice, index) => { const option = document.createElement("option"); option.value = String(index); option.textContent = voice.name + " (" + voice.lang + ")"; picker.append(option); }); };
  fill(); speechSynthesis.onvoiceschanged = fill;
  const say = () => {
    speechSynthesis.cancel();
    const voice = (voices.length ? voices : speechSynthesis.getVoices())[Number(picker.value)] || null;
    const utterance = new SpeechSynthesisUtterance(text);
    if (voice) utterance.voice = voice;
    utterance.onstart = () => { status.textContent = "Speaking locally…"; };
    utterance.onend = () => { status.textContent = "Finished. Nothing was recorded."; };
    utterance.onerror = () => { status.textContent = "This Mac has no speech voice available."; };
    speechSynthesis.speak(utterance);
  };
  document.getElementById("play").onclick = say;
  document.getElementById("pause").onclick = () => speechSynthesis.paused ? speechSynthesis.resume() : speechSynthesis.pause();
  document.getElementById("stop").onclick = () => { speechSynthesis.cancel(); status.textContent = "Stopped."; };
})();`,
);

const LOCAL_AI = PAGE(
  "The naming table",
  "experimental-local-ai",
  `  <main class="copy" style="position:static;margin:12vh auto 0;max-width:640px;padding:0 24px">
    <h1>The naming table</h1>
    <p>A tiny character model is embedded in this page: about 4 KB of counts, no network, no service. It proposes names for a small bakery.</p>
    <div style="display:flex;gap:8px;margin:18px 0"><input id="seed" value="bau" aria-label="Name seed" style="flex:1;background:#241f19;color:var(--ink);border:1px solid #3a332b;border-radius:8px;padding:8px"><button id="make">Generate</button></div>
    <p id="out" aria-live="polite" style="font-size:22px;color:var(--ink)">—</p>
    <p style="font-size:12px">Runs locally in this page. The model is a character bigram learned from a list of place names; inference is one table lookup per letter.</p>
  </main>`,
  `(() => {
  // The corpus ships in the page; the bigram counts are learned when it loads, and generation is a
  // table lookup per letter. No fetch, no worker, no model file.
  const corpus = ("bakery baker bakehouse bakewell barn bread brew brown butter crust dough flour grain harvest hearth honey loaf malt maple mill oat oven rye sourdough spelt stone wheat yeast").split(" ");
  const counts = new Map();
  for (const word of corpus) {
    const padded = "^" + word + "$";
    for (let index = 0; index < padded.length - 1; index++) {
      const key = padded.slice(index, index + 2);
      const next = padded[index + 2];
      if (!next) continue;
      if (!counts.has(key)) counts.set(key, new Map());
      const row = counts.get(key);
      row.set(next, (row.get(next) || 0) + 1);
    }
  }
  const pick = (row) => {
    const entries = [...row.entries()];
    const total = entries.reduce((sum, [, n]) => sum + n, 0);
    let roll = Math.random() * total;
    for (const [letter, n] of entries) { roll -= n; if (roll <= 0) return letter; }
    return entries[0][0];
  };
  const generate = (seed) => {
    const clean = (seed || "ba").toLowerCase().replace(/[^a-z]/g, "").slice(-2) || "ba";
    let key = counts.has(clean) ? clean : "^" + clean[0];
    let out = key.startsWith("^") ? key.slice(1) : clean;
    for (let step = 0; step < 12; step++) {
      const row = counts.get(key);
      if (!row) break;
      const next = pick(row);
      if (next === "$") break;
      out += next;
      key = key[1] + next;
    }
    return out.charAt(0).toUpperCase() + out.slice(1);
  };
  document.getElementById("make").onclick = () => { const seed = document.getElementById("seed").value || "ba"; document.getElementById("out").textContent = generate(seed) + " · " + generate(seed); };
  document.getElementById("make").click();
})();`,
);

const STARTERS: Readonly<Record<ExperimentalOutputKind, string>> = {
  shader: SHADER,
  three: THREE_D,
  voice: VOICE,
  "local-ai": LOCAL_AI,
};

/** A complete, self-contained starter for an experimental output; null for the ordinary kinds. */
export function experimentalStarter(kind: DesignOutputKind): string | null {
  return isExperimentalOutput(kind) ? STARTERS[kind] : null;
}
