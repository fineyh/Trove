// Regenerate every app icon under src-tauri/icons from the three SVG sources:
//
//   source.svg        everything, except
//   source-small.svg  32 px and below (simplified art): the small .ico layers,
//                     32x32.png and Square30x30Logo.png
//   source-mac.svg    icon.icns (the bubble on a tile, as macOS expects)
//   source-web.svg    web/, the phone's home screen (served by mobile access)
//
// Usage:  npm run icons
import { execSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const icons = join(root, "src-tauri", "icons");
const SMALL_MAX = 32;

function generate(source, outDir, sizes) {
  const png = sizes ? ` -p ${sizes.join(",")}` : "";
  execSync(`npx tauri icon "${join(icons, source)}" -o "${outDir}"${png}`, { cwd: root, stdio: "pipe" });
}

/** Size → the name the phone's page asks for. */
const WEB = { 180: "apple-touch-icon.png", 192: "icon-192.png", 512: "icon-512.png" };

/** An .ico is a 6-byte header, one 16-byte entry per layer, then the layers. */
function readIco(path) {
  const buf = readFileSync(path);
  return Array.from({ length: buf.readUInt16LE(4) }, (_, i) => {
    const entry = 6 + i * 16;
    const size = buf.readUInt32LE(entry + 8);
    const offset = buf.readUInt32LE(entry + 12);
    return {
      px: buf[entry] || 256, // a width byte of 0 means 256
      head: buf.subarray(entry, entry + 12),
      data: buf.subarray(offset, offset + size),
    };
  });
}

function writeIco(path, layers) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(layers.length, 4);
  let offset = 6 + 16 * layers.length;
  const entries = layers.map((layer) => {
    const entry = Buffer.alloc(16);
    layer.head.copy(entry);
    entry.writeUInt32LE(offset, 12);
    offset += layer.data.length;
    return entry;
  });
  writeFileSync(path, Buffer.concat([header, ...entries, ...layers.map((l) => l.data)]));
}

const tmp = mkdtempSync(join(tmpdir(), "trove-icons-"));
try {
  const small = join(tmp, "small");
  const mac = join(tmp, "mac");
  generate("source.svg", icons);
  generate("source-small.svg", small);
  generate("source-mac.svg", mac);
  const web = join(tmp, "web");
  generate("source-web.svg", web, Object.keys(WEB));

  for (const name of ["32x32.png", "Square30x30Logo.png"]) copyFileSync(join(small, name), join(icons, name));
  copyFileSync(join(mac, "icon.icns"), join(icons, "icon.icns"));
  mkdirSync(join(icons, "web"), { recursive: true });
  for (const [px, name] of Object.entries(WEB)) copyFileSync(join(web, `${px}x${px}.png`), join(icons, "web", name));

  const smallLayers = new Map(readIco(join(small, "icon.ico")).map((l) => [l.px, l]));
  const layers = readIco(join(icons, "icon.ico")).map((l) => (l.px <= SMALL_MAX ? smallLayers.get(l.px) ?? l : l));
  writeIco(join(icons, "icon.ico"), layers);

  console.log(`icons: wrote ${icons} (.ico layers: ${layers.map((l) => l.px).join(", ")})`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
