/**
 * Generates crisp, lightweight light & dark iOS PWA launch splash PNGs
 * (`apple-touch-startup-image`) with the centered Bodo mark, using only
 * Bun's built-in zlib (`Bun.deflateSync`) — zero external dependencies.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export interface SplashSpec {
  id: string;
  w: number;
  h: number;
  deviceWidth: number;
  deviceHeight: number;
  dpr: number;
}

export const SPLASH_SPECS: readonly SplashSpec[] = [
  { id: "1320x2868", w: 1320, h: 2868, deviceWidth: 440, deviceHeight: 956, dpr: 3 },
  { id: "1206x2622", w: 1206, h: 2622, deviceWidth: 402, deviceHeight: 874, dpr: 3 },
  { id: "1290x2796", w: 1290, h: 2796, deviceWidth: 430, deviceHeight: 932, dpr: 3 },
  { id: "1179x2556", w: 1179, h: 2556, deviceWidth: 393, deviceHeight: 852, dpr: 3 },
  { id: "1170x2532", w: 1170, h: 2532, deviceWidth: 390, deviceHeight: 844, dpr: 3 },
  { id: "1125x2436", w: 1125, h: 2436, deviceWidth: 375, deviceHeight: 812, dpr: 3 },
  { id: "750x1334", w: 750, h: 1334, deviceWidth: 375, deviceHeight: 667, dpr: 2 },
];

type Rgb = readonly [number, number, number];

// Distance from point (px, py) to line segment (ax, ay)-(bx, by)
function distSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, (wx * vx + wy * vy) / lenSq));
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return Math.hypot(dx, dy);
}

// CRC32 table for PNG chunks
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function renderSplashPng(w: number, h: number, theme: "light" | "dark"): Uint8Array {
  const bg: Rgb = theme === "dark" ? [16, 16, 16] : [255, 255, 255];
  const fg: Rgb = theme === "dark" ? [250, 250, 250] : [23, 23, 23];
  const dot: Rgb = theme === "dark" ? [61, 190, 108] : [46, 158, 86];

  const stride = 1 + w * 3;
  const raw = new Uint8Array(stride * h);

  // Fill one solid row and copy it across all rows (fast)
  const solidRow = new Uint8Array(stride);
  solidRow[0] = 0;
  for (let x = 0; x < w; x++) {
    const o = 1 + x * 3;
    solidRow[o] = bg[0];
    solidRow[o + 1] = bg[1];
    solidRow[o + 2] = bg[2];
  }
  for (let y = 0; y < h; y++) {
    raw.set(solidRow, y * stride);
  }

  // Draw the Bodo glyph (same 32x32 viewBox as Logo.tsx) centered at ~20% of screen width
  const glyphSize = Math.round(Math.min(w, h) * 0.19);
  const scale = glyphSize / 32;
  const ox = (w - glyphSize) / 2;
  const oy = (h - glyphSize) / 2;
  const halfStroke = 1.8 * scale;
  const dotRadius = 2.3 * scale;

  const segments: Array<[number, number, number, number]> = [
    [5, 12, 25, 12],
    [15, 4, 15, 29],
    [9, 18.5, 5.5, 24.5],
    [21, 18.5, 24.5, 24.5],
  ].map(([ax, ay, bx, by]) => [ox + ax * scale, oy + ay * scale, ox + bx * scale, oy + by * scale]);

  const dots: Array<[number, number]> = [
    [ox + 22.2 * scale, oy + 5 * scale],
    [ox + 27.9 * scale, oy + 5 * scale],
  ];

  const minX = Math.max(0, Math.floor(ox - 4));
  const maxX = Math.min(w - 1, Math.ceil(ox + glyphSize + 4));
  const minY = Math.max(0, Math.floor(oy - 4));
  const maxY = Math.min(h - 1, Math.ceil(oy + glyphSize + 4));

  for (let y = minY; y <= maxY; y++) {
    const py = y + 0.5;
    const rowOff = y * stride;
    for (let x = minX; x <= maxX; x++) {
      const px = x + 0.5;
      let dStroke = Infinity;
      for (let i = 0; i < segments.length; i++) {
        const s = segments[i]!;
        const d = distSegment(px, py, s[0], s[1], s[2], s[3]) - halfStroke;
        if (d < dStroke) dStroke = d;
      }
      let dDot = Infinity;
      for (let i = 0; i < dots.length; i++) {
        const c = dots[i]!;
        const d = Math.hypot(px - c[0], py - c[1]) - dotRadius;
        if (d < dDot) dDot = d;
      }

      const aStroke = Math.max(0, Math.min(1, 0.5 - dStroke));
      const aDot = Math.max(0, Math.min(1, 0.5 - dDot));
      if (aStroke === 0 && aDot === 0) continue;

      let r = bg[0];
      let g = bg[1];
      let b = bg[2];
      if (aStroke > 0) {
        r = r + (fg[0] - r) * aStroke;
        g = g + (fg[1] - g) * aStroke;
        b = b + (fg[2] - b) * aStroke;
      }
      if (aDot > 0) {
        r = r + (dot[0] - r) * aDot;
        g = g + (dot[1] - g) * aDot;
        b = b + (dot[2] - b) * aDot;
      }
      const o = rowOff + 1 + x * 3;
      raw[o] = Math.round(r);
      raw[o + 1] = Math.round(g);
      raw[o + 2] = Math.round(b);
    }
  }

  // Wrap deflate with zlib header + Adler32 checksum (PNG IDAT expects zlib stream)
  const compressed = Bun.deflateSync(raw, { level: 6 });
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < raw.length; i++) {
    s1 = (s1 + raw[i]!) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  const adler = ((s2 << 16) | s1) >>> 0;
  const zlib = new Uint8Array(2 + compressed.length + 4);
  zlib[0] = 0x78;
  zlib[1] = 0x9c;
  zlib.set(compressed, 2);
  new DataView(zlib.buffer).setUint32(2 + compressed.length, adler, false);

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, w, false);
  ihdrView.setUint32(4, h, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", zlib);
  const c3 = pngChunk("IEND", new Uint8Array(0));

  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let p = 0;
  for (const part of [sig, c1, c2, c3]) {
    png.set(part, p);
    p += part.length;
  }
  return png;
}

export async function generateSplashScreens(outDir: string): Promise<void> {
  const splashDir = path.join(outDir, "splash");
  await mkdir(splashDir, { recursive: true });
  const writes: Array<Promise<void>> = [];
  for (const spec of SPLASH_SPECS) {
    for (const theme of ["light", "dark"] as const) {
      const target = path.join(splashDir, `${spec.id}-${theme}.png`);
      writes.push(writeFile(target, renderSplashPng(spec.w, spec.h, theme)));
    }
  }
  await Promise.all(writes);
}
