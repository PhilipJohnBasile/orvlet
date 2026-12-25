// The phone page's second script (specs/remote-control.md, "Dictation from the phone", "View-only device
// stream", "Picture-in-picture"), served as /extras.js under the same `script-src 'self'` policy. It builds on
// the hooks app.js exposes as window.OrvletPhone. Plain browser JavaScript, text inserted with textContent only.
export const REMOTE_CONTROL_EXTRAS_JS = String.raw`"use strict";
(() => {
  const phone = window.OrvletPhone;
  if (!phone) return;
  const { el, state } = phone;
  const hasGrant = (scope) => Array.isArray(state.grantScopes) && state.grantScopes.includes(scope);
  const TOKEN_KEY = "orvlet-remote-control-token";
  const token = () => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } };
  const auth = () => ({ Authorization: "Bearer " + token() });

  // ── Dictation (row 3157): hold to record, the Mac transcribes, the text lands in the field for editing ──
  const MAX_RECORD_MS = 300000;
  const TARGET_RATE = 16000;
  let dictationStatus = null;
  let recorder = null;

  function encodeWav(chunks, inputRate) {
    let length = 0; for (const c of chunks) length += c.length;
    const flat = new Float32Array(length); let at = 0; for (const c of chunks) { flat.set(c, at); at += c.length; }
    const ratio = inputRate / TARGET_RATE; const outLength = Math.floor(flat.length / ratio);
    const pcm = new Int16Array(outLength);
    for (let i = 0; i < outLength; i++) {
      const from = Math.floor(i * ratio), to = Math.min(flat.length, Math.floor((i + 1) * ratio));
      let sum = 0; for (let j = from; j < to; j++) sum += flat[j];
      const value = Math.max(-1, Math.min(1, to > from ? sum / (to - from) : 0));
      pcm[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
    }
    const buffer = new ArrayBuffer(44 + pcm.length * 2); const view = new DataView(buffer);
    const text = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
    text(0, "RIFF"); view.setUint32(4, 36 + pcm.length * 2, true); text(8, "WAVE"); text(12, "fmt ");
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, TARGET_RATE, true); view.setUint32(28, TARGET_RATE * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    text(36, "data"); view.setUint32(40, pcm.length * 2, true);
    new Int16Array(buffer, 44).set(pcm);
    return new Blob([buffer], { type: "audio/wav" });
  }

  async function loadDictationStatus() {
    if (dictationStatus && dictationStatus.available) return dictationStatus;
    try { dictationStatus = await phone.api("dictation"); } catch (error) { dictationStatus = { available: false, message: error.message }; }
    return dictationStatus;
  }

  function setDictateUi(root, text, level) {
    const status = root.querySelector(".dictate-status"); if (status) status.textContent = text;
    const bar = root.querySelector(".dictate-meter i"); if (bar) bar.style.width = Math.round(Math.max(0, Math.min(1, level || 0)) * 100) + "%";
    const button = root.querySelector(".dictate-btn"); if (button) button.setAttribute("aria-pressed", recorder && recorder.fieldId === root.dataset.dictateFor ? "true" : "false");
  }

  async function startRecording(fieldId) {
    if (recorder) return;
    const root = document.querySelector('[data-dictate-for="' + fieldId + '"]');
    const status = await loadDictationStatus();
    if (!status.available) { if (root) setDictateUi(root, status.message || "Dictation is not available.", 0); return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { if (root) setDictateUi(root, "This browser cannot use the microphone on this page.", 0); return; }
    const current = { fieldId, released: false, stream: null, context: null, chunks: [], startedAt: Date.now(), timer: null };
    recorder = current;
    if (root) setDictateUi(root, "Starting the microphone…", 0);
    try {
      current.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
    } catch (micError) { recorder = null; const again = document.querySelector('[data-dictate-for="' + fieldId + '"]'); if (again) setDictateUi(again, "The microphone is blocked. Allow it for this page in your browser. (" + (micError && micError.name ? micError.name : "error") + ")", 0); return; }
    // The press ended while the browser was asking: nothing is recorded.
    phone.lastMicTracks = current.stream.getTracks();
        if (current.released) { stopTracks(current); recorder = null; return; }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    current.context = new AudioCtx();
    const source = current.context.createMediaStreamSource(current.stream);
    const processor = current.context.createScriptProcessor(4096, 1, 1);
    const silent = current.context.createGain(); silent.gain.value = 0;
    processor.onaudioprocess = (event) => {
      if (recorder !== current) return;
      const data = event.inputBuffer.getChannelData(0); current.chunks.push(new Float32Array(data));
      let sum = 0; for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const live = document.querySelector('[data-dictate-for="' + fieldId + '"]');
      if (live) setDictateUi(live, "Recording… release to transcribe", Math.min(1, Math.sqrt(sum / data.length) * 4));
    };
    source.connect(processor); processor.connect(silent); silent.connect(current.context.destination);
    current.processor = processor; current.source = source;
    current.timer = setTimeout(() => void finishRecording("limit"), MAX_RECORD_MS);
    const live = document.querySelector('[data-dictate-for="' + fieldId + '"]'); if (live) setDictateUi(live, "Recording… release to transcribe", 0);
  }

  function stopTracks(current) {
    try { if (current.stream) for (const track of current.stream.getTracks()) track.stop(); } catch {}
    try { if (current.processor) { current.processor.onaudioprocess = null; current.processor.disconnect(); } if (current.source) current.source.disconnect(); } catch {}
    try { if (current.context) void current.context.close(); } catch {}
    if (current.timer) clearTimeout(current.timer);
  }

  async function finishRecording(reason) {
    const current = recorder; if (!current) return;
    current.released = true;
    if (!current.context) return; // still waiting for the microphone; startRecording drops it
    recorder = null;
    const rate = current.context.sampleRate;
    stopTracks(current); // the microphone is off from here on
    const root = document.querySelector('[data-dictate-for="' + current.fieldId + '"]');
    const field = document.getElementById(current.fieldId);
    if (!field || !root) return;
    if (current.chunks.length === 0 || Date.now() - current.startedAt < 400) { setDictateUi(root, "Hold the button while you speak.", 0); return; }
    setDictateUi(root, reason === "limit" ? "5 minute limit reached. Transcribing…" : "Transcribing on your Mac…", 0);
    try {
      const wav = encodeWav(current.chunks, rate); current.chunks = [];
      const response = await fetch("/api/v1/dictation", { method: "POST", headers: { ...auth(), "Content-Type": "audio/wav" }, body: wav, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
      let data = null; try { data = await response.json(); } catch {}
      if (!response.ok) throw new Error((data && data.error) || "The Mac could not transcribe that recording.");
      const target = document.getElementById(current.fieldId) || field;
      const text = (data && typeof data.text === "string" ? data.text : "").trim();
      const live = document.querySelector('[data-dictate-for="' + current.fieldId + '"]') || root;
      if (!text) { setDictateUi(live, "Nothing was recognised. Try again.", 0); return; }
      const start = typeof target.selectionStart === "number" ? target.selectionStart : target.value.length;
      const end = typeof target.selectionEnd === "number" ? target.selectionEnd : target.value.length;
      const before = target.value.slice(0, start), after = target.value.slice(end);
      const joiner = before && !/\s$/.test(before) ? " " : "";
      target.value = (before + joiner + text + after).slice(0, 4000);
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.focus(); const caret = (before + joiner + text).length; try { target.setSelectionRange(caret, caret); } catch {}
      setDictateUi(live, "Inserted. Check it, edit it, then send it yourself.", 0);
    } catch (error) {
      const live = document.querySelector('[data-dictate-for="' + current.fieldId + '"]') || root; setDictateUi(live, error.message, 0);
    }
  }

  function dictateControl(fieldId) {
    const button = el("button", { type: "button", class: "dictate-btn", "aria-pressed": "false", "aria-label": "Hold to dictate", text: "Hold to dictate" });
    const stop = () => void finishRecording("release");
    button.addEventListener("pointerdown", (event) => { event.preventDefault(); try { button.setPointerCapture(event.pointerId); } catch {} void startRecording(fieldId); });
    button.addEventListener("pointerup", stop); button.addEventListener("pointercancel", stop); button.addEventListener("lostpointercapture", stop);
    button.addEventListener("contextmenu", (event) => event.preventDefault());
    button.addEventListener("keydown", (event) => { if ((event.key === " " || event.key === "Enter") && !event.repeat) { event.preventDefault(); void startRecording(fieldId); } });
    button.addEventListener("keyup", (event) => { if (event.key === " " || event.key === "Enter") { event.preventDefault(); stop(); } });
    button.addEventListener("blur", stop);
    return el("div", { class: "dictate", "data-dictate-for": fieldId },
      button, el("span", { class: "dictate-meter", "aria-hidden": "true" }, el("i")),
      el("span", { class: "dictate-status muted small", role: "status", "aria-live": "polite" }));
  }

  document.addEventListener("visibilitychange", () => { if (document.hidden) void finishRecording("release"); });
  window.addEventListener("pagehide", () => { if (recorder) { stopTracks(recorder); recorder = null; } });

  function decorateDictation() {
    if (!state.features || !state.features.dictation || !hasGrant("orchestration:operate")) return;
    for (const id of ["prompt", "reply", "answer"]) {
      const field = document.getElementById(id);
      if (!field || field.tagName !== "TEXTAREA" || (field.nextElementSibling && field.nextElementSibling.dataset && field.nextElementSibling.dataset.dictateFor === id)) continue;
      field.after(dictateControl(id));
      if (recorder && recorder.fieldId === id) setDictateUi(field.nextElementSibling, "Recording… release to transcribe", 0);
    }
    if (recorder && !document.getElementById(recorder.fieldId)) { stopTracks(recorder); recorder = null; }
  }

  // ── View-only device stream (row 3162) and picture-in-picture (row 3056) ──
  const view = { kind: null, devices: null, tabs: null, notes: [], error: "", stream: null, loop: 0, url: null, pip: false };

  async function closeStream(keepalive) {
    const stream = view.stream; view.stream = null; view.loop++;
    if (view.url) { URL.revokeObjectURL(view.url); view.url = null; }
    if (stream) { try { await fetch("/api/v1/" + stream.base, { method: "DELETE", headers: auth(), keepalive: !!keepalive, cache: "no-store", credentials: "omit" }); } catch {} }
  }
  async function exitPip() { try { if (document.pictureInPictureElement) await document.exitPictureInPicture(); } catch {} view.pip = false; }
  function leaveExtra() { void closeStream(false); void exitPip(); view.kind = null; }

  async function frameLoop(generation, image, canvas) {
    const stream = view.stream; if (!stream) return;
    while (view.loop === generation && view.stream === stream && state.view === "extra" && !document.hidden) {
      const started = Date.now();
      try {
        const response = await fetch("/api/v1/" + stream.base + "/frame", { headers: auth(), cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
        if (!response.ok) { let data = null; try { data = await response.json(); } catch {} view.error = (data && data.error) || "The stream stopped."; break; }
        const blob = await response.blob(); const next = URL.createObjectURL(blob);
        const old = view.url; view.url = next;
        if (view.loop !== generation) { URL.revokeObjectURL(next); break; }
        const bitmap = await createImageBitmap(blob);
        if (canvas) { if (canvas.width !== bitmap.width) canvas.width = bitmap.width; if (canvas.height !== bitmap.height) canvas.height = bitmap.height; canvas.getContext("2d").drawImage(bitmap, 0, 0); }
        bitmap.close && bitmap.close();
        if (image) image.src = next;
        if (old) URL.revokeObjectURL(old);
      } catch (error) { view.error = "Lost the connection to your Mac."; break; }
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, 300 - (Date.now() - started))));
    }
    if (view.stream === stream && view.loop === generation && state.view === "extra") { view.stream = null; phone.render(); }
  }

  async function openDevice(device) {
    await closeStream(false); view.error = "";
    try {
      const made = await phone.api("phone/devices/streams", { method: "POST", body: { deviceId: device.id, platform: device.platform } });
      view.stream = { base: "phone/devices/streams/" + made.streamId, name: device.name, platform: device.platform };
    } catch (error) { view.error = error.message; }
    phone.render();
  }

  async function openTab(tab) {
    await closeStream(false); view.error = "";
    try {
      const made = await phone.api("phone/browser/streams", { method: "POST", body: { tabId: tab.tabId } });
      view.stream = { base: "phone/browser/streams/" + made.streamId, name: tab.title || "Browser tab", platform: "browser" };
    } catch (error) { view.error = error.message; }
    phone.render();
  }

  async function startPip() {
    const video = document.getElementById("stream-video"), canvas = document.getElementById("stream-canvas");
    if (!video || !canvas || !canvas.captureStream) { view.error = "This browser cannot pop the preview out."; phone.render(); return; }
    try {
      if (!video.srcObject) video.srcObject = canvas.captureStream(4);
      await video.play();
      await video.requestPictureInPicture();
      view.pip = true;
      video.addEventListener("leavepictureinpicture", () => { view.pip = false; }, { once: true });
    } catch (error) { view.error = "Picture-in-picture is not available here."; phone.render(); }
  }

  function renderStream() {
    const stream = view.stream;
    const image = el("img", { id: "stream-image", class: "stream-image", alt: "Live view of " + stream.name });
    const canvas = el("canvas", { id: "stream-canvas", class: "stream-canvas", "aria-hidden": "true" });
    const video = el("video", { id: "stream-video", class: "stream-video", muted: true, playsinline: true, "aria-hidden": "true" });
    video.muted = true;
    const generation = ++view.loop;
    setTimeout(() => void frameLoop(generation, image, canvas), 0);
    return [phone.header(stream.name, () => { void closeStream(false); phone.render(); }),
      el("main", {},
        el("p", { class: "muted small", id: "stream-note", text: "View only. Taps and typing stay on your Mac." }),
        image, canvas, video,
        el("div", { class: "row" },
          el("button", { type: "button", id: "stream-pip", onclick: () => void startPip(), text: "Pop out (picture-in-picture)" }),
          el("button", { type: "button", id: "stream-close", class: "danger", onclick: () => { void closeStream(false); phone.render(); }, text: "Close stream" })),
        el("p", { class: "notice", role: "status", text: view.error }))];
  }

  async function loadDevices() {
    try { const data = await phone.api("phone/devices"); view.devices = data.devices || []; view.notes = data.notes || []; view.error = data.supported === false ? "Simulators are only available on a Mac." : ""; }
    catch (error) { view.devices = []; view.error = error.message; }
    try { view.tabs = (await phone.api("phone/browser/tabs")).tabs || []; } catch { view.tabs = []; }
    if (state.view === "extra" && view.kind === "devices") phone.render();
  }

  function renderDevices() {
    if (view.stream) return renderStream();
    const back = () => { leaveExtra(); phone.setHash("#/tasks"); state.view = "tasks"; phone.render(); };
    const list = view.devices ? (view.devices.length === 0
      ? el("p", { class: "muted", text: "No simulator or emulator is available on your Mac." })
      : el("ul", { class: "tasks", id: "device-list" }, view.devices.map((device) => el("li", {},
        el("button", { type: "button", class: "task", disabled: !device.available, "data-device-id": device.id, onclick: () => void openDevice(device) },
          el("span", { class: "title", text: device.name }),
          el("span", { class: "meta", text: (device.platform === "ios" ? "iOS Simulator" : "Android emulator") + (device.available ? "" : " · " + (device.reason || "not available")) })))))) : el("p", { class: "muted", role: "status", text: "Loading…" });
    const tabs = view.tabs && view.tabs.length ? [el("h2", { text: "Browser tabs" }), el("ul", { class: "tasks", id: "tab-list" }, view.tabs.map((tab) => el("li", {},
      el("button", { type: "button", class: "task", "data-tab-id": tab.tabId, onclick: () => void openTab(tab) }, el("span", { class: "title", text: tab.title }), el("span", { class: "meta", text: "Live browser tab · view only" })))))] : null;
    return [phone.header("Simulators", back), el("main", {}, el("p", { class: "muted small", text: "Watch a simulator, emulator or browser tab that is open on your Mac. View only." }), list, tabs,
      view.notes.length ? el("p", { class: "muted small", text: view.notes.join(" ") }) : null, el("p", { class: "notice", role: "status", text: view.error }))];
  }

  async function openDevices() {
    await closeStream(false); view.kind = "devices"; view.devices = null; view.error = ""; state.view = "extra"; phone.setHash("#/devices"); phone.render(); void loadDevices();
  }

  const extraRenderers = {};
  phone.registerPage = (kind, page) => { extraRenderers[kind] = page; };
  // The palette (row 3221) offers a page's commands only when that page is on for this device.
  phone.pageAvailable = (kind) => { const page = extraRenderers[kind]; return !!(page && page.available && page.available()); };
  phone.openPage = (kind, argument) => { leaveExtra(); view.kind = kind; state.view = "extra"; phone.setHash("#/" + kind); const page = extraRenderers[kind]; if (page && page.open) void page.open(argument); phone.render(); };
  phone.renderExtra = () => {
    if (view.kind === "devices") return renderDevices();
    const page = view.kind && extraRenderers[view.kind];
    if (page) return page.render(() => { leaveExtra(); phone.setHash("#/tasks"); state.view = "tasks"; phone.render(); });
    return [phone.header("Orvlet", () => { state.view = "tasks"; phone.render(); })];
  };
  phone.route = (value) => {
    if (value === "devices" && state.features && state.features.devices) { if (!(state.view === "extra" && view.kind === "devices")) void openDevices(); return true; }
    const page = extraRenderers[value];
    if (page && page.available && page.available()) { if (!(state.view === "extra" && view.kind === value)) phone.openPage(value); return true; }
    return false;
  };

  function entryLinks() {
    if (state.view !== "tasks" || !state.device) return;
    if (document.getElementById("extras-links")) return;
    const links = [];
    if (state.features && state.features.devices) links.push(el("button", { type: "button", id: "open-devices", onclick: () => void openDevices(), text: "Simulators" }));
    for (const [kind, page] of Object.entries(extraRenderers)) if (page.available && page.available()) links.push(el("button", { type: "button", id: "open-" + kind, onclick: () => phone.openPage(kind), text: page.label }));
    if (links.length === 0) return;
    app_append(el("section", { class: "card", id: "extras-links" }, el("h2", { text: "More" }), el("div", { class: "row wrap" }, links)));
  }
  const app_append = (node) => { const root = document.getElementById("app"); if (root) root.append(node); };

  phone.afterRender = () => { decorateDictation(); entryLinks(); if (state.view !== "extra" && (view.stream || view.pip)) { void closeStream(false); void exitPip(); } };
  phone.onSession = () => { void (async () => {
    try { const data = await phone.api("phone/devices"); state.features.devices = data.supported !== false; } catch { state.features.devices = false; }
    try { const tabs = await phone.api("phone/browser/tabs"); if (tabs.tabs && tabs.tabs.length) state.features.devices = true; } catch {}
    if (state.access && (state.access.workspace || state.access.schedules || state.access.settings)) await loadAdvanced();
    phone.render();
  })(); };
  async function loadAdvanced() {
    if (document.getElementById("advanced-script")) return;
    await new Promise((resolve) => { const script = document.createElement("script"); script.id = "advanced-script"; script.src = "/advanced.js"; script.onload = resolve; script.onerror = resolve; document.head.append(script); });
  }
  window.addEventListener("pagehide", () => { void closeStream(true); });
  document.addEventListener("visibilitychange", () => { if (document.hidden && view.stream && !view.pip) void closeStream(true); });
})();
`;
