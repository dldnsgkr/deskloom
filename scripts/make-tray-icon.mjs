// Writes the two tray icons without dependencies (node:zlib only):
//   src-tauri/icons/tray.png      44x44, black glyph with alpha (macOS template image)
//   src-tauri/icons/tray@win.png  32x32, coloured glyph on transparent
// The glyph is a rounded-square window frame with one drop inside.
// Run: node scripts/make-tray-icon.mjs
import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "icons");

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (crc ^ buf[i]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Coverage 0..1 of the glyph at (x, y) in unit space (0..1), by signed distance.
function sdRoundRect(x, y, half, r) {
  const qx = Math.abs(x - 0.5) - half + r;
  const qy = Math.abs(y - 0.5) - half + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

// A drop: a circle at the bottom joined to a point at the top (tangent lines), as a distance estimate.
function sdDrop(x, y, cx, cy, r, tipY) {
  const circle = Math.hypot(x - cx, y - cy) - r;
  const h = cy - tipY; // distance from circle centre to tip
  const sin = r / h;
  const cos = Math.sqrt(1 - sin * sin);
  // inside the cone between the tip and the circle
  const dy = y - tipY;
  const half = dy > 0 ? dy * (sin / cos) : -1;
  const cone = Math.abs(x - cx) - half;
  const coneCut = Math.max(cone * cos, tipY - y, y - cy);
  return Math.min(circle, coneCut);
}

function render(size, colour) {
  const buf = Buffer.alloc(size * size * 4);
  const aa = 1 / size; // one pixel in unit space
  const cover = (d) => Math.min(1, Math.max(0, 0.5 - d / aa));
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const x = (px + 0.5) / size;
      const y = (py + 0.5) / size;
      const outer = sdRoundRect(x, y, 0.44, 0.14);
      const frame = Math.max(outer, -(outer + 0.075)); // a ring 0.075 thick
      const drop = sdDrop(x, y, 0.5, 0.56, 0.12, 0.26);
      const a = Math.max(cover(frame), cover(drop));
      const i = (py * size + px) * 4;
      buf[i] = colour[0];
      buf[i + 1] = colour[1];
      buf[i + 2] = colour[2];
      buf[i + 3] = Math.round(a * 255);
    }
  }
  return buf;
}

writeFileSync(join(out, "tray.png"), png(44, render(44, [0, 0, 0])));
writeFileSync(join(out, "tray@win.png"), png(32, render(32, [74, 144, 226])));
console.log("wrote tray.png and tray@win.png");
