'use strict';
/**
 * mac/app/make-icon.js — 生成 macOS 应用图标 app.icns
 *
 * 图形沿用 Windows 版 app.ico 的构成（蓝色圆角方块 + 白色录制圆点），按 macOS 的画布规范重绘：
 * 圆角方块占画布 82%，四周留透明边距，提供 16 ~ 1024 像素共 7 个尺寸（含 @2x 标记）。
 * 用浏览器渲染各尺寸 PNG（避免手写像素编码），再按 icns 容器格式拼装。
 *
 * 用法：node mac/app/make-icon.js        （在仓库根目录；产物 mac/app/app.icns）
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const OUT = path.join(__dirname, 'app.icns');
// [icns 类型, 像素尺寸]：icp4~ic10 为 1x，ic11~ic14 为 2x 标记（系统按屏幕密度选用）
const SIZES = [
  ['icp4', 16], ['icp5', 32], ['ic11', 32], ['icp6', 64], ['ic12', 64],
  ['ic07', 128], ['ic13', 256], ['ic08', 256], ['ic14', 512], ['ic09', 512], ['ic10', 1024],
];

function iconHtml(n) {
  const side = n * 0.82;
  const inset = (n - side) / 2;
  const radius = side * 0.2237; // 近似 macOS 的圆角比例
  const dot = n * 0.40;
  const dotInset = (n - dot) / 2;
  return `<!doctype html><html><body style="margin:0;background:transparent">
<div style="position:relative;width:${n}px;height:${n}px">
  <div style="position:absolute;left:${inset}px;top:${inset}px;width:${side}px;height:${side}px;
    border-radius:${radius}px;background:linear-gradient(155deg,#4b8cf2 0%,#2f6fdb 58%,#245fc4 100%);
    box-shadow:inset 0 0 0 ${Math.max(1, n / 340)}px rgba(255,255,255,.16)"></div>
  <div style="position:absolute;left:${dotInset}px;top:${dotInset}px;width:${dot}px;height:${dot}px;
    border-radius:50%;background:#ffffff"></div>
</div></body></html>`;
}

async function launch() {
  for (const options of [{}, { channel: 'msedge' }, { channel: 'chrome' }]) {
    try { return await chromium.launch(options); } catch { /* 换下一个可用浏览器 */ }
  }
  throw new Error('没有可用的浏览器内核来渲染图标');
}

function buildIcns(images) {
  const chunks = images.map(({ type, png }) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(8 + png.length, 4);
    return Buffer.concat([head, png]);
  });
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(8 + chunks.reduce((n, c) => n + c.length, 0), 4);
  return Buffer.concat([head, ...chunks]);
}

(async () => {
  const browser = await launch();
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const images = [];
  const rendered = new Map(); // 同一像素尺寸只渲染一次（1x 与 2x 标记共用图像）
  for (const [type, n] of SIZES) {
    if (!rendered.has(n)) {
      await page.setViewportSize({ width: n, height: n });
      await page.setContent(iconHtml(n));
      rendered.set(n, await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: n, height: n } }));
    }
    const png = rendered.get(n);
    images.push({ type, png });
  }
  await browser.close();
  const icns = buildIcns(images);
  fs.writeFileSync(OUT, icns);
  const preview = process.argv[2];
  if (preview) fs.writeFileSync(preview, images.find((i) => i.type === 'ic09').png);
  console.log('已生成 ' + OUT + '（' + images.length + ' 个尺寸，' + (icns.length / 1024).toFixed(0) + ' KB）');
})().catch((err) => { console.error(err); process.exit(1); });
