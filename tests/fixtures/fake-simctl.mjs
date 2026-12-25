// Fake `simctl` for UI evidence runs (specs/clean-pro-ui.md phase 4): a shell script on PATH that answers the few
// commands the Device screen pane uses (device list, appearance, text size, app list, permissions in a throw-away
// TCC.db, screenshot). No simulator is booted and nothing can touch a real device. The device list stays empty until
// `enable()` is called, so a long tour can show the empty state first. Everything lives in the disposable profile.
import { execFileSync } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

export const FAKE_SIM_UDID = "7E3C0A44-5B7A-4F7B-9C2E-0A1B2C3D4E5F";
export const FAKE_SIM_NAME = "orvlet-ui-fixture";

/** A flat two-tone PNG so the pane's view-only screenshot has something calm to show. */
function pngBytes(width, height) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buffer) => {
    let c = 0xffffffff;
    for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  const setPixel = (x, y, r, g, b) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const offset = y * (width * 3 + 1) + 1 + x * 3;
    rows[offset] = r;
    rows[offset + 1] = g;
    rows[offset + 2] = b;
  };
  for (let y = 0; y < height; y += 1) {
    const t = y / height;
    const r = Math.round(28 + t * 10);
    const g = Math.round(31 + t * 12);
    const b = Math.round(38 + t * 16);
    for (let x = 0; x < width; x += 1) setPixel(x, y, r, g, b);
  }
  // Subtle Dynamic Island pill near the top center.
  const islandLeft = Math.round(width * 0.34);
  const islandRight = Math.round(width * 0.66);
  for (let y = 18; y < 44; y += 1) {
    for (let x = islandLeft; x < islandRight; x += 1) setPixel(x, y, 12, 13, 16);
  }
  // Subtle app card & skeleton rows so the preview reads as a real dark-mode app screen.
  const drawCard = (top, bottom, cr, cg, cb) => {
    for (let y = top; y < bottom; y += 1) {
      for (let x = 24; x < width - 24; x += 1) setPixel(x, y, cr, cg, cb);
    }
  };
  drawCard(96, 224, 41, 45, 55);
  drawCard(248, 344, 37, 41, 50);
  drawCard(368, 464, 37, 41, 50);
  drawCard(488, 584, 37, 41, 50);
  // Subtle home indicator bar near the bottom.
  const barLeft = Math.round(width * 0.32);
  const barRight = Math.round(width * 0.68);
  for (let y = height - 22; y < height - 17; y += 1) {
    for (let x = barLeft; x < barRight; x += 1) setPixel(x, y, 118, 124, 138);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}


/** Installs the fake into the fixture's PATH before launch; returns `enable()` / `disable()` that make the device appear and disappear. */
export async function installFakeSimctl(fixture) {
  const root = join(fixture.home, "fake-simctl");
  const bin = join(root, "bin");
  const state = join(root, "state");
  await mkdir(join(state, "data/Library/TCC"), { recursive: true });
  await mkdir(bin, { recursive: true });
  execFileSync("/usr/bin/sqlite3", [join(state, "data/Library/TCC/TCC.db"), "create table access (service text, client text, auth_value integer);"]);
  const devices = { devices: { "com.apple.CoreSimulator.SimRuntime.iOS-27-1": [{ udid: FAKE_SIM_UDID, name: FAKE_SIM_NAME, state: "Booted", isAvailable: true }] } };
  await writeFile(join(state, "devices.on.json"), JSON.stringify(devices));
  await writeFile(join(state, "devices.json"), JSON.stringify({ devices: {} }));
  await writeFile(join(state, "ui-appearance"), "light\n");
  await writeFile(join(state, "ui-content_size"), "large\n");
  await writeFile(join(state, "apps.txt"), `{\n    "com.apple.mobilesafari" =     {\n        CFBundleDisplayName = Safari;\n        CFBundleIdentifier = "com.apple.mobilesafari";\n    };\n    "com.apple.Maps" =     {\n        CFBundleDisplayName = Maps;\n        CFBundleIdentifier = "com.apple.Maps";\n    };\n}\n`);
  await writeFile(join(state, "screen.png"), pngBytes(390, 844));
  await writeFile(
    join(bin, "simctl"),
    `#!/bin/bash
S="${state}"
cmd="$1"; shift
case "$cmd" in
  list) cat "$S/devices.json" ;;
  ui) opt="$2"; val="$3"; [ -n "$val" ] && echo "$val" > "$S/ui-$opt"; cat "$S/ui-$opt" ;;
  listapps) cat "$S/apps.txt" ;;
  getenv) echo "$S/data" ;;
  privacy)
    action="$2"; service="$3"; bundle="$4"
    case "$service" in photos) rec=kTCCServicePhotos ;; *) rec="kTCCService$service" ;; esac
    DB="$S/data/Library/TCC/TCC.db"
    /usr/bin/sqlite3 "$DB" "delete from access where client='$bundle' and service='$rec'"
    [ "$action" = grant ] && /usr/bin/sqlite3 "$DB" "insert into access values ('$rec','$bundle',2)"
    [ "$action" = revoke ] && /usr/bin/sqlite3 "$DB" "insert into access values ('$rec','$bundle',0)"
    exit 0 ;;
  io) for last; do :; done; cp "$S/screen.png" "$last" ;;
  *) exit 0 ;;
esac
`,
  );
  await chmod(join(bin, "simctl"), 0o755);
  fixture.env.PATH = `${bin}:${fixture.env.PATH ?? process.env.PATH}`;
  return {
    enable: () => writeFile(join(state, "devices.json"), JSON.stringify(devices)),
    disable: () => writeFile(join(state, "devices.json"), JSON.stringify({ devices: {} })),
  };
}
