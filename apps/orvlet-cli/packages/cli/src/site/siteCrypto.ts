// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Passphrase sites (specs/user-owned-sites.md, "Access"): fresh AES-256-GCM keys per publish for the
// app and each data section, wrapped per viewer under a PBKDF2-SHA-256 key derived from that
// viewer's passphrase. The static loader decrypts with WebCrypto in the viewer's browser.
import { createCipheriv, pbkdf2, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { escapeScript } from "./siteBuild.js";

const pbkdf2Async = promisify(pbkdf2);
export const KDF_ITERATIONS = 600_000;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function randomBase32(chars: number): string {
  const bytes = randomBytes(chars);
  let out = "";
  for (let i = 0; i < chars; i += 1) out += BASE32[bytes[i]! & 31];
  return out;
}

/** 24 base32 characters (120 bits) in groups of four. */
export function newPassphrase(): string {
  return randomBase32(24).match(/.{4}/gu)!.join("-");
}

export const normalizePassphrase = (p: string) => p.replace(/[\s-]/gu, "").toUpperCase();

export async function deriveViewerKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  return await pbkdf2Async(Buffer.from(normalizePassphrase(passphrase), "utf8"), salt, KDF_ITERATIONS, 32, "sha256");
}

interface Box {
  iv: string;
  ct: string;
}

function seal(key: Buffer, plaintext: string, aad: string): Box {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return { iv: iv.toString("base64"), ct: ct.toString("base64") };
}

export interface ViewerGrant {
  salt: Buffer;
  key: Buffer;
  /** Section ids this viewer may read. */
  sections: string[];
}

export interface SitePayload {
  v: 1;
  kdf: { name: "PBKDF2"; hash: "SHA-256"; iterations: number };
  viewers: (Box & { salt: string })[];
  app: Box;
  sections: Record<string, Box>;
}

export function encryptSite(app: string, sections: Record<string, unknown>, viewers: readonly ViewerGrant[]): SitePayload {
  const appKey = randomBytes(32);
  const sectionKeys = Object.fromEntries(Object.keys(sections).map((id) => [id, randomBytes(32)]));
  const payload: SitePayload = {
    v: 1,
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations: KDF_ITERATIONS },
    viewers: [],
    app: seal(appKey, app, "app"),
    sections: Object.fromEntries(Object.entries(sections).map(([id, value]) => [id, seal(sectionKeys[id]!, JSON.stringify(value), `section:${id}`)])),
  };
  // Viewer entries carry no label; their order is shuffled so it says nothing about who is who.
  const shuffled = [...viewers].sort(() => (randomBytes(1)[0]! & 1 ? 1 : -1));
  for (const v of shuffled) {
    const keys = { app: appKey.toString("base64"), sections: Object.fromEntries(v.sections.filter((id) => id in sectionKeys).map((id) => [id, sectionKeys[id]!.toString("base64")])) };
    payload.viewers.push({ salt: v.salt.toString("base64"), ...seal(v.key, JSON.stringify(keys), "viewer") });
  }
  return payload;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/gu, (c) => `&#${c.charCodeAt(0)};`);

const LOADER = String.raw`(() => {
  const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const payload = JSON.parse(document.getElementById("orvlet-site-payload").textContent);
  const aes = (raw, usage) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, [usage]);
  const openBox = async (key, box, aad) => dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(box.iv), additionalData: enc.encode(aad) }, key, b64(box.ct)));
  async function unlock(passphrase) {
    const base = await crypto.subtle.importKey("raw", enc.encode(passphrase.replace(/[\s-]/g, "").toUpperCase()), "PBKDF2", false, ["deriveKey"]);
    for (const viewer of payload.viewers) {
      const kek = await crypto.subtle.deriveKey({ name: "PBKDF2", salt: b64(viewer.salt), iterations: payload.kdf.iterations, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
      let keys;
      try { keys = JSON.parse(await openBox(kek, viewer, "viewer")); } catch { continue; }
      const app = await openBox(await aes(b64(keys.app), "decrypt"), payload.app, "app");
      const data = {};
      for (const [id, key] of Object.entries(keys.sections)) data[id] = JSON.parse(await openBox(await aes(b64(key), "decrypt"), payload.sections[id], "section:" + id));
      return { app, data };
    }
    return null;
  }
  const form = document.getElementById("orvlet-site-form");
  const error = document.getElementById("orvlet-site-error");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    error.textContent = "Opening…";
    const opened = await unlock(document.getElementById("orvlet-site-passphrase").value).catch(() => null);
    if (!opened) { error.textContent = "That passphrase does not open this site."; return; }
    const script = "<scr" + "ipt>window.ORVLET_SITE_DATA=" + JSON.stringify(opened.data).replace(/</g, "\\u003c") + ";</scr" + "ipt>";
    const head = /<head\b[^>]*>/i.exec(opened.app);
    const html = head ? opened.app.slice(0, head.index + head[0].length) + script + opened.app.slice(head.index + head[0].length) : script + opened.app;
    document.open();
    document.write(html);
    document.close();
  });
})();`;

export function loaderPage(name: string, payload: SitePayload): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer">
<title>${escapeHtml(name)}</title>
<style>:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px}main{max-width:420px;width:100%}input{width:100%;box-sizing:border-box;padding:10px;font:inherit;margin:8px 0}button{padding:10px 16px;font:inherit}</style>
</head><body><main><h1>${escapeHtml(name)}</h1><p>This site is protected. Enter the passphrase you were given.</p>
<form id="orvlet-site-form"><label for="orvlet-site-passphrase">Passphrase</label><input id="orvlet-site-passphrase" type="password" autocomplete="off" autofocus><button type="submit">Open</button></form>
<p id="orvlet-site-error" role="alert"></p></main>
<script type="application/json" id="orvlet-site-payload">${escapeScript(JSON.stringify(payload))}</script>
<script>${LOADER}</script>
</body></html>
`;
}
