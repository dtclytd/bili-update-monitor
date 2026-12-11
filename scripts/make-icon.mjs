// 生成站点图标 public/favicon.ico —— 与页头 LOGO（那个粉底渐变的「B」方块）同款。
//
// 跑法：node scripts/make-icon.mjs
// 依赖：sharp（Next.js 自带，无需额外安装）
//
// 设计对照（src/app/globals.css 的 .logo）：
//   34px 方块 / 圆角 10px / 135deg 线性渐变 #fb7299 → #ff9fbc / 深色粗体 B (#1a1016)
//
// ⚠️ 唯一一处与页头不完全一致的地方：**字号**。
//    页头 LOGO 用 15px，B 只占方块高度的 31%，缩到 16px 的浏览器标签页里几乎看不清。
//    这里用 22px（视觉高度约 46%），既认得出来、又保留了原来的留白比例。
//    想严格 1:1 复刻页头就把 FONT_SIZE 改回 15。
//
// ICO 容器是手工拼的（sharp 不写 ICO）：现代浏览器都支持 ICO 内嵌 PNG。

import sharp from "sharp";
import { writeFileSync } from "node:fs";

const SIZE = 34; // 与 .logo 的 width/height 一致
const RADIUS = 10; // 与 .logo 的 border-radius 一致
const FONT_SIZE = 22; // 页头是 15，这里放大以保证 16px 下可辨认
const SIZES = [16, 32, 48, 64, 128, 256];

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#fb7299"/>
      <stop offset="1" stop-color="#ff9fbc"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="${SIZE}" height="${SIZE}" rx="${RADIUS}" ry="${RADIUS}" fill="url(#g)"/>
  <text x="${SIZE / 2}" y="${SIZE / 2}" font-family="Arial, Helvetica, sans-serif"
        font-size="${FONT_SIZE}" font-weight="700" fill="#1a1016"
        text-anchor="middle" dominant-baseline="central">B</text>
</svg>`;

// 先按大尺寸栅格化再缩到目标尺寸，边缘比直接小尺寸渲染更干净
const pngs = [];
for (const s of SIZES) {
  const buf = await sharp(Buffer.from(svg), { density: 384 })
    .resize(s, s, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 })
    .toBuffer();
  pngs.push({ size: s, buf });
}

// ---- 拼 ICO 容器 ----
// ICONDIR      : reserved(2)=0, type(2)=1, count(2)
// ICONDIRENTRY : width(1), height(1), colors(1)=0, reserved(1)=0,
//                planes(2)=1, bitCount(2)=32, bytesInRes(4), imageOffset(4)
//                （宽高为 256 时写 0）
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(pngs.length, 4);

const dir = Buffer.alloc(16 * pngs.length);
let offset = 6 + 16 * pngs.length;
pngs.forEach(({ size, buf }, i) => {
  const b = i * 16;
  const dim = size >= 256 ? 0 : size;
  dir.writeUInt8(dim, b + 0);
  dir.writeUInt8(dim, b + 1);
  dir.writeUInt8(0, b + 2);
  dir.writeUInt8(0, b + 3);
  dir.writeUInt16LE(1, b + 4);
  dir.writeUInt16LE(32, b + 6);
  dir.writeUInt32LE(buf.length, b + 8);
  dir.writeUInt32LE(offset, b + 12);
  offset += buf.length;
});

const ico = Buffer.concat([header, dir, ...pngs.map((p) => p.buf)]);
const out = "public/favicon.ico";
writeFileSync(out, ico);
console.log(`${out}  ${ico.length} bytes（尺寸 ${SIZES.join("/")}）`);
