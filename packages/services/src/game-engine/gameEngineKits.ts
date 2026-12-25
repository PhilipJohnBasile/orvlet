// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Physical release and store packaging for a generated game (specs/game-engine-mode.md, rows 2885,
// 2886): a real disc image around the signed standalone app, printed-case-sized label and box art,
// a PDF manual, and store metadata with screenshots and a trailer captured from real gameplay.
import { execFile } from "node:child_process";
import { copyFile, cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { GameProject, GameReleaseKit, GameStoreKit } from "@orvlet/shared/game-engine-mode";
import { slugify } from "./gameEngineStore.js";
import { runNativeSelfTest } from "./gameEngineNative.js";
import { writeCartridgePackage, type CartridgePlatform } from "./gameEngineCartridge.js";

const exec = promisify(execFile);

function escapePdf(text: string): string {
  return text.replace(/\\/gu, "\\\\").replace(/\(/gu, "\\(").replace(/\)/gu, "\\)");
}

/** A small, dependency-free PDF writer for the printed manual (standard Helvetica, vector rules). */
export class PdfManual {
  private pages: string[] = [];
  private current: string[] = [];

  constructor(readonly width = 389, readonly height = 540) {}

  page(draw: (page: PdfManual) => void): this {
    this.current = [];
    draw(this);
    this.pages.push(this.current.join("\n"));
    return this;
  }

  text(x: number, y: number, size: number, text: string, bold = false): void {
    this.current.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${x} ${y} Td (${escapePdf(text)}) Tj ET`);
  }

  rule(x: number, y: number, width: number, height = 1): void {
    this.current.push(`0.1 0.1 0.1 rg ${x} ${y} ${width} ${height} re f`);
  }

  box(x: number, y: number, width: number, height: number, gray: number): void {
    this.current.push(`${gray} ${gray} ${gray} rg ${x} ${y} ${width} ${height} re f`);
  }

  build(title: string): Buffer {
    const objects: string[] = [];
    const pageIds: number[] = [];
    const pageCount = this.pages.length;
    const firstPage = 3;
    for (let index = 0; index < pageCount; index += 1) pageIds.push(firstPage + index * 2);
    const fontId = firstPage + pageCount * 2;
    const boldId = fontId + 1;
    objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
    objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageCount} >>`;
    this.pages.forEach((content, index) => {
      const pageId = pageIds[index]!;
      const contentId = pageId + 1;
      objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${this.width} ${this.height}] /Resources << /Font << /F1 ${fontId} 0 R /F2 ${boldId} 0 R >> >> /Contents ${contentId} 0 R >>`;
      objects[contentId] = `<< /Length ${Buffer.byteLength(content, "utf8")} >>\nstream\n${content}\nendstream`;
    });
    objects[fontId] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
    objects[boldId] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
    const infoId = boldId + 1;
    objects[infoId] = `<< /Title (${escapePdf(title)}) /Producer (Orvlet release kit) >>`;
    let body = "%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n";
    const offsets: number[] = [];
    for (let id = 0; id < objects.length; id += 1) {
      const object = objects[id];
      if (object === undefined) continue;
      offsets[id] = Buffer.byteLength(body, "utf8");
      body += `${id} 0 obj\n${object}\nendobj\n`;
    }
    const xref = Buffer.byteLength(body, "utf8");
    body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
    for (let id = 1; id < objects.length; id += 1) body += `${String(offsets[id] ?? 0).padStart(10, "0")} 00000 n \n`;
    body += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(body, "utf8");
  }
}

export function manualPdf(project: GameProject, controls: string): Buffer {
  const manual = new PdfManual();
  manual.page((page) => {
    page.box(0, 0, page.width, page.height, 0.07);
    page.box(36, 300, page.width - 72, 4, 0.9);
    page.text(36, 430, 26, project.name, true);
    page.text(36, 402, 10, "PLAYER'S MANUAL", true);
    page.text(36, 260, 9, `Target: ${project.target}`);
    page.text(36, 246, 9, `Engine: generated for this game (${project.hardwareProfile})`);
    page.text(36, 232, 9, `Build: ${project.builds.at(-1)?.id ?? "not built"}`);
    page.text(36, 60, 8, "Original game and assets. Made with Orvlet.");
  });
  manual.page((page) => {
    page.text(36, 500, 18, "CONTROLS", true);
    page.rule(36, 492, page.width - 72, 1);
    controls.split("\n").forEach((line, index) => page.text(36, 470 - index * 16, 10, line));
    page.text(36, 330, 14, "PLAYING", true);
    page.rule(36, 322, page.width - 72, 1);
    page.text(36, 300, 9, "Collect the gems on the way to the goal. The level clear message");
    page.text(36, 288, 9, "reports how many gems you found. Falling off the level returns you");
    page.text(36, 276, 9, "to the start. Saves use the target's own save media.");
  });
  manual.page((page) => {
    page.text(36, 500, 18, "ACCESSIBILITY", true);
    page.rule(36, 492, page.width - 72, 1);
    ["Button and key remapping", "Colour-blind display palettes", "Adjustable game speed", "Captions for game events"].forEach((line, index) => page.text(36, 470 - index * 16, 10, line));
    page.text(36, 390, 18, "CREDITS", true);
    page.rule(36, 382, page.width - 72, 1);
    page.text(36, 360, 10, "Game design, code and art: you, the owner of this project.");
    page.text(36, 344, 10, "Generated with Orvlet game engine mode.");
    page.text(36, 328, 10, "No third-party engine, no copied art or music.");
    page.text(36, 80, 8, `Manual generated ${new Date().toISOString().slice(0, 10)}.`);
  });
  return manual.build(`${project.name} manual`);
}

function svgEscape(text: string): string {
  return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
}

/** Box art at the real keep-case size (5.4 x 7.5 in), 100 units per inch. */
export function boxArtSvg(project: GameProject, screenshot?: Buffer): string {
  const image = screenshot ? `<image x="0" y="130" width="540" height="375" preserveAspectRatio="xMidYMid slice" href="data:image/png;base64,${screenshot.toString("base64")}"/>` : `<rect x="0" y="130" width="540" height="375" fill="#1d2b3a"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="540" height="750" viewBox="0 0 540 750">
  <rect width="540" height="750" fill="#0b1020"/>
  ${image}
  <rect x="0" y="505" width="540" height="245" fill="#0b1020" opacity="0.92"/>
  <rect x="36" y="535" width="46" height="6" fill="#f4d35e"/>
  <text x="36" y="590" font-family="Helvetica, Arial, sans-serif" font-size="54" font-weight="bold" fill="#ffffff">${svgEscape(project.name)}</text>
  <text x="36" y="625" font-family="Helvetica, Arial, sans-serif" font-size="18" fill="#9fb0c4">A generated game for ${svgEscape(project.target)}</text>
  <text x="36" y="680" font-family="Helvetica, Arial, sans-serif" font-size="14" fill="#6f8299">Original art, music and code. One player. Controller and keyboard.</text>
  <text x="36" y="715" font-family="Helvetica, Arial, sans-serif" font-size="12" fill="#6f8299">Keep case 5.4 x 7.5 in / 137 x 190 mm</text>
</svg>
`;
}

/** Disc label at the real 4.7 in optical disc size, 100 units per inch. */
export function labelSvg(project: GameProject): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="470" height="470" viewBox="0 0 470 470">
  <defs><clipPath id="disc"><circle cx="235" cy="235" r="235"/></clipPath></defs>
  <g clip-path="url(#disc)">
    <rect width="470" height="470" fill="#101a2b"/>
    <circle cx="235" cy="235" r="210" fill="none" stroke="#f4d35e" stroke-width="3"/>
    <circle cx="235" cy="235" r="200" fill="none" stroke="#2f4a66" stroke-width="1"/>
    <text x="235" y="200" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="38" font-weight="bold" fill="#ffffff">${svgEscape(project.name)}</text>
    <text x="235" y="230" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="14" fill="#9fb0c4">STANDALONE macOS GAME</text>
    <text x="235" y="300" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="12" fill="#6f8299">Generated engine and original assets</text>
    <text x="235" y="318" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="12" fill="#6f8299">Disc label 4.7 in / 120 mm</text>
  </g>
  <circle cx="235" cy="235" r="16" fill="#faf9f5"/>
</svg>
`;
}

export interface ReleaseKitOptions {
  /** `<project>/dist` (already built). */
  dist: string;
  nativePath: string;
  appName: string;
  screenshot?: Buffer;
  controls: string;
}

export async function buildReleaseKit(root: string, project: GameProject, options: ReleaseKitOptions): Promise<GameReleaseKit> {
  const slug = slugify(project.name);
  const id = `release-${slug}-${Date.now().toString(36)}`;
  const folder = join(root, "release", slug);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const discStaging = join(folder, "disc-staging");
  await mkdir(discStaging, { recursive: true });
  await cp(options.nativePath, join(discStaging, `${options.appName}.app`), { recursive: true });
  await writeFile(join(discStaging, "README.txt"), `Insert this disc image, drag ${options.appName}.app to Applications, and play.\nThe app is signed ad-hoc by you/Orvlet on this Mac; it is not notarized by Apple.\n`, "utf8");
  const discImage = join(folder, `${slug}.dmg`);
  await exec("/usr/bin/hdiutil", ["create", "-volname", project.name.slice(0, 27), "-srcfolder", discStaging, "-ov", "-format", "UDZO", discImage], { timeout: 180_000 });
  await exec("/usr/bin/hdiutil", ["verify", discImage], { timeout: 120_000 });
  await rm(discStaging, { recursive: true, force: true });
  const label = join(folder, `${slug}-label.svg`);
  const boxArt = join(folder, `${slug}-box-art.svg`);
  const manual = join(folder, `${slug}-manual.pdf`);
  await writeFile(label, labelSvg(project), "utf8");
  await writeFile(boxArt, boxArtSvg(project, options.screenshot), "utf8");
  await writeFile(manual, manualPdf(project, options.controls));
  // A printed manual and case art next to the disc image, all in the project's release folder.
  const appInside = join(folder, "app");
  await mkdir(appInside, { recursive: true });
  await writeFile(join(appInside, "README.txt"), `The signed standalone app is inside ${slug}.dmg.\n`, "utf8");
  const files = (await readdir(folder)).sort();
  return {
    version: 1,
    id,
    createdAt: new Date().toISOString(),
    target: project.target,
    discImage: relativeTo(root, discImage),
    label: relativeTo(root, label),
    boxArt: relativeTo(root, boxArt),
    manual: relativeTo(root, manual),
    app: relativeTo(root, options.nativePath),
    signed: true,
    caseFormat: "DVD keep case 5.4 x 7.5 in (137 x 190 mm), 4.7 in optical disc",
    files: files.map((file) => relativeTo(root, join(folder, file))),
  };
}

function relativeTo(root: string, path: string): string {
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

export interface StoreKitOptions {
  /** base64 or data-URL PNGs captured from the running game. */
  screenshots: string[];
  trailerPath: string | null;
  nativePath: string;
  appName: string;
  release: GameReleaseKit;
  /** A ROM the project built for a cartridge console: the homebrew kit then carries a cartridge package (row 2886). */
  cartridge?: { romPath: string; platform: CartridgePlatform };
}

function decodeDataUrl(value: string): Buffer | null {
  const text = value.includes(",") ? value.slice(value.indexOf(",") + 1) : value;
  try {
    const buffer = Buffer.from(text, "base64");
    return buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50 ? buffer : null;
  } catch {
    return null;
  }
}

export async function buildStoreKit(root: string, project: GameProject, options: StoreKitOptions): Promise<GameStoreKit> {
  const slug = slugify(project.name);
  const id = `store-${slug}-${Date.now().toString(36)}`;
  const folder = join(root, "store", slug);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const screenshots: Buffer[] = options.screenshots.map(decodeDataUrl).filter((value): value is Buffer => value !== null);
  if (screenshots.length === 0) {
    // No UI capture was passed: the exported app's own snapshot path supplies real gameplay frames.
    const captures = await runNativeSelfTest(options.nativePath, join(folder, "capture"), true).catch(() => null);
    for (const file of captures?.captures ?? []) screenshots.push(await readFile(file));
  }
  if (screenshots.length === 0) throw new Error("Store packaging needs at least one real gameplay screenshot.");
  const screenshotFolder = join(folder, "screenshots");
  await mkdir(screenshotFolder, { recursive: true });
  const screenshotFiles: string[] = [];
  for (const [index, png] of screenshots.slice(0, 6).entries()) {
    const file = join(screenshotFolder, `screenshot-${index + 1}.png`);
    await writeFile(file, png);
    screenshotFiles.push(relativeTo(root, file));
  }
  const trailer = options.trailerPath && (await stat(options.trailerPath).then((info) => info.size > 0, () => false)) ? options.trailerPath : null;
  const trailerCopy = trailer ? join(folder, "trailer.webm") : null;
  if (trailer && trailerCopy) await copyFile(trailer, trailerCopy);
  const description = `${project.name} is a small platformer with an engine generated for it. Collect the gems on the way to the goal. The game ships with original art, an original chiptune driver for the target's sound chip, a level editor and accessibility options.`;
  const metadata = {
    name: project.name,
    bundleId: `local.orvlet.game.${project.id}`,
    version: "1.0",
    category: "Games / Action",
    shortDescription: "A generated platformer with its own engine.",
    description,
    priceTier: "free",
    languages: ["en"],
    copyright: `Copyright ${new Date().getFullYear()} the project owner`,
  };
  const macFolder = join(folder, "mac-app-store");
  await mkdir(macFolder, { recursive: true });
  await cp(options.nativePath, join(macFolder, `${options.appName}.app`), { recursive: true });
  await writeFile(join(macFolder, "metadata.json"), `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  const pkg = join(macFolder, `${slug}.pkg`);
  const pkgBuilt = await exec("/usr/bin/pkgbuild", ["--component", join(macFolder, `${options.appName}.app`), "--install-location", "/Applications", "--identifier", metadata.bundleId, "--version", "1.0", pkg], { timeout: 180_000 }).then(() => true, () => false);
  await writeFile(join(macFolder, "README.txt"), "The app is ad-hoc signed for local play and an unsigned installer component is included. App Store distribution needs the owner's Apple Developer ID certificate and notarization; publishing is the owner's action.\n", "utf8");
  const steamFolder = join(folder, "steam");
  await mkdir(steamFolder, { recursive: true });
  await writeFile(
    join(steamFolder, "storepage.json"),
    `${JSON.stringify({ appName: project.name, shortDescription: metadata.shortDescription, about: description, genres: ["Action", "Indie"], screenshots: screenshotFiles.map((file) => file.split("/").at(-1)), trailer: trailerCopy ? "trailer.webm" : null, priceUsd: 0 }, null, 2)}\n`,
    "utf8",
  );
  await writeFile(join(steamFolder, "depot.txt"), "Build the depot from the macOS app and the static export. Uploading needs the owner's Steamworks account and steamcmd; publishing is the owner's action.\n", "utf8");
  const itchFolder = join(folder, "itch");
  await mkdir(itchFolder, { recursive: true });
  await cp(join(root, "dist"), join(itchFolder, "site"), { recursive: true });
  await writeFile(join(itchFolder, "page.md"), `# ${project.name}\n\n${description}\n\nControls: ${project.target === "console-style" ? "controller first, keyboard fallback" : "keyboard or gamepad"}.\n\nUploading needs the owner's itch.io account; publishing is the owner's action.\n`, "utf8");
  const homebrewFolder = join(folder, "homebrew");
  await mkdir(homebrewFolder, { recursive: true });
  await copyFile(join(root, options.release.discImage), join(homebrewFolder, `${slug}.dmg`));
  await writeFile(join(homebrewFolder, "publish.txt"), `Homebrew cartridge and disc publishers receive ${slug}.dmg with the signed app, the label, box art and the printed manual from release/${slug}/. Sending it to a publisher is the owner's action.\n`, "utf8");
  const cartridgePackage = options.cartridge
    ? await writeCartridgePackage(homebrewFolder, slug, options.cartridge.platform, options.cartridge.romPath, labelSvg(project))
    : null;
  const stores: GameStoreKit["stores"] = [
    { id: "mac-app-store", files: [relativeTo(root, join(macFolder, "metadata.json")), relativeTo(root, join(macFolder, `${options.appName}.app`)), ...(pkgBuilt ? [relativeTo(root, pkg)] : [])], note: "Signed ad-hoc locally with an unsigned installer component; App Store signing and notarization need the owner's certificate." },
    { id: "steam", files: [relativeTo(root, join(steamFolder, "storepage.json")), relativeTo(root, join(steamFolder, "depot.txt"))], note: "Metadata, screenshots and trailer are ready; upload needs the owner's Steamworks account." },
    { id: "itch", files: [relativeTo(root, join(itchFolder, "page.md")), relativeTo(root, join(itchFolder, "site"))], note: "A playable static build and page copy are ready; upload needs the owner's itch.io account." },
    {
      id: "homebrew",
      files: [relativeTo(root, join(homebrewFolder, `${slug}.dmg`)), ...(cartridgePackage ? cartridgePackage.files.map((file) => relativeTo(root, file)) : [])],
      note: cartridgePackage
        ? `A cartridge package (${cartridgePackage.manifest.file}, header check ${cartridgePackage.manifest.header.checkByteOk ? "valid" : "invalid"}) and the disc image, label, box art and manual are ready for a cartridge/disc publisher.`
        : "The disc image, label, box art and manual are ready for a cartridge/disc publisher; no cartridge ROM was built for this project.",
    },
  ];
  return {
    version: 1,
    id,
    createdAt: new Date().toISOString(),
    signed: true,
    stores,
    screenshots: screenshotFiles,
    trailer: trailerCopy ? relativeTo(root, trailerCopy) : null,
  };
}
