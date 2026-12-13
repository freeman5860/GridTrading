// 生成桌面端图标（只依赖 Node 内置模块）：node desktop/make-icons.mjs
// 图案：网格线 + 一条上下波动的价格线。输出到 desktop/assets/。

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";

const OUT = new URL("./assets/", import.meta.url);
mkdirSync(OUT, { recursive: true });

// 价格折线（0~1 坐标，y 向下）
const LINE = [
  [0.16, 0.62],
  [0.32, 0.38],
  [0.48, 0.62],
  [0.64, 0.38],
  [0.84, 0.3],
];
const GRID_Y = [0.3, 0.46, 0.62, 0.78];

function distToSegment(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function inRoundedRect(x, y, r) {
  const cx = Math.min(Math.max(x, r), 1 - r);
  const cy = Math.min(Math.max(y, r), 1 - r);
  return Math.hypot(x - cx, y - cy) <= r;
}

/** 返回某个点的 RGBA（0~255） */
function appPixel(x, y) {
  // macOS 图标留出约 10% 边距
  const m = 0.1;
  const u = (x - m) / (1 - 2 * m);
  const v = (y - m) / (1 - 2 * m);
  if (u < 0 || u > 1 || v < 0 || v > 1 || !inRoundedRect(u, v, 0.22)) return [0, 0, 0, 0];
  if (LINE.slice(1).some((p, i) => distToSegment(u, v, LINE[i], p) < 0.045)) return [52, 211, 153, 255];
  if (GRID_Y.some((g) => Math.abs(v - g) < 0.012) && u > 0.12 && u < 0.88) return [96, 125, 170, 255];
  // 上深下浅的蓝色背景
  const k = v;
  return [Math.round(22 + 10 * k), Math.round(36 + 18 * k), Math.round(64 + 30 * k), 255];
}

/** 托盘图标：只有形状（黑色 + 透明度），macOS 作为模板图自动适配深浅色 */
function trayPixel(x, y, color) {
  const onLine = LINE.slice(1).some((p, i) => distToSegment(x, y, LINE[i], p) < 0.07);
  const onGrid = [0.3, 0.62, 0.86].some((g) => Math.abs(y - g) < 0.035) && x > 0.06 && x < 0.94;
  return onLine || onGrid ? [...color, 255] : [0, 0, 0, 0];
}

function render(size, pixel, ss = 4) {
  const data = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const acc = [0, 0, 0, 0];
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = pixel((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size);
          const a = c[3] / 255;
          acc[0] += c[0] * a;
          acc[1] += c[1] * a;
          acc[2] += c[2] * a;
          acc[3] += c[3];
        }
      }
      const n = ss * ss;
      const alpha = acc[3] / n;
      const i = (py * size + px) * 4;
      const w = alpha > 0 ? 255 / alpha / n : 0;
      data[i] = Math.round(acc[0] * w);
      data[i + 1] = Math.round(acc[1] * w);
      data[i + 2] = Math.round(acc[2] * w);
      data[i + 3] = Math.round(alpha);
    }
  }
  return png(size, size, data);
}

function png(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

const files = {
  "icon.png": render(1024, appPixel, 2),
  "trayTemplate.png": render(16, (x, y) => trayPixel(x, y, [0, 0, 0])),
  "trayTemplate@2x.png": render(32, (x, y) => trayPixel(x, y, [0, 0, 0])),
  "tray.png": render(32, appPixel),
};
for (const [name, buf] of Object.entries(files)) {
  writeFileSync(new URL(name, OUT), buf);
  console.log(`desktop/assets/${name}  ${buf.length} bytes`);
}
