'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
let sharpnessFaceApi = null;
try { sharpnessFaceApi = require('./sharpness'); } catch {}

// 预计算 sRGB <-> Linear 查找表，避免像素循环里重复调用 Math.pow
const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const s = i / 255;
  SRGB_TO_LIN[i] = s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}
const LIN_LUT_SIZE = 16384;
const LIN_TO_SRGB = new Uint8Array(LIN_LUT_SIZE + 1);
for (let i = 0; i <= LIN_LUT_SIZE; i++) {
  const l = i / LIN_LUT_SIZE;
  const s = l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
  LIN_TO_SRGB[i] = Math.max(0, Math.min(255, Math.round(s * 255)));
}

// 肤色软遮罩与线性提亮快速查表（消除全图循环中的 Math.exp / Math.pow）
const SKIN_EXP_N = 512;
const SKIN_EXP_MAX = 12;
const SKIN_EXP_LUT = new Float32Array(SKIN_EXP_N + 1);
for (let i = 0; i <= SKIN_EXP_N; i++) {
  const d2 = (i / SKIN_EXP_N) * SKIN_EXP_MAX;
  SKIN_EXP_LUT[i] = Math.exp(-0.5 * d2);
}
const SKIN_POW2_N = 512;
const SKIN_POW2_MAX = 1.65;
const SKIN_POW2_LUT = new Float32Array(SKIN_POW2_N + 1);
for (let i = 0; i <= SKIN_POW2_N; i++) {
  SKIN_POW2_LUT[i] = Math.pow(2, (i / SKIN_POW2_N) * SKIN_POW2_MAX);
}

/**
 * 基于 YuNet 人脸 5 点关键点（双眼/鼻尖/嘴角）对双颊 + 额头做活体肤色采样，
 * 获取当前光照下真实肤色在 YCbCr 空间的色度中心与自适应分布宽度。
 * 无人脸或采样不足时，回退至通用自然肤色色度中心。
 */
function sampleSkinProfilesFromRgb8(rgb8, w, h, faces) {
  const fallback = [{ cb0: 108, cr0: 148, invCb2: 1 / (13.5 * 13.5), invCr2: 1 / (13.5 * 13.5) }];
  if (!rgb8 || !w || !h || !Array.isArray(faces) || !faces.length) return fallback;

  const sorted = faces
    .filter((f) => f && f.w > 0.015 && f.h > 0.015)
    .slice()
    .sort((a, b) => (b.w * b.h) - (a.w * a.h))
    .slice(0, 6);
  if (!sorted.length) return fallback;

  const clusters = [];
  for (const f of sorted) {
    const fx = f.x * w, fy = f.y * h, fw = f.w * w, fh = f.h * h;
    const rex = f.re ? f.re.x * w : fx + fw * 0.32;
    const rey = f.re ? f.re.y * h : fy + fh * 0.38;
    const lex = f.le ? f.le.x * w : fx + fw * 0.68;
    const ley = f.le ? f.le.y * h : fy + fh * 0.38;
    const ex = (rex + lex) * 0.5;
    const ey = (rey + ley) * 0.5;
    const ed = Math.max(fw * 0.30, Math.hypot(lex - rex, ley - rey));
    const rmy = f.rm ? f.rm.y * h : ey + ed * 0.85;
    const lmy = f.lm ? f.lm.y * h : ey + ed * 0.85;
    const patches = [
      // 右颊（画面左侧脸颊，避开眼睑与嘴角）
      { cx: rex - ed * 0.08, cy: rey + (rmy - rey) * 0.52, r: Math.max(4, ed * 0.25) },
      // 左颊（画面右侧脸颊）
      { cx: lex + ed * 0.08, cy: ley + (lmy - ley) * 0.52, r: Math.max(4, ed * 0.25) },
      // 额头中心（避开眉毛与发际线）
      { cx: ex, cy: Math.max(fy + fh * 0.14, ey - ed * 0.52), r: Math.max(4, ed * 0.22) },
    ];

    const cbs = [];
    const crs = [];
    for (const p of patches) {
      const r = p.r;
      const r2 = r * r;
      const x0 = Math.max(0, Math.floor(p.cx - r));
      const x1 = Math.min(w - 1, Math.ceil(p.cx + r));
      const y0 = Math.max(0, Math.floor(p.cy - r));
      const y1 = Math.min(h - 1, Math.ceil(p.cy + r));
      const step = Math.max(1, Math.floor(r / 12));
      for (let y = y0; y <= y1; y += step) {
        const dy = y - p.cy;
        const row = y * w * 3;
        for (let x = x0; x <= x1; x += step) {
          const dx = x - p.cx;
          if (dx * dx + dy * dy > r2) continue;
          const idx = row + x * 3;
          const R = rgb8[idx], G = rgb8[idx + 1], B = rgb8[idx + 2];
          const Y = 0.299 * R + 0.587 * G + 0.114 * B;
          if (Y < 26 || Y > 240) continue;
          const Cb = -0.168736 * R - 0.331264 * G + 0.5 * B + 128;
          const Cr = 0.5 * R - 0.418688 * G - 0.081312 * B + 128;
          // 宽容覆盖从强冷白平衡（wt=-200）到强暖黄光（wt=+200）的真实人脸肤色
          if (Cb < 52 || Cb > 168 || Cr < 114 || Cr > 192) continue;
          cbs.push(Cb);
          crs.push(Cr);
        }
      }
    }

    if (cbs.length < 16) continue;
    cbs.sort((a, b) => a - b);
    crs.sort((a, b) => a - b);
    const cb0 = cbs[cbs.length >> 1];
    const cr0 = crs[crs.length >> 1];
    const devCb = cbs.map((v) => Math.abs(v - cb0)).sort((a, b) => a - b);
    const devCr = crs.map((v) => Math.abs(v - cr0)).sort((a, b) => a - b);
    const madCb = devCb[devCb.length >> 1] * 1.4826;
    const madCr = devCr[devCr.length >> 1] * 1.4826;
    // 兼顾脸颊亮部与耳跟/下颌阴影色偏，分布宽度限定在 [9.0, 14.5]
    const sigCb = Math.max(9.0, Math.min(14.5, madCb * 1.95 + 3.2));
    const sigCr = Math.max(9.0, Math.min(14.5, madCr * 1.95 + 3.2));

    let merged = false;
    for (const c of clusters) {
      if (Math.hypot(c.cb0 - cb0, c.cr0 - cr0) < 6.5) {
        c.cb0 = (c.cb0 + cb0) * 0.5;
        c.cr0 = (c.cr0 + cr0) * 0.5;
        const nSigCb = Math.max(Math.sqrt(1 / c.invCb2), sigCb);
        const nSigCr = Math.max(Math.sqrt(1 / c.invCr2), sigCr);
        c.invCb2 = 1 / (nSigCb * nSigCb);
        c.invCr2 = 1 / (nSigCr * nSigCr);
        merged = true;
        break;
      }
    }
    if (!merged && clusters.length < 3) {
      clusters.push({ cb0, cr0, invCb2: 1 / (sigCb * sigCb), invCr2: 1 / (sigCr * sigCr) });
    }
  }
  return clusters.length ? clusters : fallback;
}

/**
 * 构建柔和的头肩/躯干空间先验权重表（64×64）：
 * 人脸与下方颈/肩/躯干区域权重为 1.0，画面远处无关暖色背景平滑衰减至 0.28，
 * 在不切割手臂的前提下有效减轻暖墙/木地板误提亮。
 */
function buildSkinSpatialPriorGrid(faces, gridN = 64) {
  if (!Array.isArray(faces) || !faces.length) return null;
  const valid = faces.filter((f) => f && f.w > 0.015 && f.h > 0.015).slice(0, 6);
  if (!valid.length) return null;
  const grid = new Float32Array(gridN * gridN);
  for (let gy = 0; gy < gridN; gy++) {
    const ny = (gy + 0.5) / gridN;
    for (let gx = 0; gx < gridN; gx++) {
      const nx = (gx + 0.5) / gridN;
      let best = 0.15;
      for (const f of valid) {
        const cx = f.x + f.w * 0.5;
        const cy = f.y + f.h * 0.5;
        const fw = Math.max(0.04, f.w);
        const fh = Math.max(0.04, f.h);
        // 头部椭圆
        const dhx = (nx - cx) / (fw * 1.15);
        const dhy = (ny - cy) / (fh * 1.25);
        const dHead = Math.hypot(dhx, dhy);
        // 颈部 + 肩膀 + 上半身 + 手臂 + 坐姿/全身腿部柔和羽化区
        const dbx = (nx - cx) / (fw * 2.85);
        const dby = (ny - (cy + fh * 3.00)) / (fh * 4.60);
        const dBody = Math.hypot(dbx, dby);
        const d = dHead < dBody ? dHead : dBody;
        const w = d <= 1 ? 1.0 : 0.18 + 0.82 * Math.exp(-0.70 * (d - 1) * (d - 1));
        if (w > best) best = w;
      }
      grid[gy * gridN + gx] = best;
    }
  }
  return { grid, gridN };
}

/** 计算单个 sRGB 像素的自适应肤色软权重与命中的肤色簇（{ m, cb, cr, cluster }） */
function evalSkinMaskDetail(R, G, B, clusters, spatW) {
  const Y = 0.299 * R + 0.587 * G + 0.114 * B;
  if (Y < 16 || Y > 252) return null;
  const Cb = -0.168736 * R - 0.331264 * G + 0.5 * B + 128;
  const Cr = 0.5 * R - 0.418688 * G - 0.081312 * B + 128;

  let bestW = 0;
  let bestCluster = clusters[0];
  for (let k = 0; k < clusters.length; k++) {
    const c = clusters[k];
    const dCb = Cb - c.cb0;
    const dCr = Cr - c.cr0;
    // 非对称色度匹配：人脸上妆通常比颈/肩/手臂/腿部与阴影处更冷白（Cb 更高），
    // 向偏暖侧（dCb < 0）适度放宽分布宽度，让肩颈腿部与阴影同步入罩去黄，同时向冷灰/青蓝侧（dCb > 0）保持紧致防背景误伤
    const invCb2 = (dCb < 0 && c.cb0 > 110) ? Math.min(c.invCb2, 1 / (16.5 * 16.5)) : c.invCb2;
    const d2 = dCb * dCb * invCb2 + dCr * dCr * c.invCr2;
    if (d2 >= SKIN_EXP_MAX) continue;
    const w = SKIN_EXP_LUT[(d2 / SKIN_EXP_MAX * SKIN_EXP_N) | 0];
    if (w > bestW) { bestW = w; bestCluster = c; }
  }
  if (bestW < 0.02) return null;

  // 自适应肤色门限：正常/较白人像（cGrayDist >= 11）仍用物理暖度门限隔离灰墙与青蓝背景；
  // 仅当强冷色温（如 wt=-77）让人脸本身进入中性冷粉区时放宽门限，并收紧头部外的背景权重
  const cDiff = bestCluster.cr0 - bestCluster.cb0;
  const cGrayDist = Math.hypot(bestCluster.cb0 - 128, bestCluster.cr0 - 128);
  let wGate = 1;
  if (cGrayDist >= 11) {
    const diff = Cr - Cb;
    const minCr = Math.min(130, bestCluster.cr0 - 12);
    const minDiff = Math.min(8, cDiff - 10);
    if (Cr <= minCr || diff <= minDiff) return null;
    const wCr = Cr < minCr + 7 ? (Cr - minCr) / 7 : 1;
    const wDiff = diff < minDiff + 9 ? (diff - minDiff) / 9 : 1;
    wGate = wCr * wDiff;
  } else {
    if (spatW < 0.35) wGate = spatW * spatW;
  }

  // 保护黑瞳孔/睫毛/深色阴影与极亮眼神光/高光死白
  const wLo = Y < 44 ? (Y - 16) / 28 : 1;
  const wHi = Y > 234 ? (252 - Y) / 18 : 1;
  const m = bestW * wGate * wLo * wHi * spatW;
  return m > 0.015 ? { m, cb: Cb, cr: Cr, cluster: bestCluster } : null;
}

/**
 * 线性空间肤色提亮 + 自适应去黄美白 + 佳能式蜜桃粉嫩：
 * - aBright（肤色提亮）：高光保护平滑提亮，保留原肤色质感（仅极轻去闷）
 * - aWhite（肤色美白/去黄）：兼顾人脸均值与单像素局部偏黄程度，定向去绿黄、补蓝并保留健康粉润
 * - aRosy（肤色粉嫩）：中高亮苹果肌向 10°~14° 蜜桃粉轻旋（R 轻抬、G 轻压、B 克制不反超 G 防发紫），暗部阴影自动收敛
 */
function applyLinearSkinAdjust(r, g, b, aBright, aWhite, cb0, cr0, pixCb = cb0, pixCr = cr0, aRosy = 0) {
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const yRatio = y / 0.72;
  const hiGuard = 1 / (1 + yRatio * yRatio);
  const stops = (0.88 * aBright + 0.44 * aWhite + 0.12 * aRosy) * hiGuard;
  const lift = stops <= 0 ? 1 : (stops >= SKIN_POW2_MAX ? SKIN_POW2_LUT[SKIN_POW2_N] : SKIN_POW2_LUT[(stops / SKIN_POW2_MAX * SKIN_POW2_N) | 0]);
  let nr = r * lift;
  let ng = g * lift;
  let nb = b * lift;

  // 兼顾全脸均值与局部皮肤像素偏黄度（健康透粉白皙基准：Cb≈121, Cr≈141）
  const effCb = Math.min(cb0, pixCb * 0.75 + cb0 * 0.25);
  const effCr = Math.max(cr0, pixCr * 0.75 + cr0 * 0.25);
  const yellowExcess = Math.max(0, Math.min(1.4, (121 - effCb) / 25));
  const redExcess = Math.max(0, Math.min(1.2, (effCr - 143) / 22));

  if (aWhite > 0.001) {
    const ye = yellowExcess * aWhite;
    const re = redExcess * aWhite;
    // 去黄保粉配方：优先压黄绿(G↓)与补蓝(B↑)，红通道仅轻压过曝红斑并保留健康粉气，杜绝“压红提绿”发蜡黄
    const rg = 1 - 0.06 * ye - 0.05 * re + 0.025 * aWhite;
    const gg = 1 - 0.10 * ye - 0.015 * aWhite;
    const bg = 1 + 0.54 * ye + 0.055 * aWhite;
    const norm = 0.2126 * rg + 0.7152 * gg + 0.0722 * bg;
    const invN = 1 / Math.max(0.2, norm);
    nr *= rg * invN;
    ng *= gg * invN;
    nb *= bg * invN;
  }

  // 透亮去浊：已白净肤色（yellowExcess≈0）仅极轻柔化(8%)保留气色不发灰，偏黄皮肤按偏黄度加强去浊
  const desat = Math.min(0.42, 0.06 * aBright + (0.08 + 0.22 * yellowExcess) * aWhite);
  if (desat > 0.001) {
    const y2 = 0.2126 * nr + 0.7152 * ng + 0.0722 * nb;
    nr = nr + (y2 - nr) * desat;
    ng = ng + (y2 - ng) * desat;
    nb = nb + (y2 - nb) * desat;
  }

  // 佳能式蜜桃粉嫩：重点作用在中高亮苹果肌，阴影与极亮高光平滑收敛；B 通道以 G 为上限，杜绝洋红发紫
  if (aRosy > 0.001) {
    const y3 = 0.2126 * nr + 0.7152 * ng + 0.0722 * nb;
    const wShad = y3 < 0.04 ? 0.22 : (y3 < 0.22 ? 0.22 + 0.78 * ((y3 - 0.04) / 0.18) : 1.0);
    const wSpec = y3 > 0.78 ? Math.max(0.18, 1 - (y3 - 0.78) / 0.35) : 1.0;
    const ar = aRosy * wShad * wSpec;
    if (ar > 0.001) {
      const bRoom = ng > 1e-4 ? Math.max(0, Math.min(0.35, (ng - nb) / ng)) : 0;
      const rg = 1 + 0.125 * ar;
      const gg = 1 - 0.060 * ar;
      const bg = 1 + (0.035 + 0.18 * bRoom) * ar;
      const norm = 0.2126 * rg + 0.7152 * gg + 0.0722 * bg;
      const invN = 1 / Math.max(0.2, norm);
      nr *= rg * invN;
      ng *= gg * invN;
      nb *= bg * invN;
    }
  }

  return [nr > 0 ? nr : 0, ng > 0 ? ng : 0, nb > 0 ? nb : 0];
}

/** macOS CIRAWFilter 路径兼容：对已显影的 sRGB 缓冲区做同样的人脸活体采样 + 线性肤色提亮/去黄美白/粉嫩 */
function applySkinBrightenToSrgbBuffer(rgb8, w, h, skin, faces, whiten = 0, rosy = 0) {
  const s = Math.max(0, Math.min(2, Number(skin) || 0));
  const sw = Math.max(0, Math.min(2, Number(whiten) || 0));
  const sr = Math.max(0, Math.min(2, Number(rosy) || 0));
  if ((s <= 0.001 && sw <= 0.001 && sr <= 0.001) || !rgb8 || !w || !h) return rgb8;
  const clusters = sampleSkinProfilesFromRgb8(rgb8, w, h, faces);
  const spat = buildSkinSpatialPriorGrid(faces, 64);
  const effBright = s > 0.001 ? 1 - Math.exp(-1.15 * s) : 0;
  const effWhite = sw > 0.001 ? 1 - Math.exp(-1.15 * sw) : 0;
  const effRosy = sr > 0.001 ? 1 - Math.exp(-1.15 * sr) : 0;
  const grid = spat ? spat.grid : null;
  const gridN = spat ? spat.gridN : 0;

  for (let y = 0; y < h; y++) {
    const gy = grid ? Math.min(gridN - 1, Math.floor((y * gridN) / h)) : 0;
    const gRow = gy * gridN;
    const row = y * w * 3;
    for (let x = 0; x < w; x++) {
      const i = row + x * 3;
      const R = rgb8[i], G = rgb8[i + 1], B = rgb8[i + 2];
      const spatW = grid ? grid[gRow + Math.min(gridN - 1, Math.floor((x * gridN) / w))] : 1;
      const hit = evalSkinMaskDetail(R, G, B, clusters, spatW);
      if (!hit) continue;
      const [nr, ng, nb] = applyLinearSkinAdjust(
        SRGB_TO_LIN[R], SRGB_TO_LIN[G], SRGB_TO_LIN[B],
        hit.m * effBright, hit.m * effWhite,
        hit.cluster.cb0, hit.cluster.cr0,
        hit.cb, hit.cr,
        hit.m * effRosy,
      );
      rgb8[i] = LIN_TO_SRGB[nr >= 1 ? LIN_LUT_SIZE : (nr * LIN_LUT_SIZE) | 0];
      rgb8[i + 1] = LIN_TO_SRGB[ng >= 1 ? LIN_LUT_SIZE : (ng * LIN_LUT_SIZE) | 0];
      rgb8[i + 2] = LIN_TO_SRGB[nb >= 1 ? LIN_LUT_SIZE : (nb * LIN_LUT_SIZE) | 0];
    }
  }
  return rgb8;
}

/** 解析 dcraw_emu 输出的 16-bit 大端二进制 PPM (P6) */
function parsePpm16(buf) {
  if (!buf || buf.length < 15 || buf[0] !== 0x50 || buf[1] !== 0x36) return null; // "P6"
  let idx = 2;
  const limit = Math.min(buf.length, 512);
  const tokens = [];
  const isWs = (b) => b === 32 || b === 10 || b === 13 || b === 9;
  while (tokens.length < 3 && idx < limit) {
    while (idx < limit && isWs(buf[idx])) idx++;
    if (idx < limit && buf[idx] === 35) { // '#' 注释行
      while (idx < limit && buf[idx] !== 10) idx++;
      continue;
    }
    const start = idx;
    while (idx < limit && !isWs(buf[idx])) idx++;
    if (start < idx) tokens.push(buf.toString('ascii', start, idx));
  }
  if (tokens.length !== 3) return null;
  const w = parseInt(tokens[0], 10);
  const h = parseInt(tokens[1], 10);
  const maxv = parseInt(tokens[2], 10);
  if (!(w > 0 && h > 0 && maxv === 65535)) return null;
  const offset = idx + 1;
  if (offset + w * h * 6 > buf.length) return null;
  return { w, h, offset };
}

/**
 * 基于 Fritsch-Carlson 单调三次 Hermite 样条（PCHIP）从 1D 线性分布对拟合平滑机内 Tone Curve。
 * 只拟合参考 JPG 未裁切的有效区间（sRGB 8..235），高于最高控制点的高光无缝衔接 C1 软肩滚降。
 */
function fitCameraToneCurve(embSamples, rawScaled, loVal = SRGB_TO_LIN[8], hiVal = SRGB_TO_LIN[235]) {
  const en = embSamples.length;
  const rn = rawScaled.length;
  if (en < 64 || rn < 64) return null;

  let loIdx = 0;
  while (loIdx < en && embSamples[loIdx] < loVal) loIdx++;
  let hiIdx = en - 1;
  while (hiIdx > loIdx && embSamples[hiIdx] > hiVal) hiIdx--;

  if (hiIdx - loIdx < Math.max(32, en * 0.10)) return null;

  const xs = [0];
  const ys = [0];
  for (const f of [0.04, 0.16, 0.32, 0.50, 0.68, 0.84, 0.96]) {
    const q = (loIdx + f * (hiIdx - loIdx)) / (en - 1);
    const xRaw = rawScaled[Math.min(rn - 1, Math.max(0, Math.round(q * (rn - 1))))];
    const yRaw = embSamples[Math.min(en - 1, Math.max(0, Math.round(q * (en - 1))))];
    if (!(xRaw > 0.002 && yRaw > 0.002 && yRaw <= 0.88)) continue;
    const xPrev = xs[xs.length - 1];
    const yPrev = ys[ys.length - 1];
    const dx = xRaw - xPrev;
    if (dx < 0.012) continue;
    const yBound = Math.min(xRaw * 2.2, Math.max(xRaw * 0.45, yRaw));
    const slope = Math.min(2.6, Math.max(0.35, (yBound - yPrev) / dx));
    const yNext = yPrev + slope * dx;
    if (yNext > 0.90) break;
    xs.push(xRaw);
    ys.push(yNext);
  }

  const n = xs.length;
  if (n < 4 || ys[n - 1] < 0.15) return null;

  const d = new Float64Array(n - 1);
  for (let k = 0; k < n - 1; k++) {
    d[k] = (ys[k + 1] - ys[k]) / (xs[k + 1] - xs[k]);
  }
  const m = new Float64Array(n);
  m[0] = Math.min(2.4, Math.max(0.35, d[0]));
  for (let k = 1; k < n - 1; k++) {
    const h0 = xs[k] - xs[k - 1];
    const h1 = xs[k + 1] - xs[k];
    const w1 = 2 * h1 + h0;
    const w2 = h1 + 2 * h0;
    m[k] = (w1 + w2) / (w1 / d[k - 1] + w2 / d[k]);
  }
  m[n - 1] = Math.min(1.35, Math.max(0.35, d[n - 2]));

  return { xs, ys, m, xLast: xs[n - 1], yLast: ys[n - 1], sLast: m[n - 1] };
}

/** 计算经过机内 Tone Curve（或默认肩部曲线）映射后的输出线性值（严格单调、C1 连续趋近 1.0） */
function evalCameraToneCurve(curve, x, hl = 0) {
  if (x <= 0) return 0;
  if (!curve) {
    const knee = Math.max(0.32, 0.72 - 0.22 * hl);
    return x > knee ? knee + (1 - knee) * ((x - knee) / ((x - knee) + (1 - knee))) : x;
  }
  const { xs, ys, m, xLast, yLast, sLast } = curve;
  if (x >= xLast) {
    const head = Math.max(0.05, 1 - yLast);
    const num = sLast * (x - xLast);
    return yLast + head * (num / (num + head));
  }
  let k = 0;
  const lastSeg = xs.length - 2;
  while (k < lastSeg && x > xs[k + 1]) k++;
  const h = xs[k + 1] - xs[k];
  const t = (x - xs[k]) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * ys[k]
    + (t3 - 2 * t2 + t) * h * m[k]
    + (-2 * t3 + 3 * t2) * ys[k + 1]
    + (t3 - t2) * h * m[k + 1];
}

/** 3x3 线性方程组求解（用于中心色彩适配矩阵拟合） */
function solve3x3(A, b) {
  const M = [
    [A[0], A[1], A[2], b[0]],
    [A[3], A[4], A[5], b[1]],
    [A[6], A[7], A[8], b[2]],
  ];
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-10) return null;
    if (piv !== col) { const tmp = M[col]; M[col] = M[piv]; M[piv] = tmp; }
    const div = M[col][col];
    for (let j = col; j < 4; j++) M[col][j] /= div;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = M[r][col];
      for (let j = col; j < 4; j++) M[r][j] -= f * M[col][j];
    }
  }
  return [M[0][3], M[1][3], M[2][3]];
}

function det3x3(m) {
  return m[0] * (m[4] * m[8] - m[5] * m[7])
    - m[1] * (m[3] * m[8] - m[5] * m[6])
    + m[2] * (m[3] * m[7] - m[4] * m[6]);
}

/** 单调相机 Tone Curve 求逆（二分法），用于把参考 JPG 的高光肩部压扁还原回线性光再拟合色彩矩阵 */
function invertCameraToneCurve(curve, yTarget) {
  if (!curve || yTarget <= 0) return Math.max(0, yTarget);
  let lo = 0;
  let hi = Math.max(2.0, curve.xLast * 2.5);
  for (let it = 0; it < 18; it++) {
    const mid = (lo + hi) * 0.5;
    if (evalCameraToneCurve(curve, mid, 0) < yTarget) lo = mid;
    else hi = mid;
  }
  return (lo + hi) * 0.5;
}

/**
 * 拟合低梯度平坦区中灰段（避开镜头畸变边缘错位与高光肩部压缩）的正则化 3x3 色彩适配矩阵。
 * - 过滤高梯度边缘像素（免疫佳能 DLO / 索尼机内畸变校正带来的 2~5px 边缘位移）
 * - 彩色区域适当加权（避免大面积白墙/灰地把非对角色彩旋转压平），配合行列式与白平衡行和守卫
 */
function fitColorMatrix3x3(rawRgb, embRgb, ew, eh, lumCurve = null, embSrgb = null) {
  const x0 = Math.max(2, Math.floor(ew * 0.08)), x1 = Math.min(ew - 2, Math.max(x0 + 1, Math.floor(ew * 0.92)));
  const y0 = Math.max(2, Math.floor(eh * 0.08)), y1 = Math.min(eh - 2, Math.max(y0 + 1, Math.floor(eh * 0.92)));
  const loEmb = SRGB_TO_LIN[22];
  const hiEmb = SRGB_TO_LIN[210];

  const XtX = new Float64Array(9);
  const XtY0 = new Float64Array(3);
  const XtY1 = new Float64Array(3);
  const XtY2 = new Float64Array(3);
  const pairs = [];

  for (let y = y0; y < y1; y++) {
    const row = y * ew * 3;
    for (let x = x0; x < x1; x++) {
      const i = row + x * 3;
      if (embSrgb) {
        const gx = Math.abs(embSrgb[i + 3] - embSrgb[i - 3]) + Math.abs(embSrgb[i + 4] - embSrgb[i - 2]) + Math.abs(embSrgb[i + 5] - embSrgb[i - 1]);
        const gy = Math.abs(embSrgb[i + ew * 3] - embSrgb[i - ew * 3]) + Math.abs(embSrgb[i + ew * 3 + 1] - embSrgb[i - ew * 3 + 1]) + Math.abs(embSrgb[i + ew * 3 + 2] - embSrgb[i - ew * 3 + 2]);
        if (gx > 34 || gy > 34) continue;
      }
      const er = embRgb[i], eg = embRgb[i + 1], eb = embRgb[i + 2];
      if (er < loEmb || eg < loEmb || eb < loEmb || er > hiEmb || eg > hiEmb || eb > hiEmb) continue;
      const rr = rawRgb[i], rg = rawRgb[i + 1], rb = rawRgb[i + 2];
      if (rr < 0.005 || rg < 0.005 || rb < 0.005) continue;

      const avgR = (rr + rg + rb) / 3;
      const avgE = (er + eg + eb) / 3;
      if (avgR < 0.008 || avgE < 0.008) continue;
      const nr = rr / avgR, ng = rg / avgR, nb = rb / avgR;
      const tr = er / avgE, tg = eg / avgE, tb = eb / avgE;
      // 彩色平坦区（如肤色、木椅、绿植）赋予更高权重，避免中性白墙主导回归导致色彩旋转学不到
      const maxN = nr > ng ? (nr > nb ? nr : nb) : (ng > nb ? ng : nb);
      const minN = nr < ng ? (nr < nb ? nr : nb) : (ng < nb ? ng : nb);
      const w = 1 + 3.5 * Math.min(1.5, maxN - minN);

      XtX[0] += w * nr * nr; XtX[1] += w * nr * ng; XtX[2] += w * nr * nb;
      XtX[3] += w * ng * nr; XtX[4] += w * ng * ng; XtX[5] += w * ng * nb;
      XtX[6] += w * nb * nr; XtX[7] += w * nb * ng; XtX[8] += w * nb * nb;

      XtY0[0] += w * nr * tr; XtY0[1] += w * ng * tr; XtY0[2] += w * nb * tr;
      XtY1[0] += w * nr * tg; XtY1[1] += w * ng * tg; XtY1[2] += w * nb * tg;
      XtY2[0] += w * nr * tb; XtY2[1] += w * ng * tb; XtY2[2] += w * nb * tb;

      pairs.push(nr, ng, nb, tr, tg, tb, w);
    }
  }

  const count = pairs.length / 7;
  if (count < 200) return null;

  const trace = (XtX[0] + XtX[4] + XtX[8]) / 3;
  const lambda = Math.max(1e-4, trace * 0.025);
  const A = new Float64Array(XtX);
  A[0] += lambda; A[4] += lambda; A[8] += lambda;

  const r0 = solve3x3(A, [XtY0[0] + lambda, XtY0[1], XtY0[2]]);
  const r1 = solve3x3(A, [XtY1[0], XtY1[1] + lambda, XtY1[2]]);
  const r2 = solve3x3(A, [XtY2[0], XtY2[1], XtY2[2] + lambda]);
  if (!r0 || !r1 || !r2) return null;

  const mat = [r0[0], r0[1], r0[2], r1[0], r1[1], r1[2], r2[0], r2[1], r2[2]];

  const det = det3x3(mat);
  // 下界 0.84 防止过曝天空学出“发灰去饱和矩阵”；上界 1.75 兼容索尼创意外观 / 佳能人像等适度增饱和风格
  if (!(det >= 0.84 && det <= 1.75)) return null;
  for (let row = 0; row < 3; row++) {
    const a = mat[row * 3], b = mat[row * 3 + 1], c = mat[row * 3 + 2];
    const sum = a + b + c;
    const diag = mat[row * 3 + row];
    if (!(sum >= 0.85 && sum <= 1.18 && diag >= 0.78 && diag <= 1.50)) return null;
    for (let col = 0; col < 3; col++) {
      if (col !== row && Math.abs(mat[row * 3 + col]) > 0.38) return null;
    }
  }

  let errBefore = 0, errAfter = 0, norm = 0;
  for (let k = 0; k < pairs.length; k += 7) {
    const rr = pairs[k], rg = pairs[k + 1], rb = pairs[k + 2];
    const tr = pairs[k + 3], tg = pairs[k + 4], tb = pairs[k + 5];
    const w = pairs[k + 6];
    const mr = mat[0] * rr + mat[1] * rg + mat[2] * rb;
    const mg = mat[3] * rr + mat[4] * rg + mat[5] * rb;
    const mb = mat[6] * rr + mat[7] * rg + mat[8] * rb;
    errBefore += w * ((rr - tr) * (rr - tr) + (rg - tg) * (rg - tg) + (rb - tb) * (rb - tb));
    errAfter += w * ((mr - tr) * (mr - tr) + (mg - tg) * (mg - tg) + (mb - tb) * (mb - tb));
    norm += w * (tr * tr + tg * tg + tb * tb);
  }
  const relAfter = norm > 0 ? Math.sqrt(errAfter / norm) : 1;
  if (!(errAfter < errBefore * 0.88 && relAfter < 0.22)) return null;

  return mat;
}

/** 预计算「单通道线性值 x ∈ [0, ∞) -> 机内 Tone Curve 线性输出 yOut」与「亮度比增益 yOut/x」有理压缩 LUT */
const CURVE_LUT_N = 8192;
function buildChannelCurveLinLut(curve, hl) {
  const lin = new Float32Array(CURVE_LUT_N + 1);
  const ratio = new Float32Array(CURVE_LUT_N + 1);
  for (let i = 0; i <= CURVE_LUT_N; i++) {
    const u = i / CURVE_LUT_N;
    const x = i === CURVE_LUT_N ? 1e6 : (0.5 * u) / (1 - u);
    const yOut = evalCameraToneCurve(curve, x, hl);
    const yc = yOut <= 0 ? 0 : (yOut >= 1 ? 1 : yOut);
    lin[i] = yc;
    ratio[i] = x > 1e-6 ? yc / x : 1;
  }
  return { lin, ratio };
}

/** 将色温(temp: -200..+200) 与 色调(tint: -100..+100) 转为亮度守恒的线性 RGB 通道增益 */
function wbTempTintToGains(temp = 0, tint = 0) {
  const t = Math.max(-200, Math.min(200, Number(temp) || 0)) / 100;
  const u = Math.max(-100, Math.min(100, Number(tint) || 0)) / 100;
  if (Math.abs(t) < 1e-4 && Math.abs(u) < 1e-4) return [1, 1, 1];
  const rMul = Math.pow(2, 0.62 * t + 0.16 * u);
  const gMul = Math.pow(2, -0.45 * u);
  const bMul = Math.pow(2, -0.78 * t + 0.16 * u);
  const lumNorm = 0.2126 * rMul + 0.7152 * gMul + 0.0722 * bMul;
  return [rMul / lumNorm, gMul / lumNorm, bMul / lumNorm];
}

/** 解析逆映射：给定目标中性灰点线性 (r, g, b)，精确反算将其校成 R=G=B 所需的 (temp, tint) */
function wbRgbToTempTint(r, g, b) {
  const rr = Math.max(1e-5, r);
  const gg = Math.max(1e-5, g);
  const bb = Math.max(1e-5, b);
  const t = Math.log2(bb / rr) / 1.40;
  const u = (Math.log2(gg / rr) - 0.62 * t) / 0.61;
  return {
    temp: Math.max(-200, Math.min(200, Math.round(t * 100))),
    tint: Math.max(-100, Math.min(100, Math.round(u * 100))),
  };
}

/**
 * 稳健自动白平衡（Gray-Edge p=4 + 中亮部近中性灰聚类融合）
 * 相比朴素灰世界，对大面积蓝天/红墙/纯色背景更克制，专门纠正室内暖黄灯、偏绿荧光灯等偏色。
 */
function estimateAutoWbFromLinear(w, h, rgb16, colorMat) {
  const gw = Math.min(160, w);
  const gh = Math.max(24, Math.round((gw * h) / w));
  const linR = new Float32Array(gw * gh);
  const linG = new Float32Array(gw * gh);
  const linB = new Float32Array(gw * gh);
  const sx = w / gw, sy = h / gh;
  const inv = 1 / 65535;
  const m = colorMat;
  for (let y = 0; y < gh; y++) {
    const ry = Math.min(h - 1, Math.floor((y + 0.5) * sy));
    for (let x = 0; x < gw; x++) {
      const rx = Math.min(w - 1, Math.floor((x + 0.5) * sx));
      const p = (ry * w + rx) * 3;
      let r = rgb16[p] * inv, g = rgb16[p + 1] * inv, b = rgb16[p + 2] * inv;
      if (m) {
        const nr = m[0] * r + m[1] * g + m[2] * b;
        const ng = m[3] * r + m[4] * g + m[5] * b;
        const nb = m[6] * r + m[7] * g + m[8] * b;
        r = nr > 0 ? nr : 0; g = ng > 0 ? ng : 0; b = nb > 0 ? nb : 0;
      }
      const o = y * gw + x;
      linR[o] = r; linG[o] = g; linB[o] = b;
    }
  }

  // 1) Gray-Edge (Minkowski p=4)：对真实物体边缘色差取四次方均值，天然忽略大面积纯色天空/背景墙
  let geR = 0, geG = 0, geB = 0, geCnt = 0;
  // 2) 中亮部近中性灰统计（排除过曝 >0.92 与极暗 <0.015）
  let neuR = 0, neuG = 0, neuB = 0, neuW = 0;
  for (let y = 1; y < gh - 1; y++) {
    const row = y * gw;
    for (let x = 1; x < gw - 1; x++) {
      const i = row + x;
      const r = linR[i], g = linG[i], b = linB[i];
      const hi = Math.max(r, g, b), lo = Math.min(r, g, b);
      if (hi > 0.92 || lo < 0.010) continue;

      const dr = Math.abs(linR[i + 1] - linR[i - 1]) + Math.abs(linR[i + gw] - linR[i - gw]);
      const dg = Math.abs(linG[i + 1] - linG[i - 1]) + Math.abs(linG[i + gw] - linG[i - gw]);
      const db = Math.abs(linB[i + 1] - linB[i - 1]) + Math.abs(linB[i + gw] - linB[i - gw]);
      const dm = dr + dg + db;
      if (dm > 0.015) {
        const r2 = dr * dr, g2 = dg * dg, b2 = db * db;
        geR += r2 * r2; geG += g2 * g2; geB += b2 * b2;
        geCnt++;
      }

      if (hi / lo < 2.2) {
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        // 偏向中亮部的白/灰参考物体，同时按色度接近中性加权
        const chromaW = 1 / (0.3 + (hi / lo - 1));
        const wt = Math.sqrt(lum) * chromaW;
        neuR += r * wt; neuG += g * wt; neuB += b * wt; neuW += wt;
      }
    }
  }

  let estR = 1, estG = 1, estB = 1;
  const hasGe = geCnt > 60 && geR > 0 && geG > 0 && geB > 0;
  const hasNeu = neuW > 1e-3 && neuR > 0 && neuG > 0 && neuB > 0;
  if (hasGe && hasNeu) {
    const gr = Math.pow(geR / geCnt, 0.25), gg = Math.pow(geG / geCnt, 0.25), gb = Math.pow(geB / geCnt, 0.25);
    const nr = neuR / neuW, ng = neuG / neuW, nb = neuB / neuW;
    estR = 0.55 * (gr / gg) + 0.45 * (nr / ng);
    estG = 1;
    estB = 0.55 * (gb / gg) + 0.45 * (nb / ng);
  } else if (hasGe) {
    const gr = Math.pow(geR / geCnt, 0.25), gg = Math.pow(geG / geCnt, 0.25), gb = Math.pow(geB / geCnt, 0.25);
    estR = gr / gg; estG = 1; estB = gb / gg;
  } else if (hasNeu) {
    estR = neuR / neuG; estG = 1; estB = neuB / neuG;
  } else {
    return { temp: 0, tint: 0 };
  }

  const rawWb = wbRgbToTempTint(estR, estG, estB);
  // 保留 20% 原始现场氛围（避免把夕阳/暖光洗成惨白），并约束在合理自动范围
  return {
    temp: Math.max(-95, Math.min(95, Math.round(rawWb.temp * 0.80))),
    tint: Math.max(-35, Math.min(35, Math.round(rawWb.tint * 0.75))),
  };
}

/** 吸管取点：在 16-bit 线性数组 (fx, fy) 周围 11×11 区域取中位数并精确反算中性灰 (temp, tint) */
function pickPointWbFromLinear(w, h, rgb16, colorMat, fx, fy) {
  const cx = Math.max(0, Math.min(w - 1, Math.round(fx * (w - 1))));
  const cy = Math.max(0, Math.min(h - 1, Math.round(fy * (h - 1))));
  const rad = 5;
  const rs = [], gs = [], bs = [];
  const inv = 1 / 65535;
  const m = colorMat;
  let clippedCnt = 0, totalCnt = 0;
  for (let dy = -rad; dy <= rad; dy++) {
    const y = cy + dy;
    if (y < 0 || y >= h) continue;
    for (let dx = -rad; dx <= rad; dx++) {
      const x = cx + dx;
      if (x < 0 || x >= w) continue;
      totalCnt++;
      const p = (y * w + x) * 3;
      const r16 = rgb16[p], g16 = rgb16[p + 1], b16 = rgb16[p + 2];
      if (r16 >= 64500 && g16 >= 64500 && b16 >= 64500) { clippedCnt++; continue; }
      let r = r16 * inv, g = g16 * inv, b = b16 * inv;
      if (m) {
        const nr = m[0] * r + m[1] * g + m[2] * b;
        const ng = m[3] * r + m[4] * g + m[5] * b;
        const nb = m[6] * r + m[7] * g + m[8] * b;
        r = nr > 0 ? nr : 0; g = ng > 0 ? ng : 0; b = nb > 0 ? nb : 0;
      }
      if (r > 1e-4 || g > 1e-4 || b > 1e-4) {
        rs.push(r); gs.push(g); bs.push(b);
      }
    }
  }
  if (!rs.length) return { temp: 0, tint: 0, clipped: clippedCnt > 0 };
  rs.sort((a, b) => a - b); gs.sort((a, b) => a - b); bs.sort((a, b) => a - b);
  const mid = Math.floor(rs.length / 2);
  const res = wbRgbToTempTint(rs[mid], gs[mid], bs[mid]);
  return { ...res, clipped: totalCnt > 0 && clippedCnt > totalCnt * 0.5 };
}

/**
 * 在 16-bit 线性空间中完成：曝光 -> 色温/色调 -> 3x3 色彩适配矩阵 -> 暗部提亮/高光压暗 -> 机内 Tone Curve + sRGB 编码。
 * 使用有理压缩 8192 项分通道 LUT，全正半轴零越界、零 Math.pow/sqrt，600 万像素约 67~117ms。
 * 溢出检测支持两级暗部告警：正蓝=物理硬件死黑（<=12），浅冰蓝=跌进噪底（<=noisePct% 满阱）。
 */
function developLinear16ToRgb8(entry, ev, shadow = 0, highlight = 0, sensorPpm = null, noisePct = 0.3, wbTemp = 0, wbTint = 0, skin = 0, faces = null, whiten = 0, rosy = 0) {
  const { w, h, rgb16, gain, colorMat, curveR, curveG, curveB } = entry;
  const baseScale = (gain || 1) * Math.pow(2, ev);
  const [wbR, wbG, wbB] = wbTempTintToGains(wbTemp, wbTint);
  const hasWb = Math.abs(wbR - 1) > 1e-5 || Math.abs(wbG - 1) > 1e-5 || Math.abs(wbB - 1) > 1e-5;
  const sh = Math.max(0, Math.min(2, shadow || 0));
  const hl = Math.max(0, Math.min(2, highlight || 0));
  const sk = Math.max(0, Math.min(2, skin || 0));
  const sw = Math.max(0, Math.min(2, whiten || 0));
  const sr = Math.max(0, Math.min(2, rosy || 0));
  const hasShHl = sh > 0.001 || hl > 0.001;

  const { lin: linCurve, ratio: ratioCurve } = buildChannelCurveLinLut(curveR, hl);

  // 混合保色 Tone Curve：暗部与中灰按亮度比映射（防止 S 曲线脚趾压扁肤色阴影蓝通道导致发黄发脏），
  // 高光区（maxC > 0.55）平滑过渡到分通道肩部滚降（保证高光自然退饱和过渡至纯白，不出现色偏断层）
  const encodeHybridRgb = (r, g, b, buf, idx) => {
    const cr = linCurve[(r / (r + 0.5) * CURVE_LUT_N) | 0];
    const cg = linCurve[(g / (g + 0.5) * CURVE_LUT_N) | 0];
    const cb = linCurve[(b / (b + 0.5) * CURVE_LUT_N) | 0];
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const mul = ratioCurve[(y / (y + 0.5) * CURVE_LUT_N) | 0];
    const lr = r * mul;
    const lg = g * mul;
    const lb = b * mul;
    const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
    // 暗部/中灰以保色亮度比为主（0.78），高光向分通道柔和过渡（1.0）
    let tPerCh = 0.22;
    if (maxC > 0.50) {
      const hFrac = Math.min(1, (maxC - 0.50) / 0.55);
      tPerCh = 0.22 + 0.78 * hFrac;
    }
    const tLum = 1 - tPerCh;
    const fr = lr * tLum + cr * tPerCh;
    const fg = lg * tLum + cg * tPerCh;
    const fb = lb * tLum + cb * tPerCh;
    buf[idx] = LIN_TO_SRGB[fr <= 0 ? 0 : (fr >= 1 ? LIN_LUT_SIZE : (fr * LIN_LUT_SIZE + 0.5) | 0)];
    buf[idx + 1] = LIN_TO_SRGB[fg <= 0 ? 0 : (fg >= 1 ? LIN_LUT_SIZE : (fg * LIN_LUT_SIZE + 0.5) | 0)];
    buf[idx + 2] = LIN_TO_SRGB[fb <= 0 ? 0 : (fb >= 1 ? LIN_LUT_SIZE : (fb * LIN_LUT_SIZE + 0.5) | 0)];
  };

  let shHlLut = null;
  if (hasShHl) {
    const shStops = sh > 0.001 ? 4.35 * (1 - Math.exp(-1.05 * sh)) : 0;
    const shY0 = 0.08 + 0.05 * Math.max(0, sh - 1);
    const hlStops = hl > 0.001 ? 3.60 * (1 - Math.exp(-0.85 * hl)) : 0;
    shHlLut = new Float32Array(CURVE_LUT_N + 1);
    for (let i = 0; i <= CURVE_LUT_N; i++) {
      const u = i / CURVE_LUT_N;
      const y = i === CURVE_LUT_N ? 1e4 : (0.5 * u) / (1 - u);
      let mul = 1;
      if (shStops > 0) {
        const wSh = 1 / (1 + Math.pow(y / shY0, 1.3));
        mul *= Math.pow(2, shStops * wSh);
      }
      if (hlStops > 0) {
        const yAdj = y * mul;
        const yp = Math.pow(yAdj, 1.5);
        const wHl = yp / (yp + 0.164316767);
        mul *= Math.pow(2, -hlStops * wHl);
      }
      shHlLut[i] = mul;
    }
  }

  const out = Buffer.allocUnsafe(w * h * 3);
  const len = w * h * 3;
  const scaleInv = baseScale / 65535;
  const hasMat = !!colorMat;
  const m0 = hasMat ? colorMat[0] : 1, m1 = hasMat ? colorMat[1] : 0, m2 = hasMat ? colorMat[2] : 0;
  const m3 = hasMat ? colorMat[3] : 0, m4 = hasMat ? colorMat[4] : 1, m5 = hasMat ? colorMat[5] : 0;
  const m6 = hasMat ? colorMat[6] : 0, m7 = hasMat ? colorMat[7] : 0, m8 = hasMat ? colorMat[8] : 1;

  for (let i = 0; i < len; i += 3) {
    let r = rgb16[i] * scaleInv;
    let g = rgb16[i + 1] * scaleInv;
    let b = rgb16[i + 2] * scaleInv;

    if (hasMat) {
      const nr = m0 * r + m1 * g + m2 * b;
      const ng = m3 * r + m4 * g + m5 * b;
      const nb = m6 * r + m7 * g + m8 * b;
      r = nr > 0 ? nr : 0;
      g = ng > 0 ? ng : 0;
      b = nb > 0 ? nb : 0;
    }

    if (hasWb) {
      r *= wbR;
      g *= wbG;
      b *= wbB;
    }

    if (hasShHl) {
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const mul = shHlLut[(y / (y + 0.5) * CURVE_LUT_N) | 0];
      r *= mul;
      g *= mul;
      b *= mul;
    }

    encodeHybridRgb(r, g, b, out, i);
  }

  // 人脸活体采样 + 自适应肤色软遮罩 16-bit 线性提亮 / 去黄美白 / 佳能式蜜桃粉嫩（仅对肤色像素重算 16-bit 线性通道）
  if (sk > 0.001 || sw > 0.001 || sr > 0.001) {
    const clusters = sampleSkinProfilesFromRgb8(out, w, h, faces);
    const spat = buildSkinSpatialPriorGrid(faces, 64);
    const grid = spat ? spat.grid : null;
    const gridN = spat ? spat.gridN : 0;
    const effBright = sk > 0.001 ? 1 - Math.exp(-1.15 * sk) : 0;
    const effWhite = sw > 0.001 ? 1 - Math.exp(-1.15 * sw) : 0;
    const effRosy = sr > 0.001 ? 1 - Math.exp(-1.15 * sr) : 0;
    for (let y = 0; y < h; y++) {
      const gy = grid ? Math.min(gridN - 1, Math.floor((y * gridN) / h)) : 0;
      const gRow = gy * gridN;
      const row = y * w * 3;
      for (let x = 0; x < w; x++) {
        const i = row + x * 3;
        const spatW = grid ? grid[gRow + Math.min(gridN - 1, Math.floor((x * gridN) / w))] : 1;
        const hit = evalSkinMaskDetail(out[i], out[i + 1], out[i + 2], clusters, spatW);
        if (!hit) continue;

        let r = rgb16[i] * scaleInv;
        let g = rgb16[i + 1] * scaleInv;
        let b = rgb16[i + 2] * scaleInv;
        if (hasMat) {
          const nr = m0 * r + m1 * g + m2 * b;
          const ng = m3 * r + m4 * g + m5 * b;
          const nb = m6 * r + m7 * g + m8 * b;
          r = nr > 0 ? nr : 0;
          g = ng > 0 ? ng : 0;
          b = nb > 0 ? nb : 0;
        }
        if (hasWb) { r *= wbR; g *= wbG; b *= wbB; }
        if (hasShHl) {
          const y0 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const mul = shHlLut[(y0 / (y0 + 0.5) * CURVE_LUT_N) | 0];
          r *= mul; g *= mul; b *= mul;
        }
        const [lr, lg, lb] = applyLinearSkinAdjust(
          r, g, b,
          hit.m * effBright, hit.m * effWhite,
          hit.cluster.cb0, hit.cluster.cr0,
          hit.cb, hit.cr,
          hit.m * effRosy,
        );
        encodeHybridRgb(lr, lg, lb, out, i);
      }
    }
  }

  // 可选叠加：基于物理传感器 16-bit 线性数据标出真溢出（红=高光死白 · 正蓝=硬件死黑 · 浅蓝=跌进噪底）
  if (sensorPpm && sensorPpm.ppm && sensorPpm.buf) {
    const { w: rw, h: rh, offset: baseOff } = sensorPpm.ppm;
    const p = sensorPpm.buf;
    const hiThresh = 64800;
    const loThresh = 12;
    const np = Math.max(0, Math.min(5, Number.isFinite(Number(noisePct)) ? Number(noisePct) : 0.3));
    const noiseThresh = np > 0 ? Math.round((65535 * np) / 100) : 0;
    for (let y = 0; y < h; y++) {
      const sy = Math.floor((y * rh) / h);
      const ppmRow = baseOff + sy * rw * 6;
      const outRow = y * w * 3;
      for (let x = 0; x < w; x++) {
        const sx = Math.floor((x * rw) / w);
        const po = ppmRow + sx * 6;
        const sr = (p[po] << 8) | p[po + 1];
        const sg = (p[po + 2] << 8) | p[po + 3];
        const sb = (p[po + 4] << 8) | p[po + 5];
        const o = outRow + x * 3;
        if (sr >= hiThresh && sg >= hiThresh && sb >= hiThresh) {
          // 🔴 高光硬件饱和死白
          out[o] = 255;
          out[o + 1] = (out[o + 1] / 5) | 0;
          out[o + 2] = (out[o + 2] / 5) | 0;
        } else if (sr <= loThresh && sg <= loThresh && sb <= loThresh) {
          // 🔵 暗部硬件归零死黑（正蓝）
          out[o] = (out[o] / 5) | 0;
          out[o + 1] = Math.min(255, ((out[o + 1] / 4) | 0) + 35);
          out[o + 2] = 255;
        } else if (noiseThresh > loThresh && sr <= noiseThresh && sg <= noiseThresh && sb <= noiseThresh) {
          // 🩵 跌进噪底告警（半透明浅冰蓝，保留底层轮廓同时清晰区分于正蓝死黑）
          out[o] = Math.min(255, ((out[o] * 0.45) | 0) + 64);
          out[o + 1] = Math.min(255, ((out[o + 1] * 0.45) | 0) + 122);
          out[o + 2] = Math.min(255, ((out[o + 2] * 0.45) | 0) + 142);
        }
      }
    }
  }

  return out;
}

/** 创建 RAW 显影服务实例（通过显式依赖注入与 server.js 解耦） */
function createRawDev({
  IS_MAC,
  CACHE_DIR,
  PREV_DIR,
  DCRAW_EMU,
  RAWDEV_SRC,
  RAWDEV_BIN,
  sha1,
  kindOf,
  sharpLib,
  activeChildren,
  gateRawDev,
  getRawBigCache,
  extractEmbeddedJpeg,
  ffmpegScaleBuffer,
  logOp,
}) {
  let rawDevBuildPromise = null;
  async function ensureMacRawDevBin() {
    if (!IS_MAC) return null;
    if (!fs.existsSync(RAWDEV_SRC)) return null;
    try {
      const [srcSt, binSt] = await Promise.all([fsp.stat(RAWDEV_SRC), fsp.stat(RAWDEV_BIN).catch(() => null)]);
      if (binSt && binSt.mtimeMs >= srcSt.mtimeMs) return RAWDEV_BIN;
    } catch { return null; }
    if (rawDevBuildPromise) return rawDevBuildPromise;
    rawDevBuildPromise = (async () => {
      try {
        await fsp.mkdir(CACHE_DIR, { recursive: true });
        await new Promise((resolve, reject) => {
          let err = '';
          const p = spawn('swiftc', ['-O', RAWDEV_SRC, '-o', RAWDEV_BIN], { stdio: ['ignore', 'ignore', 'pipe'] });
          p.stderr.on('data', (d) => { err += d.toString(); });
          p.on('error', reject);
          p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.slice(-200) || `swiftc exit ${code}`))));
        });
        return RAWDEV_BIN;
      } catch (e) {
        console.error('  rawdev.swift 编译失败（将回退 dcraw_emu）:', e.message);
        return null;
      } finally {
        rawDevBuildPromise = null;
      }
    })();
    return rawDevBuildPromise;
  }

  function runRawDevMac(bin, absFile, outFile, ev, maxPx, shadow = 0, highlight = 0, clipPpmPath = '', noisePct = 0.3, wbTemp = 0, wbTint = 0, timeoutMs = 45000, signal = null) {
    return new Promise((resolve, reject) => {
      let stderr = '';
      const args = [absFile, outFile, String(ev), String(maxPx), String(shadow), String(highlight), clipPpmPath || '0', String(noisePct), String(wbTemp), String(wbTint)];
      const p = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      activeChildren.add(p);
      const onAbort = () => { try { p.kill('SIGKILL'); } catch {} reject(new Error('aborted')); };
      if (signal) {
        if (signal.aborted) { try { p.kill('SIGKILL'); } catch {} return reject(new Error('aborted')); }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const t = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('rawdev timeout')); }, timeoutMs);
      const done = () => { clearTimeout(t); activeChildren.delete(p); if (signal) signal.removeEventListener('abort', onAbort); };
      p.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 4000) stderr = stderr.slice(-2000); });
      p.on('error', (e) => { done(); reject(e); });
      p.on('close', (code) => {
        done();
        code === 0 ? resolve() : reject(new Error(`rawdev exit ${code}: ${stderr.slice(-200)}`));
      });
    });
  }

  function runDcrawPpmBuffer(args, timeoutMs = 45000, signal = null) {
    return new Promise((resolve, reject) => {
      const p = spawn(DCRAW_EMU, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      activeChildren.add(p);
      const chunks = [];
      let err = '';
      const onAbort = () => { try { p.kill('SIGKILL'); } catch {} reject(new Error('aborted')); };
      if (signal) {
        if (signal.aborted) { try { p.kill('SIGKILL'); } catch {} return reject(new Error('aborted')); }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const t = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('dcraw_emu timeout')); }, timeoutMs);
      const done = () => { clearTimeout(t); activeChildren.delete(p); if (signal) signal.removeEventListener('abort', onAbort); };
      p.stdout.on('data', (d) => chunks.push(d));
      p.stderr.on('data', (d) => { err += d.toString(); if (err.length > 4000) err = err.slice(-2000); });
      p.on('error', (e) => { done(); reject(e); });
      p.on('close', (code) => {
        done();
        if (code === 0 && chunks.length) resolve(Buffer.concat(chunks));
        else reject(new Error(`dcraw_emu exit ${code}: ${err.slice(-200)}`));
      });
    });
  }

  function dumpSensorPpm16(absFile, outPpm, timeoutMs = 30000, signal = null) {
    return new Promise((resolve, reject) => {
      const args = ['-h', '-4', '-H', '0', '-r', '1', '1', '1', '1', '-o', '0', '-Z', '-', absFile];
      const p = spawn(DCRAW_EMU, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const ws = fs.createWriteStream(outPpm);
      activeChildren.add(p);
      let err = '';
      const cleanup = () => { clearTimeout(t); activeChildren.delete(p); if (signal) signal.removeEventListener('abort', onAbort); };
      const onAbort = () => { try { p.kill('SIGKILL'); } catch {} try { ws.destroy(); } catch {} reject(new Error('aborted')); };
      if (signal) {
        if (signal.aborted) { try { p.kill('SIGKILL'); } catch {} try { ws.destroy(); } catch {} return reject(new Error('aborted')); }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const t = setTimeout(() => { try { p.kill(); } catch {} try { ws.destroy(); } catch {} reject(new Error('dcraw sensor timeout')); }, timeoutMs);
      p.stdout.pipe(ws);
      p.stderr.on('data', (d) => { err += d.toString(); if (err.length > 2000) err = err.slice(-1000); });
      p.on('error', (e) => { cleanup(); try { ws.destroy(); } catch {} reject(e); });
      ws.on('error', (e) => { cleanup(); try { p.kill('SIGKILL'); } catch {} reject(e); });
      let exitCode = null, wsDone = false;
      const maybeFinish = () => {
        if (exitCode === null || !wsDone) return;
        cleanup();
        if (exitCode === 0 && !/data corrupted|cannot decode|unsupported|corrupt/i.test(err)) resolve(outPpm);
        else reject(new Error(`dcraw sensor failed (exit ${exitCode}): ${err.slice(-200)}`));
      };
      p.on('close', (code) => { exitCode = code; maybeFinish(); });
      ws.on('finish', () => { wsDone = true; maybeFinish(); });
    });
  }

  /** 优先查找同目录同名机内直出 JPG（如 CR3+JPG 同名组），没有则回退 RAW 内嵌 JPEG */
  async function loadReferenceJpeg(absFile, st) {
    const stem = absFile.slice(0, absFile.length - path.extname(absFile).length);
    for (const ext of ['.JPG', '.jpg', '.JPEG', '.jpeg']) {
      const cand = stem + ext;
      try {
        const cst = await fsp.stat(cand);
        if (cst.isFile() && cst.size > 4096 && cst.size < 40 * 1024 * 1024) {
          return await fsp.readFile(cand);
        }
      } catch {}
    }
    const bigKey = `${absFile}|${st.size}|${Math.round(st.mtimeMs)}`;
    const cached = getRawBigCache(bigKey);
    if (cached) return cached;
    return extractEmbeddedJpeg(absFile, 12 * 1024 * 1024);
  }

  /** 在线性光域联合估算：基准增益 gain + 中心 3x3 色彩适配矩阵 + R/G/B 三通道独立机内 Tone Curve */
  async function estimateLinearProfile(absFile, st, w, h, rgb16) {
    const refBuf = await loadReferenceJpeg(absFile, st);

    if (refBuf && sharpLib) {
      try {
        const { data, info } = await sharpLib(refBuf)
          .rotate()
          .withIccProfile('srgb', { attach: false })
          .toColorspace('srgb')
          .resize(160, 160, { fit: 'inside' })
          .removeAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });

        const ew = info.width, eh = info.height;
        const embLinRgb = new Float32Array(ew * eh * 3);
        for (let i = 0; i < embLinRgb.length; i++) embLinRgb[i] = SRGB_TO_LIN[data[i]];

        const rawLinRgb = new Float32Array(ew * eh * 3);
        const inv65535 = 1 / 65535;
        const sx = w / ew;
        const sy = h / eh;
        for (let y = 0; y < eh; y++) {
          const y0 = Math.min(h - 1, Math.floor(y * sy));
          const y1 = Math.min(h - 1, Math.floor((y + 0.5) * sy));
          for (let x = 0; x < ew; x++) {
            const x0 = Math.min(w - 1, Math.floor(x * sx));
            const x1 = Math.min(w - 1, Math.floor((x + 0.5) * sx));
            const p00 = (y0 * w + x0) * 3;
            const p01 = (y0 * w + x1) * 3;
            const p10 = (y1 * w + x0) * 3;
            const p11 = (y1 * w + x1) * 3;
            const o = (y * ew + x) * 3;
            rawLinRgb[o] = (rgb16[p00] + rgb16[p01] + rgb16[p10] + rgb16[p11]) * 0.25 * inv65535;
            rawLinRgb[o + 1] = (rgb16[p00 + 1] + rgb16[p01 + 1] + rgb16[p10 + 1] + rgb16[p11 + 1]) * 0.25 * inv65535;
            rawLinRgb[o + 2] = (rgb16[p00 + 2] + rgb16[p01 + 2] + rgb16[p10 + 2] + rgb16[p11 + 2]) * 0.25 * inv65535;
          }
        }

        const cx0 = Math.floor(ew * 0.15), cx1 = Math.max(cx0 + 1, Math.floor(ew * 0.85));
        const cy0 = Math.floor(eh * 0.15), cy1 = Math.max(cy0 + 1, Math.floor(eh * 0.85));
        const cLen = (cx1 - cx0) * (cy1 - cy0);
        const embLum = new Float32Array(cLen);
        const rawLum = new Float32Array(cLen);
        let k = 0;
        for (let y = cy0; y < cy1; y++) {
          const row = y * ew * 3;
          for (let x = cx0; x < cx1; x++) {
            const i = row + x * 3;
            embLum[k] = 0.2126 * embLinRgb[i] + 0.7152 * embLinRgb[i + 1] + 0.0722 * embLinRgb[i + 2];
            rawLum[k] = 0.2126 * rawLinRgb[i] + 0.7152 * rawLinRgb[i + 1] + 0.0722 * rawLinRgb[i + 2];
            k++;
          }
        }
        embLum.sort();
        rawLum.sort();

        let gain = 2.5;
        const loCut = SRGB_TO_LIN[12];
        const hiCut = SRGB_TO_LIN[190];
        let loIdx = 0;
        while (loIdx < cLen && embLum[loIdx] < loCut) loIdx++;
        let hiIdx = cLen - 1;
        while (hiIdx > loIdx && embLum[hiIdx] > hiCut) hiIdx--;

        const logRatios = [];
        const addQ = (q) => {
          const eVal = embLum[Math.min(cLen - 1, Math.max(0, Math.round(q * (cLen - 1))))];
          const rVal = rawLum[Math.min(cLen - 1, Math.max(0, Math.round(q * (cLen - 1))))];
          if (eVal > 1e-4 && rVal > 1e-4) logRatios.push(Math.log(eVal / rVal));
        };
        if (hiIdx - loIdx >= cLen * 0.08) {
          for (const f of [0.2, 0.35, 0.5, 0.65, 0.8]) addQ((loIdx + f * (hiIdx - loIdx)) / (cLen - 1));
        } else {
          for (const q of [0.25, 0.5, 0.75, 0.85]) addQ(q);
        }
        if (logRatios.length) {
          logRatios.sort((a, b) => a - b);
          gain = Math.min(16, Math.max(0.5, Math.exp(logRatios[Math.floor(logRatios.length / 2)])));
        }

        const rawScaledGrid = new Float32Array(rawLinRgb.length);
        for (let i = 0; i < rawLinRgb.length; i++) rawScaledGrid[i] = rawLinRgb[i] * gain;

        const rawLumInit = new Float32Array(cLen);
        for (let i = 0; i < cLen; i++) rawLumInit[i] = rawLum[i] * gain;
        const initLumCurve = fitCameraToneCurve(embLum, rawLumInit);

        // 机内 Tone Curve 逆映射 LUT（JPG 线性值 -> 场景线性值）：机内 S 曲线逐通道施加，
        // 在整体偏暖/偏冷的画面里会把小通道（如暖光下的 B）额外压低，直接比通道比值会把色偏夸大数倍
        const INV_N = 4096;
        const invCurve = new Float32Array(INV_N + 1);
        {
          let x = 0;
          const xStep = 1 / 2048;
          let yPrev = 0;
          for (let j = 0; j <= INV_N; j++) {
            const yT = j / INV_N;
            while (yPrev < yT && x < 8) {
              x += xStep;
              yPrev = evalCameraToneCurve(initLumCurve, x, 0);
            }
            invCurve[j] = x;
          }
        }
        const toScene = (v) => invCurve[v <= 0 ? 0 : (v >= 1 ? INV_N : (v * INV_N + 0.5) | 0)];

        // 1) 先在近中性平坦区（0.70 < R/G, B/G < 1.45）于场景线性域测算机内 JPG 相对 dcraw_emu 的白平衡偏移
        //    解决索尼 WB Shift / 创意外观 / 氛围优先 AWB 与 LibRaw 元数据不一致导致的“一调暗部就色温跳变”问题
        const aspectDiff = Math.abs((w / h) / (ew / eh) - 1);
        let wbBase = null;
        if (aspectDiff < 0.06) {
          const logR = [], logB = [];
          for (let y = 2; y < eh - 2; y++) {
            const row = y * ew * 3;
            for (let x = 2; x < ew - 2; x++) {
              const i = row + x * 3;
              const gx = Math.abs(data[i + 3] - data[i - 3]) + Math.abs(data[i + 4] - data[i - 2]) + Math.abs(data[i + 5] - data[i - 1]);
              const gy = Math.abs(data[i + ew * 3] - data[i - ew * 3]) + Math.abs(data[i + ew * 3 + 1] - data[i - ew * 3 + 1]) + Math.abs(data[i + ew * 3 + 2] - data[i - ew * 3 + 2]);
              if (gx > 34 || gy > 34) continue;
              if (data[i] < 30 || data[i + 1] < 30 || data[i + 2] < 30 || data[i] > 215 || data[i + 1] > 215 || data[i + 2] > 215) continue;
              const rr = rawLinRgb[i], rg = rawLinRgb[i + 1], rb = rawLinRgb[i + 2];
              if (rr < 0.005 || rg < 0.005 || rb < 0.005) continue;
              const rOverG = rr / rg, bOverG = rb / rg;
              if (rOverG < 0.70 || rOverG > 1.45 || bOverG < 0.70 || bOverG > 1.45) continue;
              const sR = toScene(embLinRgb[i]), sG = toScene(embLinRgb[i + 1]), sB = toScene(embLinRgb[i + 2]);
              if (sR < 1e-4 || sG < 1e-4 || sB < 1e-4) continue;
              logR.push(Math.log((sR / sG) / rOverG));
              logB.push(Math.log((sB / sG) / bOverG));
            }
          }
          if (logR.length >= 120) {
            logR.sort((a, b) => a - b);
            logB.sort((a, b) => a - b);
            const rRel = Math.max(0.65, Math.min(1.55, Math.exp(logR[logR.length >> 1])));
            const bRel = Math.max(0.55, Math.min(1.65, Math.exp(logB[logB.length >> 1])));
            if (process.env.RAWDEV_DEBUG) console.error(`  [wbBase] n=${logR.length} rRel=${rRel.toFixed(3)} bRel=${bRel.toFixed(3)}`);
            const norm = 0.2126 * rRel + 0.7152 + 0.0722 * bRel;
            const bR = rRel / norm, bG = 1 / norm, bB = bRel / norm;
            if (Math.abs(bR - 1) > 0.035 || Math.abs(bB - 1) > 0.055) {
              wbBase = [bR, bG, bB];
              for (let i = 0; i < rawScaledGrid.length; i += 3) {
                rawScaledGrid[i] *= bR;
                rawScaledGrid[i + 1] *= bG;
                rawScaledGrid[i + 2] *= bB;
              }
            }
          }
        }

        // 2) 白平衡对齐后再拟合纯色彩旋转 3x3 矩阵，并将 wbBase 合并进 colorMat（像素循环零额外开销）
        const rotMat = aspectDiff < 0.06 ? fitColorMatrix3x3(rawScaledGrid, embLinRgb, ew, eh, initLumCurve, data) : null;
        let colorMat = rotMat;
        if (wbBase) {
          const [bR, bG, bB] = wbBase;
          if (rotMat) {
            colorMat = [
              rotMat[0] * bR, rotMat[1] * bG, rotMat[2] * bB,
              rotMat[3] * bR, rotMat[4] * bG, rotMat[5] * bB,
              rotMat[6] * bR, rotMat[7] * bG, rotMat[8] * bB,
            ];
          } else {
            colorMat = [bR, 0, 0, 0, bG, 0, 0, 0, bB];
          }
        }

        // 统一单通道机内 S 曲线共享给 R/G/B：拉曝光（如 -1 EV / +2 EV）时不会因分通道分位错位而偏色
        let lumCurve = initLumCurve;
        if (colorMat) {
          const rawLumScaled = new Float32Array(cLen);
          k = 0;
          for (let y = cy0; y < cy1; y++) {
            const row = y * ew * 3;
            for (let x = cx0; x < cx1; x++) {
              const i = row + x * 3;
              const rr = rawLinRgb[i] * gain, rg = rawLinRgb[i + 1] * gain, rb = rawLinRgb[i + 2] * gain;
              const nr = Math.max(0, colorMat[0] * rr + colorMat[1] * rg + colorMat[2] * rb);
              const ng = Math.max(0, colorMat[3] * rr + colorMat[4] * rg + colorMat[5] * rb);
              const nb = Math.max(0, colorMat[6] * rr + colorMat[7] * rg + colorMat[8] * rb);
              rawLumScaled[k++] = 0.2126 * nr + 0.7152 * ng + 0.0722 * nb;
            }
          }
          rawLumScaled.sort();
          lumCurve = fitCameraToneCurve(embLum, rawLumScaled) || initLumCurve;
        }
        const curveR = lumCurve;
        const curveG = lumCurve;
        const curveB = lumCurve;

        if (process.env.RAWDEV_DEBUG) {
          console.error(
            `  [profile] gain=${gain.toFixed(2)} colorMat=${colorMat ? colorMat.map((v) => v.toFixed(2)).join(',') : 'none'} ` +
            `curve=${lumCurve ? lumCurve.xs.length : 0}`
          );
        }
        return { gain, colorMat, curveR, curveG, curveB };
      } catch {}
    }

    const rx0 = Math.floor(w * 0.15), rx1 = Math.max(rx0 + 1, Math.floor(w * 0.85));
    const ry0 = Math.floor(h * 0.15), ry1 = Math.max(ry0 + 1, Math.floor(h * 0.85));
    const stepX = Math.max(1, Math.floor((rx1 - rx0) / 100));
    const stepY = Math.max(1, Math.floor((ry1 - ry0) / 70));
    const rawSamples = [];
    for (let y = ry0; y < ry1; y += stepY) {
      const row = y * w * 3;
      for (let x = rx0; x < rx1; x += stepX) {
        const i = row + x * 3;
        rawSamples.push((0.2126 * rgb16[i] + 0.7152 * rgb16[i + 1] + 0.0722 * rgb16[i + 2]) / 65535);
      }
    }
    const rawLin = Float32Array.from(rawSamples);
    rawLin.sort();
    const rn = rawLin.length;
    let fallbackGain = 2.5;
    if (rn > 16) {
      const p50 = rawLin[Math.floor(rn * 0.5)];
      const p98 = rawLin[Math.floor(rn * 0.98)];
      if (p98 > 1e-3 && p50 > 1e-4) {
        fallbackGain = Math.min(8, Math.max(1, Math.min(0.85 / p98, 0.16 / p50)));
      }
    }
    return { gain: fallbackGain, colorMat: null, curveR: null, curveG: null, curveB: null };
  }

  // 16-bit 线性 RAW 内存小 LRU（同一张图连续切换 +1/+2/+3/暗部/高光时无需重复跑 dcraw_emu）
  const rawLinearCache = new Map();
  const RAW_LINEAR_MAX_ITEMS = 2;
  const RAW_LINEAR_MAX_BYTES = 160 * 1024 * 1024;
  let rawLinearCacheBytes = 0;

  function getRawLinearCache(key) {
    if (!rawLinearCache.has(key)) return null;
    const hit = rawLinearCache.get(key);
    rawLinearCache.delete(key);
    rawLinearCache.set(key, hit);
    return hit;
  }
  function setRawLinearCache(key, entry) {
    const bytes = entry.rgb16.byteLength;
    if (bytes > RAW_LINEAR_MAX_BYTES) return;
    if (rawLinearCache.has(key)) {
      rawLinearCacheBytes -= rawLinearCache.get(key).rgb16.byteLength;
      rawLinearCache.delete(key);
    }
    rawLinearCache.set(key, entry);
    rawLinearCacheBytes += bytes;
    while (rawLinearCache.size > RAW_LINEAR_MAX_ITEMS || rawLinearCacheBytes > RAW_LINEAR_MAX_BYTES) {
      const oldest = rawLinearCache.keys().next().value;
      rawLinearCacheBytes -= rawLinearCache.get(oldest).rgb16.byteLength;
      rawLinearCache.delete(oldest);
    }
  }
  function clearRawLinearCache() {
    rawLinearCache.clear();
    rawLinearCacheBytes = 0;
  }
  function invalidateRawLinearFile(absFile) {
    for (const k of rawLinearCache.keys()) {
      if (k.startsWith(absFile + '|')) {
        rawLinearCacheBytes -= rawLinearCache.get(k).rgb16.byteLength;
        rawLinearCache.delete(k);
      }
    }
  }

  async function decodeRawLinear16(absFile, st, signal = null) {
    const key = `${absFile}|${st.size}|${Math.round(st.mtimeMs)}`;
    const cached = getRawLinearCache(key);
    if (cached) return cached;

    const ppmBuf = await runDcrawPpmBuffer(
      ['-h', '-w', '-W', '-H', '2', '-o', '1', '-6', '-g', '1', '1', '-Z', '-', absFile],
      45000,
      signal,
    );
    const ppm = parsePpm16(ppmBuf);
    if (!ppm) throw new Error('invalid 16-bit PPM from dcraw_emu');

    const count = ppm.w * ppm.h * 3;
    const rgb16 = new Uint16Array(count);
    let off = ppm.offset;
    for (let i = 0; i < count; i++, off += 2) {
      rgb16[i] = (ppmBuf[off] << 8) | ppmBuf[off + 1];
    }

    const profile = await estimateLinearProfile(absFile, st, ppm.w, ppm.h, rgb16);
    const entry = {
      w: ppm.w,
      h: ppm.h,
      rgb16,
      gain: profile.gain,
      colorMat: profile.colorMat,
      curveR: profile.curveR,
      curveG: profile.curveG,
      curveB: profile.curveB,
    };
    setRawLinearCache(key, entry);
    return entry;
  }

  const rawDevJobs = new Map();
  const rawThumbJobs = new Map();
  const rawFaceCache = new Map(); // absFile|size|mtimeMs -> faces[]

  async function getCachedFacesForRaw(absFile, st, entry = null, fallbackJpegBuf = null) {
    const fKey = `${absFile}|${st.size}|${Math.round(st.mtimeMs)}`;
    if (rawFaceCache.has(fKey)) return rawFaceCache.get(fKey);
    let faces = [];
    if (sharpnessFaceApi && sharpLib) {
      try {
        if (fallbackJpegBuf) {
          faces = await sharpnessFaceApi.detectFaces(fallbackJpegBuf, sharpLib, 0.55);
        } else {
          // 优先用同组机内 JPG / 内嵌预览检测（零解码开销且色彩标准），否则用线性显影底图检测
          const refBuf = await loadReferenceJpeg(absFile, st);
          if (refBuf) {
            faces = await sharpnessFaceApi.detectFaces(refBuf, sharpLib, 0.55);
          } else if (entry) {
            const baseRgb = developLinear16ToRgb8(entry, 0, 0, 0, null, 0.1, 0, 0, 0, null);
            faces = await sharpnessFaceApi.detectFacesFromRawRgb(baseRgb, entry.w, entry.h, sharpLib, 0.55);
          }
        }
      } catch {
        faces = [];
      }
    }
    rawFaceCache.set(fKey, faces);
    if (rawFaceCache.size > 200) rawFaceCache.delete(rawFaceCache.keys().next().value);
    return faces;
  }

  function normRawDevParams(evRaw, shRaw = 0, hlRaw = 0, wbTempRaw = 0, wbTintRaw = 0, skinRaw = 0, whitenRaw = 0, rosyRaw = 0) {
    return {
      ev: Math.max(-4, Math.min(4, Math.round(Number(evRaw) * 2) / 2 || 0)),
      sh: Math.max(0, Math.min(2, Math.round(Number(shRaw) * 20) / 20 || 0)),
      hl: Math.max(0, Math.min(2, Math.round(Number(hlRaw) * 20) / 20 || 0)),
      wbTemp: Math.max(-200, Math.min(200, Math.round(Number(wbTempRaw) || 0))),
      wbTint: Math.max(-100, Math.min(100, Math.round(Number(wbTintRaw) || 0))),
      skin: Math.max(0, Math.min(2, Math.round(Number(skinRaw) * 20) / 20 || 0)),
      whiten: Math.max(0, Math.min(2, Math.round(Number(whitenRaw) * 20) / 20 || 0)),
      rosy: Math.max(0, Math.min(2, Math.round(Number(rosyRaw) * 20) / 20 || 0)),
    };
  }

  function rawDevCacheInfo(rel, st, params, clip, noisePct, bigMax) {
    const clipTag = clip ? `c1_np${noisePct}` : 'c0';
    const wbTag = (params.wbTemp || params.wbTint) ? `_wt${params.wbTemp}_wn${params.wbTint}` : '';
    const skTag = (params.skin || params.whiten || params.rosy) ? `_sk${params.skin}_sw${params.whiten}_sr${params.rosy}` : '';
    const key = sha1(`${rel}|${st.size}|${Math.round(st.mtimeMs)}|rawdev_v30|m${bigMax}|ev${params.ev}|sh${params.sh}|hl${params.hl}${wbTag}${skTag}|${clipTag}`);
    return { key, out: path.join(PREV_DIR, `${key}-ev.jpg`) };
  }

  /** RAW 曝光补偿 / 暗部提亮 / 高光压暗 / 色温色调 / 肤色提亮 / 肤色美白去黄 / 肤色粉嫩 / 两级线性溢出检测预览 */
  async function makeRawDevPreview(absFile, rel, evRaw, shRaw = 0, hlRaw = 0, clipRaw = false, maxRaw = 2048, signal = null, noisePctRaw = 0.3, wbTempRaw = 0, wbTintRaw = 0, skinRaw = 0, whitenRaw = 0, rosyRaw = 0) {
    if (kindOf(absFile) !== 'raw') return null;
    let st;
    try { st = await fsp.stat(absFile); } catch { return null; }
    const params = normRawDevParams(evRaw, shRaw, hlRaw, wbTempRaw, wbTintRaw, skinRaw, whitenRaw, rosyRaw);
    const { ev, sh, hl, wbTemp, wbTint, skin, whiten, rosy } = params;
    const clip = clipRaw === true || clipRaw === '1' || clipRaw === 1;
    const npNum = Number(noisePctRaw);
    const noisePct = Math.max(0, Math.min(5, Math.round((Number.isFinite(npNum) ? npNum : 0.1) * 1000) / 1000));
    const rawMaxNum = Number(maxRaw);
    const BIG_MAX = rawMaxNum === 0 ? 0 : Math.max(1024, Math.min(8192, Math.round(rawMaxNum || 2048)));
    const { key, out } = rawDevCacheInfo(rel, st, params, clip, noisePct, BIG_MAX);

    try { await fsp.access(out); return { file: out, mime: 'image/jpeg' }; } catch {}
    if (rawDevJobs.has(key)) return rawDevJobs.get(key);

    const job = (async () => {
      await fsp.mkdir(PREV_DIR, { recursive: true });
      const tmp = out.replace(/\.jpg$/, '.part.jpg');

      // 方案 B：macOS 原生 CIRAWFilter + CIColorMatrix 线性白平衡 + CIHighlightShadowAdjust + 可选人脸肤色提亮/美白/粉嫩
      if (IS_MAC) {
        const bin = await ensureMacRawDevBin();
        if (bin) {
          const tmpPpm = clip ? out.replace(/\.jpg$/, '.part.ppm') : '';
          try {
            await gateRawDev(async () => {
              let clipArg = '';
              if (tmpPpm) {
                try {
                  await dumpSensorPpm16(absFile, tmpPpm, 30000, signal);
                  clipArg = tmpPpm;
                } catch (e) {
                  if (signal && signal.aborted) throw e;
                  // 旧版 LibRaw 不支持的新机身（如尼康 Z5 II）会报 data corrupted：回退 CIRAWFilter 原生线性溢出检测，杜绝花屏横线
                  clipArg = '__ci_linear__';
                }
              }
              await runRawDevMac(bin, absFile, tmp, ev, BIG_MAX, sh, hl, clipArg, noisePct, wbTemp, wbTint, 45000, signal);
              if ((skin > 0.001 || whiten > 0.001 || rosy > 0.001) && !clip && sharpLib) {
                const jpgBuf = await fsp.readFile(tmp);
                const faces = await getCachedFacesForRaw(absFile, st, null, jpgBuf);
                const { data, info } = await sharpLib(jpgBuf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
                applySkinBrightenToSrgbBuffer(data, info.width, info.height, skin, faces, whiten, rosy);
                const outBuf = await sharpLib(data, { raw: { width: info.width, height: info.height, channels: 3 } })
                  .jpeg({ quality: 88 })
                  .toBuffer();
                await fsp.writeFile(tmp, outBuf);
              }
            }, signal);
            await fsp.rename(tmp, out);
            return { file: out, mime: 'image/jpeg' };
          } catch (e) {
            try { await fsp.unlink(tmp); } catch {}
            if (signal && signal.aborted) throw e;
          } finally {
            if (tmpPpm) try { await fsp.unlink(tmpPpm); } catch {}
          }
        }
      }

      // 方案 A 兜底：dcraw_emu（LibRaw）单次 16-bit 线性解码 -> 线性显影（含人脸自适应肤色提亮/美白/粉嫩）-> JPEG
      try {
        const data = await gateRawDev(async () => {
          const entry = await decodeRawLinear16(absFile, st, signal);
          if (signal && signal.aborted) throw new Error('aborted');
          let sensorPpm = null;
          if (clip) {
            try {
              const sBuf = await runDcrawPpmBuffer(['-h', '-4', '-H', '0', '-r', '1', '1', '1', '1', '-o', '0', '-Z', '-', absFile], 30000, signal);
              const sPpm = parsePpm16(sBuf);
              if (sPpm) sensorPpm = { ppm: sPpm, buf: sBuf };
            } catch (e) {
              if (signal && signal.aborted) throw e;
            }
          }
          const faces = (skin > 0.001 || whiten > 0.001 || rosy > 0.001) ? await getCachedFacesForRaw(absFile, st, entry, null) : null;
          if (signal && signal.aborted) throw new Error('aborted');
          const rgb8 = developLinear16ToRgb8(entry, ev, sh, hl, sensorPpm, noisePct, wbTemp, wbTint, skin, faces, whiten, rosy);
          const fallbackMax = BIG_MAX || 4096;
          if (sharpLib) {
            try {
              return await sharpLib(rgb8, { raw: { width: entry.w, height: entry.h, channels: 3 } })
                .resize({ width: fallbackMax, height: fallbackMax, fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: clip ? 90 : 86 })
                .toBuffer();
            } catch {}
          }
          const ppmHeader = Buffer.from(`P6\n${entry.w} ${entry.h}\n255\n`, 'ascii');
          return ffmpegScaleBuffer(Buffer.concat([ppmHeader, rgb8]), fallbackMax, signal);
        }, signal);
        await fsp.writeFile(tmp, data);
        await fsp.rename(tmp, out);
        return { file: out, mime: 'image/jpeg' };
      } catch (e) {
        try { await fsp.unlink(tmp); } catch {}
        if (signal && signal.aborted) throw e;
        if (logOp) logOp('RAW失败', `${rel} (ev=${ev} sh=${sh} hl=${hl} wt=${wbTemp} wn=${wbTint} sk=${skin} sw=${whiten} sr=${rosy}) -> ${String((e && e.message) || e)}`, true);
        return null;
      }
    })().finally(() => rawDevJobs.delete(key));

    rawDevJobs.set(key, job);
    return job;
  }

  /** 计算自动白平衡或吸管点白平衡（优先基于 16-bit 线性 RAW 缓存；若无 dcraw_emu 则优雅回退到参考 JPG 线性估算） */
  async function estimateRawWb(absFile, fx = null, fy = null, signal = null) {
    if (kindOf(absFile) !== 'raw') return null;
    let st;
    try { st = await fsp.stat(absFile); } catch { return null; }
    const isPick = Number.isFinite(fx) && Number.isFinite(fy) && fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1;

    try {
      const entry = await gateRawDev(() => decodeRawLinear16(absFile, st, signal), signal);
      if (signal && signal.aborted) return null;
      if (isPick) return pickPointWbFromLinear(entry.w, entry.h, entry.rgb16, entry.colorMat, fx, fy);
      return estimateAutoWbFromLinear(entry.w, entry.h, entry.rgb16, entry.colorMat);
    } catch (e) {
      if (signal && signal.aborted) throw e;
    }

    // 兜底（如未装 dcraw_emu 的 macOS）：从同组参考 JPG / 内嵌预览转线性 sRGB 估算
    if (sharpLib) {
      try {
        const refBuf = await loadReferenceJpeg(absFile, st);
        if (!refBuf) return null;
        const { data, info } = await sharpLib(refBuf)
          .rotate()
          .withIccProfile('srgb', { attach: false })
          .toColorspace('srgb')
          .resize(640, 640, { fit: 'inside', withoutEnlargement: true })
          .removeAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        const rgb16 = new Uint16Array(data.length);
        for (let i = 0; i < data.length; i++) rgb16[i] = Math.round(SRGB_TO_LIN[data[i]] * 65535);
        if (isPick) return pickPointWbFromLinear(info.width, info.height, rgb16, null, fx, fy);
        return estimateAutoWbFromLinear(info.width, info.height, rgb16, null);
      } catch {}
    }
    return null;
  }

  function rawThumbOutPath(rel, st, params, thumbMax) {
    const wbTag = (params.wbTemp || params.wbTint) ? `_wt${params.wbTemp}_wn${params.wbTint}` : '';
    const skTag = (params.skin || params.whiten || params.rosy) ? `_sk${params.skin}_sw${params.whiten}_sr${params.rosy}` : '';
    const key = sha1(`${rel}|${st.size}|${Math.round(st.mtimeMs)}|rawthumb_v29|m${thumbMax}|ev${params.ev}|sh${params.sh}|hl${params.hl}${wbTag}${skTag}`);
    return { key, out: path.join(PREV_DIR, `${key}-rt.jpg`) };
  }

  /** 快速判断当前版本的已调色缩略图是否已落盘（不触发解码） */
  async function hasRawEditThumb(absFile, rel, paramsRaw, thumbMaxRaw = 640) {
    if (kindOf(absFile) !== 'raw') return true;
    let st;
    try { st = await fsp.stat(absFile); } catch { return true; }
    const p = paramsRaw || {};
    const params = normRawDevParams(p.ev, p.sh, p.hl, p.temp, p.tint, p.skin, p.whiten, p.rosy);
    const thumbMax = Math.max(240, Math.min(1280, Math.round(Number(thumbMaxRaw) || 640)));
    const { out } = rawThumbOutPath(rel, st, params, thumbMax);
    try { await fsp.access(out); return true; } catch { return false; }
  }

  /**
   * 零开销生成已调色 RAW 的网格缩略图（640px）：
   * 1) 命中缩略图缓存直接返回（~1ms）
   * 2) 优先从刚渲染落盘的 2048px / 原尺寸 rawdev_v29 缓存直接缩放（~15ms，不重新解码 RAW）
   * 3) 若缓存曾因算法升级或清理缺失，直接一步从 16-bit 线性显影缩出 640px（省去写/读 2048px 中间图的双倍开销）
   */
  async function makeRawEditThumb(absFile, rel, evRaw, shRaw = 0, hlRaw = 0, wbTempRaw = 0, wbTintRaw = 0, thumbMaxRaw = 640, signal = null, skinRaw = 0, whitenRaw = 0, rosyRaw = 0) {
    if (kindOf(absFile) !== 'raw') return null;
    let st;
    try { st = await fsp.stat(absFile); } catch { return null; }
    const params = normRawDevParams(evRaw, shRaw, hlRaw, wbTempRaw, wbTintRaw, skinRaw, whitenRaw, rosyRaw);
    const thumbMax = Math.max(240, Math.min(1280, Math.round(Number(thumbMaxRaw) || 640)));
    const { key, out } = rawThumbOutPath(rel, st, params, thumbMax);

    try { await fsp.access(out); return { file: out, mime: 'image/jpeg' }; } catch {}
    if (rawThumbJobs.has(key)) return rawThumbJobs.get(key);

    const job = (async () => {
      await fsp.mkdir(PREV_DIR, { recursive: true });
      const tmp = out.replace(/\.jpg$/, '.part.jpg');
      try {
        // 优先从已落盘的 2048px / 原尺寸显影图直接缩放（~15ms，零 RAW 解码）
        let srcFile = null;
        for (const bigMax of [2048, 0]) {
          const cand = rawDevCacheInfo(rel, st, params, false, 0.1, bigMax).out;
          try { await fsp.access(cand); srcFile = cand; break; } catch {}
        }
        let data = null;
        if (srcFile) {
          if (signal && signal.aborted) return null;
          const srcBuf = await fsp.readFile(srcFile);
          if (sharpLib) {
            try {
              data = await sharpLib(srcBuf)
                .resize({ width: thumbMax, height: thumbMax, fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 82 })
                .toBuffer();
            } catch {}
          }
          if (!data) data = await ffmpegScaleBuffer(srcBuf, thumbMax, signal);
        } else if (!IS_MAC) {
          // 缺失时一步直出 640px（不再多写/多读一份 2048px 临时图）
          data = await gateRawDev(async () => {
            const entry = await decodeRawLinear16(absFile, st, signal);
            if (signal && signal.aborted) throw new Error('aborted');
            const faces = (params.skin > 0.001 || params.whiten > 0.001 || params.rosy > 0.001)
              ? await getCachedFacesForRaw(absFile, st, entry, null)
              : null;
            if (signal && signal.aborted) throw new Error('aborted');
            const rgb8 = developLinear16ToRgb8(entry, params.ev, params.sh, params.hl, null, 0.1, params.wbTemp, params.wbTint, params.skin, faces, params.whiten, params.rosy);
            if (sharpLib) {
              try {
                return await sharpLib(rgb8, { raw: { width: entry.w, height: entry.h, channels: 3 } })
                  .resize({ width: thumbMax, height: thumbMax, fit: 'inside', withoutEnlargement: true })
                  .jpeg({ quality: 82 })
                  .toBuffer();
              } catch {}
            }
            const ppmHeader = Buffer.from(`P6\n${entry.w} ${entry.h}\n255\n`, 'ascii');
            return ffmpegScaleBuffer(Buffer.concat([ppmHeader, rgb8]), thumbMax, signal);
          }, signal);
        } else {
          // macOS CIRAWFilter 回退：生成 2048px 并缩出 640px
          const rendered = await makeRawDevPreview(absFile, rel, params.ev, params.sh, params.hl, false, 2048, signal, 0.1, params.wbTemp, params.wbTint, params.skin, params.whiten, params.rosy);
          if (!rendered || !rendered.file) return null;
          if (signal && signal.aborted) return null;
          const srcBuf = await fsp.readFile(rendered.file);
          if (sharpLib) {
            try {
              data = await sharpLib(srcBuf)
                .resize({ width: thumbMax, height: thumbMax, fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 82 })
                .toBuffer();
            } catch {}
          }
          if (!data) data = await ffmpegScaleBuffer(srcBuf, thumbMax, signal);
        }
        if (!data || (signal && signal.aborted)) return null;
        await fsp.writeFile(tmp, data);
        await fsp.rename(tmp, out);
        return { file: out, mime: 'image/jpeg' };
      } catch (e) {
        try { await fsp.unlink(tmp); } catch {}
        if (signal && signal.aborted) throw e;
        return null;
      }
    })().finally(() => rawThumbJobs.delete(key));

    rawThumbJobs.set(key, job);
    return job;
  }

  return { makeRawDevPreview, makeRawEditThumb, hasRawEditThumb, estimateRawWb, clearRawLinearCache, invalidateRawLinearFile, estimateLinearProfile };
}

module.exports = {
  createRawDev,
  SRGB_TO_LIN,
  LIN_TO_SRGB,
  parsePpm16,
  fitCameraToneCurve,
  evalCameraToneCurve,
  fitColorMatrix3x3,
  wbTempTintToGains,
  wbRgbToTempTint,
  sampleSkinProfilesFromRgb8,
  applySkinBrightenToSrgbBuffer,
  developLinear16ToRgb8,
};
