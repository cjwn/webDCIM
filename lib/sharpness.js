/**
 * 原生 1:1 像素级清晰度分析 + 轻量离线 YuNet 人脸/眼部检测
 *
 * 模型信息：
 *   models/face_detection_yunet_2023mar.onnx（OpenCV Zoo YuNet，MIT 开源协议，约 227 KB）
 *   运行时：onnxruntime-node（optionalDependencies，未安装时自动回退为全图 1:1 清晰度）
 *
 * 核心原理：
 *   1) 人像优先：在 640px 缩图上用 YuNet 检出人脸框与双眼关键点（约 25–35 ms），
 *      直接对 1:1 原生眼带区域测各向同性边缘宽度 iso = (p15X + p15Y) / 2，
 *      防止纵向刘海/遮阳伞杆/背景泳池扶梯抢占高分；若背景清晰而人脸偏虚则标注「疑似跑焦」。
 *   2) 无人脸场景：沿用横图 8×6 / 竖图 6×8 原生 1:1 块对比度无关边缘宽度（C / m）+
 *      平滑方向性手抖扣分 + Immerkaer 噪声抑制。
 */
'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { extractAfPointFromBuffer } = require('./afpoint');

const SHARP_CACHE_MAX = 500;
const SHARP_ALGO_VER = 'v18';
const YUNET_MODEL_PATH = path.join(__dirname, '..', 'models', 'face_detection_yunet_2023mar.onnx');

let ortLib = null;
try { ortLib = require('onnxruntime-node'); } catch {}

let yunetSessionPromise = null;
function getYunetSession() {
  if (!ortLib) return Promise.resolve(null);
  if (!fs.existsSync(YUNET_MODEL_PATH)) return Promise.resolve(null);
  if (!yunetSessionPromise) {
    yunetSessionPromise = ortLib.InferenceSession.create(YUNET_MODEL_PATH, {
      executionProviders: ['cpu'],
      logSeverityLevel: 3,
    }).catch(() => null);
  }
  return yunetSessionPromise;
}

function nmsBoxes(dets, iouThresh = 0.35) {
  dets.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const d of dets) {
    let ok = true;
    for (const k of keep) {
      const ix1 = Math.max(d.x, k.x), iy1 = Math.max(d.y, k.y);
      const ix2 = Math.min(d.x + d.w, k.x + k.w), iy2 = Math.min(d.y + d.h, k.y + k.h);
      const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
      const union = d.w * d.h + k.w * k.h - inter;
      if (union > 0 && inter / union > iouThresh) { ok = false; break; }
    }
    if (ok) keep.push(d);
  }
  return keep;
}

async function runYunetOnRgb640(data, iw, ih, scoreThresh = 0.60) {
  const session = await getYunetSession();
  if (!session || !data || !iw || !ih) return [];
  const padW = 640, padH = 640, plane = padW * padH;
  const input = new Float32Array(3 * plane);
  for (let y = 0; y < ih; y++) {
    for (let x = 0; x < iw; x++) {
      const s = (y * iw + x) * 3;
      const d = y * padW + x;
      input[d] = data[s + 2];             // B
      input[plane + d] = data[s + 1];     // G
      input[2 * plane + d] = data[s];     // R
    }
  }
  const tensor = new ortLib.Tensor('float32', input, [1, 3, padH, padW]);
  const out = await session.run({ [session.inputNames[0]]: tensor });

  const dets = [];
  for (const stride of [8, 16, 32]) {
    const cls = out[`cls_${stride}`].data;
    const obj = out[`obj_${stride}`].data;
    const bbox = out[`bbox_${stride}`].data;
    const kps = out[`kps_${stride}`].data;
    const cols = Math.floor(padW / stride);
    const rows = Math.floor(padH / stride);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const sc = Math.sqrt(Math.max(0, Math.min(1, cls[i])) * Math.max(0, Math.min(1, obj[i])));
        if (sc < scoreThresh) continue;
        const cx = (c + bbox[i * 4]) * stride;
        const cy = (r + bbox[i * 4 + 1]) * stride;
        const bw = Math.exp(bbox[i * 4 + 2]) * stride;
        const bh = Math.exp(bbox[i * 4 + 3]) * stride;
        const x = Math.max(0, cx - bw / 2);
        const y = Math.max(0, cy - bh / 2);
        dets.push({
          score: sc,
          x: Math.max(0, Math.min(1, x / iw)),
          y: Math.max(0, Math.min(1, y / ih)),
          w: Math.max(0.005, Math.min(1, bw / iw)),
          h: Math.max(0.005, Math.min(1, bh / ih)),
          re: { x: ((c + kps[i * 10]) * stride) / iw, y: ((r + kps[i * 10 + 1]) * stride) / ih },
          le: { x: ((c + kps[i * 10 + 2]) * stride) / iw, y: ((r + kps[i * 10 + 3]) * stride) / ih },
          nose: { x: ((c + kps[i * 10 + 4]) * stride) / iw, y: ((r + kps[i * 10 + 5]) * stride) / ih },
          rm: { x: ((c + kps[i * 10 + 6]) * stride) / iw, y: ((r + kps[i * 10 + 7]) * stride) / ih },
          lm: { x: ((c + kps[i * 10 + 8]) * stride) / iw, y: ((r + kps[i * 10 + 9]) * stride) / ih },
        });
      }
    }
  }
  return nmsBoxes(dets);
}

async function detectFaces(srcBuf, sharpLib, scoreThresh = 0.60) {
  const session = await getYunetSession();
  if (!session || !sharpLib) return [];
  const { data, info } = await sharpLib(srcBuf)
    .rotate()
    .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return runYunetOnRgb640(data, info.width, info.height, scoreThresh);
}

async function detectFacesFromRawRgb(rgb8, w, h, sharpLib, scoreThresh = 0.55) {
  const session = await getYunetSession();
  if (!session || !sharpLib || !rgb8 || !w || !h) return [];
  const { data, info } = await sharpLib(rgb8, { raw: { width: w, height: h, channels: 3 } })
    .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const iw = info.width, ih = info.height;
  const padW = 640, padH = 640, plane = padW * padH;
  const input = new Float32Array(3 * plane);
  for (let y = 0; y < ih; y++) {
    for (let x = 0; x < iw; x++) {
      const s = (y * iw + x) * 3;
      const d = y * padW + x;
      input[d] = data[s + 2];             // B
      input[plane + d] = data[s + 1];     // G
      input[2 * plane + d] = data[s];     // R
    }
  }
  const tensor = new ortLib.Tensor('float32', input, [1, 3, padH, padW]);
  const out = await session.run({ [session.inputNames[0]]: tensor });

  const dets = [];
  for (const stride of [8, 16, 32]) {
    const cls = out[`cls_${stride}`].data;
    const obj = out[`obj_${stride}`].data;
    const bbox = out[`bbox_${stride}`].data;
    const kps = out[`kps_${stride}`].data;
    const cols = Math.floor(padW / stride);
    const rows = Math.floor(padH / stride);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const sc = Math.sqrt(Math.max(0, Math.min(1, cls[i])) * Math.max(0, Math.min(1, obj[i])));
        if (sc < scoreThresh) continue;
        const cx = (c + bbox[i * 4]) * stride;
        const cy = (r + bbox[i * 4 + 1]) * stride;
        const bw = Math.exp(bbox[i * 4 + 2]) * stride;
        const bh = Math.exp(bbox[i * 4 + 3]) * stride;
        const x = Math.max(0, cx - bw / 2);
        const y = Math.max(0, cy - bh / 2);
        dets.push({
          score: sc,
          x: Math.max(0, Math.min(1, x / iw)),
          y: Math.max(0, Math.min(1, y / ih)),
          w: Math.max(0.005, Math.min(1, bw / iw)),
          h: Math.max(0.005, Math.min(1, bh / ih)),
          re: { x: ((c + kps[i * 10]) * stride) / iw, y: ((r + kps[i * 10 + 1]) * stride) / ih },
          le: { x: ((c + kps[i * 10 + 2]) * stride) / iw, y: ((r + kps[i * 10 + 3]) * stride) / ih },
          nose: { x: ((c + kps[i * 10 + 4]) * stride) / iw, y: ((r + kps[i * 10 + 5]) * stride) / ih },
          rm: { x: ((c + kps[i * 10 + 6]) * stride) / iw, y: ((r + kps[i * 10 + 7]) * stride) / ih },
          lm: { x: ((c + kps[i * 10 + 8]) * stride) / iw, y: ((r + kps[i * 10 + 9]) * stride) / ih },
        });
      }
    }
  }
  return nmsBoxes(dets);
}

// 复用 measureGrayPatch 临时 Float32 缓冲区，避免每张图重复分配 280+ 个大数组触发 GC 抖动
let _patchScratchCap = 0;
let _patchSm = null;
let _patchGx = null;
let _patchGy = null;
let _patchMag = null;
function ensurePatchScratch(n) {
  if (n > _patchScratchCap) {
    _patchScratchCap = n;
    _patchSm = new Float32Array(n);
    _patchGx = new Float32Array(n);
    _patchGy = new Float32Array(n);
    _patchMag = new Float32Array(n);
  }
}

/**
 * 通用灰度块边缘宽度测量（支持全图块 step=2 与眼带高密采样 step=1）
 */
function measureGrayPatch(gray, w, h, opts = {}) {
  const step = opts.step || 2;
  const border = opts.border || 14;
  const pct = opts.pct || 0.25;
  const axisRatio = opts.axisRatio || 1.7;
  const minAxisCnt = opts.minAxisCnt || 8;

  const n = w * h;
  ensurePatchScratch(n);
  const sm = _patchSm;
  for (let y = 1; y < h - 1; y++) {
    const r0 = (y - 1) * w, r1 = y * w, r2 = (y + 1) * w;
    for (let x = 1; x < w - 1; x++) {
      sm[r1 + x] = (
        gray[r0 + x - 1] + 2 * gray[r0 + x] + gray[r0 + x + 1] +
        2 * gray[r1 + x - 1] + 4 * gray[r1 + x] + 2 * gray[r1 + x + 1] +
        gray[r2 + x - 1] + 2 * gray[r2 + x] + gray[r2 + x + 1]
      ) * 0.0625;
    }
  }

  let nSum = 0, nCnt = 0;
  let lapSum = 0, lapSqSum = 0, lapCnt = 0;
  let minL = 255, maxL = 0;
  for (let y = 2; y < h - 2; y += 2) {
    const r0 = (y - 1) * w, r1 = y * w, r2 = (y + 1) * w;
    for (let x = 2; x < w - 2; x += 2) {
      const lap = 4 * gray[r1 + x] - gray[r1 + x - 1] - gray[r1 + x + 1] - gray[r0 + x] - gray[r2 + x];
      lapSum += lap;
      lapSqSum += lap * lap;
      lapCnt++;
      const lum = sm[r1 + x];
      if (lum < minL) minL = lum;
      if (lum > maxL) maxL = lum;
      if (lum < 8 || lum > 248) continue;
      nSum += Math.abs(
        gray[r0 + x - 1] - 2 * gray[r0 + x] + gray[r0 + x + 1] -
        2 * gray[r1 + x - 1] + 4 * gray[r1 + x] - 2 * gray[r1 + x + 1] +
        gray[r2 + x - 1] - 2 * gray[r2 + x] + gray[r2 + x + 1]
      );
      nCnt++;
    }
  }
  const noiseSigma = (nCnt > 16 ? nSum / nCnt : 0) * 0.2089;
  const lapMean = lapCnt > 0 ? lapSum / lapCnt : 0;
  const lapVar = lapCnt > 0 ? Math.max(0, lapSqSum / lapCnt - lapMean * lapMean) : 0;
  const darkFactor = Math.min(1, Math.max(15, maxL - minL) / 120);

  const gxArr = _patchGx;
  const gyArr = _patchGy;
  const mag = _patchMag;
  for (let y = 2; y < h - 2; y++) {
    const r0 = (y - 1) * w, r1 = y * w, r2 = (y + 1) * w;
    for (let x = 2; x < w - 2; x++) {
      const idx = r1 + x;
      const gx = (-sm[r0 + x - 1] + sm[r0 + x + 1] - 2 * sm[r1 + x - 1] + 2 * sm[r1 + x + 1] - sm[r2 + x - 1] + sm[r2 + x + 1]) * 0.25;
      const gy = (-sm[r0 + x - 1] - 2 * sm[r0 + x] - sm[r0 + x + 1] + sm[r2 + x - 1] + 2 * sm[r2 + x] + sm[r2 + x + 1]) * 0.25;
      gxArr[idx] = gx;
      gyArr[idx] = gy;
      mag[idx] = Math.hypot(gx, gy);
    }
  }

  const sampleSm = (fx, fy) => {
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    if (x0 < 0 || y0 < 0 || x0 >= w - 1 || y0 >= h - 1) return -1;
    const dx = fx - x0, dy = fy - y0;
    const i00 = y0 * w + x0;
    return (sm[i00] * (1 - dx) + sm[i00 + 1] * dx) * (1 - dy) +
           (sm[i00 + w] * (1 - dx) + sm[i00 + w + 1] * dx) * dy;
  };

  const widths = [], wx = [], wy = [];
  const cVals = [];
  const gate = Math.max(4.5 * darkFactor + 1.8, noiseSigma * 4.0);
  const minC = Math.max(18 * darkFactor + 8, noiseSigma * 8.5);

  for (let y = border; y < h - border; y += step) {
    for (let x = border; x < w - border; x += step) {
      const idx = y * w + x;
      const m = mag[idx];
      if (m < gate) continue;
      const gx = gxArr[idx], gy = gyArr[idx];
      const ux = gx / m, uy = gy / m;
      const m1 = mag[Math.round(y + uy) * w + Math.round(x + ux)];
      const m2 = mag[Math.round(y - uy) * w + Math.round(x - ux)];
      if (m < m1 || m < m2) continue;

      // 切线方向连续性校验：真实物体边缘是连续的线，高 ISO 机内降噪+锐化产生的 1~2px 虫状噪点颗粒
      // 沿垂直于梯度的切线方向会立刻断开或反向，借此过滤虚化背景上的伪锐利噪点
      const tx = -uy, ty = ux;
      const cohMin = Math.max(gate * 0.72, m * 0.45);
      const p1Idx = Math.round(y + ty) * w + Math.round(x + tx);
      const n1Idx = Math.round(y - ty) * w + Math.round(x - tx);
      const p1Ok = (gxArr[p1Idx] * ux + gyArr[p1Idx] * uy) >= cohMin;
      const n1Ok = (gxArr[n1Idx] * ux + gyArr[n1Idx] * uy) >= cohMin;
      if (!(p1Ok && n1Ok)) {
        const p2Idx = Math.round(y + ty * 2) * w + Math.round(x + tx * 2);
        const n2Idx = Math.round(y - ty * 2) * w + Math.round(x - tx * 2);
        const p2Ok = p1Ok && (gxArr[p2Idx] * ux + gyArr[p2Idx] * uy) >= cohMin;
        const n2Ok = n1Ok && (gxArr[n2Idx] * ux + gyArr[n2Idx] * uy) >= cohMin;
        if (!p2Ok && !n2Ok) continue;
      }

      let prev = sm[idx];
      for (let s = 1; s <= 18; s++) {
        const v = sampleSm(x + ux * s, y + uy * s);
        if (v < 0 || v <= prev + 0.25) break;
        prev = v;
      }
      const hi = prev;
      prev = sm[idx];
      for (let s = 1; s <= 18; s++) {
        const v = sampleSm(x - ux * s, y - uy * s);
        if (v < 0 || v >= prev - 0.25) break;
        prev = v;
      }
      const lo = prev;
      const C = hi - lo;
      if (C < minC) continue;

      const ew = C / m;
      const cw = C * C;
      widths.push([ew, cw]);
      cVals.push(C);
      const agx = Math.abs(gx), agy = Math.abs(gy);
      if (agx > agy * axisRatio) wx.push([ew, cw]);
      else if (agy > agx * axisRatio) wy.push([ew, cw]);
    }
  }

  if (widths.length < 12) return null;
  cVals.sort((a, b) => a - b);
  const p90C = cVals[Math.floor(cVals.length * 0.90)];

  // 按反差平方 C^2 加权取分位数：单条边缘仍保持 ew = C/m 对比度无关，
  // 但可彻底防止大量低反差机内降噪+锐化噪点颗粒（C≈15~25）抢占真实大反差糊边（C≈80~180）的 p25
  const weightedPct = (arr, q) => {
    arr.sort((a, b) => a[0] - b[0]);
    let tot = 0;
    for (let i = 0; i < arr.length; i++) tot += arr[i][1];
    const target = tot * q;
    let acc = 0;
    for (let i = 0; i < arr.length; i++) {
      acc += arr[i][1];
      if (acc >= target) return arr[i][0];
    }
    return arr[arr.length - 1][0];
  };

  const p25 = weightedPct(widths, pct);
  // 若整块几乎全是低反差微弱波纹（p90C < 34）却测出极窄宽度，说明是纯虚化背景上的机内锐化噪点，直接跳过
  if (darkFactor >= 0.45 && p90C < 34 && p25 < 1.70) return null;
  const p25X = wx.length >= minAxisCnt ? weightedPct(wx, pct) : 0;
  const p25Y = wy.length >= minAxisCnt ? weightedPct(wy, pct) : 0;
  return { cnt: widths.length, p25, p25X, p25Y, p90C, noiseSigma, lapVar };
}

function measureEyeBand(gray, W, H, face) {
  const rex = face.re.x * W, rey = face.re.y * H;
  const lex = face.le.x * W, ley = face.le.y * H;
  const fw = face.w * W;
  const eyeDist = Math.max(fw * 0.35, Math.hypot(lex - rex, ley - rey));
  const cx = (rex + lex) * 0.5;
  const cy = (rey + ley) * 0.5;
  // 紧贴双眼的窄条区域（宽 = 2.0 × 眼距，高 = 0.78 × 眼距），排除额头大面积纵向刘海干扰
  let bw = Math.max(88, Math.min(560, Math.round(eyeDist * 2.0)));
  let bh = Math.max(64, Math.min(260, Math.round(eyeDist * 0.78)));
  let bx = Math.max(0, Math.min(W - bw, Math.round(cx - bw / 2)));
  let by = Math.max(0, Math.min(H - bh, Math.round(cy - bh * 0.45)));
  bw = Math.min(bw, W - bx);
  bh = Math.min(bh, H - by);
  if (bw < 32 || bh < 32) return null;

  const patch = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    patch.set(gray.subarray((by + y) * W + bx, (by + y) * W + bx + bw), y * bw);
  }
  const m = measureGrayPatch(patch, bw, bh, { step: 1, border: 6, pct: 0.15, axisRatio: 1.4, minAxisCnt: 6 });
  if (!m) return null;
  const px = m.p25X || m.p25;
  const py = m.p25Y || m.p25;
  // 各向同性眼部锐度：横纵均值，纵向刘海无法掩盖纵向拖影（如 _MG_0254 的 7.26px 竖拖影）
  const iso = 0.5 * px + 0.5 * py;
  // 提高高分段区分度，便于连拍不放大直接挑出最锐眼部
  const score = Math.round(Math.max(1, Math.min(99, 100 / (1 + Math.exp((iso - 2.45) * 2.15)))));
  const worst = Math.max(px, py), best = Math.min(px, py);
  let motionSuspected = false, motionDir = '';
  if (worst >= 4.2 && worst / Math.max(0.8, best) >= 1.75) {
    motionSuspected = true;
    motionDir = px > py ? '横向' : '纵向';
  }
  return {
    score,
    grade: score >= 65 ? '清晰' : (score >= 42 ? '一般' : '疑似糊片'),
    iso: Math.round(iso * 100) / 100,
    px: Math.round(px * 100) / 100,
    py: Math.round(py * 100) / 100,
    box: {
      x: Math.round((bx / W) * 10000) / 10000,
      y: Math.round((by / H) * 10000) / 10000,
      w: Math.round((bw / W) * 10000) / 10000,
      h: Math.round((bh / H) * 10000) / 10000,
    },
    lapVar: Math.round(m.lapVar * 10) / 10,
    noiseSigma: Math.round(m.noiseSigma * 10) / 10,
    motionSuspected,
    motionDir,
  };
}

/**
 * 测量机身 EXIF 对焦点（MakerNote）附近的 1:1 局部锐度
 */
function measureAfPoint(gray, W, H, af) {
  if (!af || !(af.x > 0 && af.x < 1 && af.y > 0 && af.y < 1)) return null;
  const cx = af.x * W;
  const cy = af.y * H;
  const boxW = (af.w || 0.06) * W;
  const boxH = (af.h || 0.06) * H;
  let bw = Math.max(140, Math.min(420, Math.round(boxW * 1.35)));
  let bh = Math.max(140, Math.min(420, Math.round(boxH * 1.35)));
  let bx = Math.max(0, Math.min(W - bw, Math.round(cx - bw / 2)));
  let by = Math.max(0, Math.min(H - bh, Math.round(cy - bh / 2)));
  bw = Math.min(bw, W - bx);
  bh = Math.min(bh, H - by);
  if (bw < 48 || bh < 48) return null;

  const patch = new Uint8Array(bw * bh);
  let darkCnt = 0, litCnt = 0, blownCnt = 0;
  for (let y = 0; y < bh; y++) {
    const srcOff = (by + y) * W + bx;
    for (let x = 0; x < bw; x++) {
      const v = gray[srcOff + x];
      patch[y * bw + x] = v;
      if (v < 18) darkCnt++;
      else {
        litCnt++;
        if (v >= 160) blownCnt++;
      }
    }
  }
  const totalPx = bw * bh;
  const box = {
    x: Math.round((bx / W) * 10000) / 10000,
    y: Math.round((by / H) * 10000) / 10000,
    w: Math.round((bw / W) * 10000) / 10000,
    h: Math.round((bh / H) * 10000) / 10000,
  };
  // 夜景过曝灯牌/发光钟盘保护：若对焦区绝大部分死黑且亮部集中为高光发光体（含红/橙色单通道过曝），
  // 测得的只是发光光晕而非真实对焦面，回退到下层避免误杀
  const darkRatio = darkCnt / totalPx;
  if (darkRatio >= 0.65 && litCnt > 0 && blownCnt / litCnt >= 0.25) {
    return { skipped: '夜景高光光晕回退', box, darkRatio };
  }
  const m = measureGrayPatch(patch, bw, bh, { step: 1, border: 8, pct: 0.20, axisRatio: 1.5, minAxisCnt: 6 });
  if (!m) return { skipped: '对焦区无有效边缘回退', box, darkRatio };
  const px = m.p25X || m.p25;
  const py = m.p25Y || m.p25;
  const iso = 0.5 * px + 0.5 * py;
  // AF 模式为单块各向同性测锐（无全图 72 选 3 红利），使用匹配单块分布的评分曲线
  const score = afWidthToScore(iso);
  const worst = Math.max(px, py), best = Math.min(px, py);
  let motionSuspected = false, motionDir = '';
  if (worst >= 3.8 && worst / Math.max(0.8, best) >= 1.75) {
    motionSuspected = true;
    motionDir = px > py ? '横向' : '纵向';
  }
  return {
    score,
    grade: score >= 65 ? '清晰' : (score >= 42 ? '一般' : '疑似糊片'),
    iso: Math.round(iso * 100) / 100,
    px: Math.round(px * 100) / 100,
    py: Math.round(py * 100) / 100,
    box,
    darkRatio,
    lapVar: Math.round(m.lapVar * 10) / 10,
    noiseSigma: Math.round(m.noiseSigma * 10) / 10,
    motionSuspected,
    motionDir,
  };
}

/**
 * 轻量视觉显著性热点检测（直接复用已解码的 640px RGB 内存缓冲，步长 2 下采样，耗时 <2ms）：
 *   用 max(R,G,B) 通道梯度 × 色彩饱和度加成，专门捕捉夜景红/蓝发光招牌、
 *   大留白构图中的孤立高反差人造文字/标志等“人眼第一眼会被吸引的区域”。
 *   常规满屏纹理照片 prominence 通常 2~4，绝不误触发；孤立显著体可达 10~60+。
 */
function detectSalientHotspotFromRgb(rgb, iw, ih) {
  if (!rgb || iw < 32 || ih < 32) return null;
  const step = Math.max(iw, ih) > 360 ? 2 : 1;
  const sw = Math.floor(iw / step);
  const sh = Math.floor(ih / step);
  if (sw < 24 || sh < 24) return null;

  const n = sw * sh;
  const maxCh = new Uint8Array(n);
  const satCh = new Uint8Array(n);
  for (let y = 0; y < sh; y++) {
    const syOff = (y * step) * iw;
    const dstOff = y * sw;
    for (let x = 0; x < sw; x++) {
      const p = (syOff + x * step) * 3;
      const r = rgb[p], g = rgb[p + 1], b = rgb[p + 2];
      const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      maxCh[dstOff + x] = mx;
      satCh[dstOff + x] = mx - mn;
    }
  }

  const cols = sw >= sh ? 24 : 16;
  const rows = sw >= sh ? 16 : 24;
  const cellE = new Float64Array(cols * rows);
  for (let y = 1; y < sh - 1; y++) {
    const r = Math.min(rows - 1, Math.floor((y / sh) * rows));
    const rowOff = y * sw;
    for (let x = 1; x < sw - 1; x++) {
      const idx = rowOff + x;
      const g = Math.abs(maxCh[idx + 1] - maxCh[idx - 1]) + Math.abs(maxCh[idx + sw] - maxCh[idx - sw]);
      if (g < 14) continue;
      const c = Math.min(cols - 1, Math.floor((x / sw) * cols));
      cellE[r * cols + c] += g * (1 + satCh[idx] / 120);
    }
  }

  let sumAll = 0;
  for (let i = 0; i < cellE.length; i++) sumAll += cellE[i];
  const meanCell = sumAll / cellE.length;
  if (meanCell <= 0.1) return null;

  let bestWin = 0, bestR = 0, bestC = 0;
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const e = cellE[r * cols + c] + cellE[r * cols + c + 1] +
                cellE[(r + 1) * cols + c] + cellE[(r + 1) * cols + c + 1];
      if (e > bestWin) { bestWin = e; bestR = r; bestC = c; }
    }
  }
  const prominence = (bestWin / 4) / (meanCell + 1);
  if (prominence < 8.5) return null;

  let wx = 0, wy = 0, wSum = 0;
  for (let dr = 0; dr <= 1; dr++) {
    for (let dc = 0; dc <= 1; dc++) {
      const e = cellE[(bestR + dr) * cols + (bestC + dc)];
      wx += ((bestC + dc + 0.5) / cols) * e;
      wy += ((bestR + dr + 0.5) / rows) * e;
      wSum += e;
    }
  }
  return {
    x: wx / wSum,
    y: wy / wSum,
    w: 2 / cols,
    h: 2 / rows,
    prominence: Math.round(prominence * 10) / 10,
  };
}

/**
 * 对视觉显著性热点区域进行 1:1 局部测锐：
 *   只裁剪该局部小块的 RGB 像素并取 max(R,G,B) 通道（防止纯红/纯蓝灯牌在灰度下反差打 2 折），
 *   再用现有对比度无关边缘宽度公式测锐（反差再大拍糊了照样低分）。
 */
async function measureSalientHotspot(srcBuf, sharpLib, W, H, hot) {
  if (!hot || !sharpLib) return null;
  const bw = Math.min(400, Math.max(200, Math.round(hot.w * W * 1.15)));
  const bh = Math.min(320, Math.max(160, Math.round(hot.h * H * 1.15)));
  const bx = Math.max(0, Math.min(W - bw, Math.round(hot.x * W - bw * 0.5)));
  const by = Math.max(0, Math.min(H - bh, Math.round(hot.y * H - bh * 0.5)));
  if (bw < 64 || bh < 64) return null;

  const { data: rgb, info } = await sharpLib(srcBuf)
    .rotate()
    .extract({ left: bx, top: by, width: bw, height: bh })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const ch = info.channels || 3;
  const maxPatch = new Uint8Array(bw * bh);
  for (let i = 0, p = 0; i < bw * bh; i++, p += ch) {
    const r = rgb[p], g = rgb[p + 1], b = rgb[p + 2];
    maxPatch[i] = r > g ? (r > b ? r : b) : (g > b ? g : b);
  }
  const m = measureGrayPatch(maxPatch, bw, bh, { step: 1, border: 8, pct: 0.20, axisRatio: 1.5, minAxisCnt: 6 });
  if (!m) return null;
  const px = m.p25X || m.p25;
  const py = m.p25Y || m.p25;
  const iso = 0.5 * px + 0.5 * py;
  const score = afWidthToScore(iso);
  const worst = Math.max(px, py), best = Math.min(px, py);
  let motionSuspected = false, motionDir = '';
  if (worst >= 3.8 && worst / Math.max(0.8, best) >= 1.75) {
    motionSuspected = true;
    motionDir = px > py ? '横向' : '纵向';
  }
  return {
    score,
    grade: score >= 65 ? '清晰' : (score >= 42 ? '一般' : '疑似糊片'),
    iso: Math.round(iso * 100) / 100,
    px: Math.round(px * 100) / 100,
    py: Math.round(py * 100) / 100,
    prominence: hot.prominence,
    box: {
      x: Math.round((bx / W) * 10000) / 10000,
      y: Math.round((by / H) * 10000) / 10000,
      w: Math.round((bw / W) * 10000) / 10000,
      h: Math.round((bh / H) * 10000) / 10000,
    },
    noiseSigma: Math.round(m.noiseSigma * 10) / 10,
    motionSuspected,
    motionDir,
  };
}

function widthToScore(ew) {
  return Math.round(Math.max(1, Math.min(99, 100 / (1 + Math.exp((ew - 1.88) * 4.0)))));
}

function afWidthToScore(iso) {
  return Math.round(Math.max(1, Math.min(99, 100 / (1 + Math.exp((iso - 2.35) * 2.35)))));
}

/**
 * 独立整图 1:1 拉普拉斯方差（完全脱离人脸/对焦点/分块选区管线，作为独立第二参照系）
 */
function computeGlobalLapVar(gray, W, H) {
  let s = 0, s2 = 0, c = 0;
  for (let y = 1; y < H - 1; y += 2) {
    const r0 = (y - 1) * W, r1 = y * W, r2 = (y + 1) * W;
    for (let x = 1; x < W - 1; x += 2) {
      const l = 4 * gray[r1 + x] - gray[r1 + x - 1] - gray[r1 + x + 1] - gray[r0 + x] - gray[r2 + x];
      s += l;
      s2 += l * l;
      c++;
    }
  }
  if (!c) return 0;
  const m = s / c;
  return Math.round(Math.max(0, s2 / c - m * m) * 10) / 10;
}

/**
 * 快速评估单个 1:1 窗口的局部拉普拉斯能量与亮度极差（步长 6，极低开销）
 * 返回 0 表示空白/纯虚化块（用途 A 秒跳）
 */
function quickPatchEnergy(data, W, H, x0, y0, pw, ph) {
  let minV = 255, maxV = 0;
  let lapSum = 0, cnt = 0;
  const yEnd = y0 + ph - 4;
  const xEnd = x0 + pw - 4;
  for (let y = y0 + 4; y < yEnd; y += 6) {
    const r0 = (y - 1) * W, r1 = y * W, r2 = (y + 1) * W;
    for (let x = x0 + 4; x < xEnd; x += 6) {
      const v = data[r1 + x];
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
      const l = 4 * v - data[r1 + x - 1] - data[r1 + x + 1] - data[r0 + x] - data[r2 + x];
      lapSum += l < 0 ? -l : l;
      cnt++;
    }
  }
  if (maxV - minV < 14) return 0;
  const meanLap = cnt > 0 ? lapSum / cnt : 0;
  return meanLap >= 1.1 ? meanLap : 0;
}

/**
 * 用途 B：在所属网格单元内自动微调采样框位置（探测正中 + 四象限共 5 个候选点），
 * 吸附到格内纹理细节最强的局部区域；若全格皆空白/纯虚化则返回 null（用途 A 秒跳）
 */
function findBestSubPatch(data, W, H, cellX0, cellY0, cellW, cellH, pw, ph) {
  const cx = cellX0 + cellW * 0.5;
  const cy = cellY0 + cellH * 0.5;
  const maxDx = Math.max(0, (cellW - pw) * 0.45);
  const maxDy = Math.max(0, (cellH - ph) * 0.45);
  const candidates = [[cx, cy]];
  if (maxDx >= 16 || maxDy >= 16) {
    candidates.push(
      [cx - maxDx, cy - maxDy],
      [cx + maxDx, cy - maxDy],
      [cx - maxDx, cy + maxDy],
      [cx + maxDx, cy + maxDy]
    );
  }
  let bestE = 0, bestX0 = -1, bestY0 = -1;
  for (let i = 0; i < candidates.length; i++) {
    const x0 = Math.max(0, Math.min(W - pw, Math.round(candidates[i][0] - pw * 0.5)));
    const y0 = Math.max(0, Math.min(H - ph, Math.round(candidates[i][1] - ph * 0.5)));
    const e = quickPatchEnergy(data, W, H, x0, y0, pw, ph);
    // 给正中心一点点偏好（+8%），纹理差不多时优先稳在中心不乱跳
    const weightedE = i === 0 ? e * 1.08 : e;
    if (weightedE > bestE) {
      bestE = weightedE;
      bestX0 = x0;
      bestY0 = y0;
    }
  }
  if (bestE <= 0 || bestX0 < 0) return null;
  return { x0: bestX0, y0: bestY0 };
}

/**
 * 极轻量背景抽查（4×3 = 12 块，耗时 ~15–25ms）：
 *   仅在人脸/对焦点/显著主体得分 < 58（偏虚）时按需调用，用于判断是否「疑似跑焦」或「全局手抖」，
 *   避免清晰人像/AF 照片白白消耗 250–350ms 跑满 72 块全图网格。
 */
function quickCheckBackground(data, W, H) {
  const isLand = W >= H;
  const cols = isLand ? 4 : 3;
  const rows = isLand ? 3 : 4;
  const pw = Math.min(160, Math.max(48, Math.floor(W / cols)));
  const ph = Math.min(160, Math.max(48, Math.floor(H / rows)));
  const patch = new Uint8Array(pw * ph);
  const tiles = [];
  const centerTiles = [];

  for (let r = 0; r < rows; r++) {
    const ny = (r + 0.5) / rows;
    for (let c = 0; c < cols; c++) {
      const nx = (c + 0.5) / cols;
      const x0 = Math.max(0, Math.min(W - pw, Math.floor(nx * W - pw * 0.5)));
      const y0 = Math.max(0, Math.min(H - ph, Math.floor(ny * H - ph * 0.5)));
      if (quickPatchEnergy(data, W, H, x0, y0, pw, ph) <= 0) continue;
      for (let y = 0; y < ph; y++) {
        patch.set(data.subarray((y0 + y) * W + x0, (y0 + y) * W + x0 + pw), y * pw);
      }
      const m = measureGrayPatch(patch, pw, ph);
      if (m) {
        const item = { nx, ny, ...m };
        tiles.push(item);
        if (Math.abs(nx - 0.5) <= 0.36 && Math.abs(ny - 0.5) <= 0.36) centerTiles.push(item);
      }
    }
  }
  if (!tiles.length) return { bgScore: 1, centerScore: 1, motionSuspected: false, motionDir: '' };
  tiles.sort((a, b) => a.p25 - b.p25);
  const topW = tiles.length >= 2 ? (tiles[0].p25 * 0.6 + tiles[1].p25 * 0.4) : tiles[0].p25;
  let centerW = topW;
  if (centerTiles.length) {
    centerTiles.sort((a, b) => a.p25 - b.p25);
    centerW = centerTiles.length >= 2 ? (centerTiles[0].p25 * 0.6 + centerTiles[1].p25 * 0.4) : centerTiles[0].p25;
  }
  let sumX = 0, cntX = 0, sumY = 0, cntY = 0;
  for (let k = 0; k < Math.min(6, tiles.length); k++) {
    if (tiles[k].p25X) { sumX += tiles[k].p25X; cntX++; }
    if (tiles[k].p25Y) { sumY += tiles[k].p25Y; cntY++; }
  }
  let motionSuspected = false, motionDir = '';
  if (cntX && cntY) {
    const avgX = sumX / cntX, avgY = sumY / cntY;
    const worstAxis = Math.max(avgX, avgY), bestAxis = Math.min(avgX, avgY);
    const ratio = worstAxis / bestAxis, diff = worstAxis - bestAxis;
    if ((topW >= 1.48 && worstAxis >= 2.70 && ratio >= 1.45 && diff >= 0.85) || (worstAxis >= 3.50 && ratio >= 2.00)) {
      motionSuspected = true;
      motionDir = avgX > avgY ? '横向' : '纵向';
    }
  }
  return {
    bgScore: widthToScore(topW),
    centerScore: widthToScore(centerW),
    motionSuspected,
    motionDir,
  };
}

/**
 * 扫描整张 1:1 灰度缓冲（W × H）：
 *   1) 基础奇数网格（横图 9×7 / 竖图 7×9）+ 用途 B 格内自动微调寻路 + 用途 A 空白块秒跳；
 *   2) 正中心紧贴 3×3 致密九宫格阵列（步长 192px，无缝覆盖中心 576×576 像素，类似单反 9 点对焦）。
 */
function analyzeGrayBuffer(data, W, H, t0) {
  const isLand = W >= H;
  const cols = isLand ? 9 : 7;
  const rows = isLand ? 7 : 9;
  const pw = Math.min(192, Math.max(48, Math.floor(W / cols)));
  const ph = Math.min(192, Math.max(48, Math.floor(H / rows)));
  const tileWidths = new Array(cols * rows).fill(9.9);
  const gridCoords = new Array(cols * rows);
  const tiles = [];
  const centerTiles = [];
  const denseTilesRaw = [];
  const patch = new Uint8Array(pw * ph);
  let skippedFast = 0;

  const measureBox = (x0, y0) => {
    for (let y = 0; y < ph; y++) {
      const srcOff = (y0 + y) * W + x0;
      patch.set(data.subarray(srcOff, srcOff + pw), y * pw);
    }
    return measureGrayPatch(patch, pw, ph);
  };

  // 1) 基础奇数网格 + 用途 B（格内自动微调寻路）
  const cellW = W / cols;
  const cellH = H / rows;
  for (let r = 0; r < rows; r++) {
    const cellY0 = r * cellH;
    for (let c = 0; c < cols; c++) {
      const cellX0 = c * cellW;
      const idx = r * cols + c;
      const defNx = Math.round(((c + 0.5) / cols) * 10000) / 10000;
      const defNy = Math.round(((r + 0.5) / rows) * 10000) / 10000;
      const best = findBestSubPatch(data, W, H, cellX0, cellY0, cellW, cellH, pw, ph);
      if (!best) {
        skippedFast++;
        gridCoords[idx] = [defNx, defNy];
        continue;
      }
      const nx = (best.x0 + pw * 0.5) / W;
      const ny = (best.y0 + ph * 0.5) / H;
      gridCoords[idx] = [Math.round(nx * 10000) / 10000, Math.round(ny * 10000) / 10000];
      const m = measureBox(best.x0, best.y0);
      if (m) {
        tileWidths[idx] = Math.round(m.p25 * 100) / 100;
        const item = { kind: 'grid', id: idx, nx, ny, ...m };
        tiles.push(item);
        if (Math.abs(nx - 0.5) <= 0.36 && Math.abs(ny - 0.5) <= 0.36) {
          centerTiles.push(item);
        }
      }
    }
  }

  // 2) 中央紧贴 3×3 致密九宫格阵列（以正中心为基准，按像素步长紧贴铺满 3×3）
  const centerX = W * 0.5;
  const centerY = H * 0.5;
  let denseIdx = 0;
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      const cx = centerX + dc * pw;
      const cy = centerY + dr * ph;
      const x0 = Math.max(0, Math.min(W - pw, Math.round(cx - pw * 0.5)));
      const y0 = Math.max(0, Math.min(H - ph, Math.round(cy - ph * 0.5)));
      const nx = (x0 + pw * 0.5) / W;
      const ny = (y0 + ph * 0.5) / H;
      const e = quickPatchEnergy(data, W, H, x0, y0, pw, ph);
      let m = null;
      if (e <= 0) {
        skippedFast++;
      } else {
        m = measureBox(x0, y0);
      }
      const wRounded = m ? Math.round(m.p25 * 100) / 100 : 9.9;
      denseTilesRaw.push({
        nx: Math.round(nx * 10000) / 10000,
        ny: Math.round(ny * 10000) / 10000,
        w: wRounded,
        isTop: false,
      });
      if (m) {
        const item = { kind: 'dense', id: denseIdx, nx, ny, ...m };
        tiles.push(item);
        centerTiles.push(item);
      }
      denseIdx++;
    }
  }

  const pickTopW = (arr, minTileC = 0) => {
    const pool = minTileC > 0 ? arr.filter((a) => (a.p90C || 0) >= minTileC) : arr;
    const use = pool.length >= 3 ? pool : arr;
    if (!use.length) return { w: 9.9, noise: 0, lapVar: 0, picked: [], sorted: [] };
    use.sort((a, b) => a.p25 - b.p25);
    const weights = [0.45, 0.35, 0.20];
    let w = 0, wSum = 0, nSum = 0, lapSum = 0;
    const picked = [];
    const kMax = Math.min(3, use.length);
    for (let k = 0; k < kMax; k++) {
      w += use[k].p25 * weights[k];
      lapSum += (use[k].lapVar || 0) * weights[k];
      wSum += weights[k];
      nSum += use[k].noiseSigma;
      picked.push(use[k]);
    }
    return { w: w / wSum, noise: nSum / kMax, lapVar: lapSum / wSum, picked, sorted: use };
  };

  // 防止高 ISO 机内锐化暗部噪点块抢占 Top3：当画面存在明显高反差真实结构（frameMaxC>=70）时，
  // 剔除反差远低于主体结构的微弱暗部噪点块，只让真实结构块竞争 Top3；雾天/整体低反差图自动按比例放宽
  let frameMaxC = 0;
  for (let i = 0; i < tiles.length; i++) {
    if ((tiles[i].p90C || 0) > frameMaxC) frameMaxC = tiles[i].p90C;
  }
  const minTileC = frameMaxC >= 70 ? Math.min(52, frameMaxC * 0.36) : 0;

  const globalTop = pickTopW(tiles, minTileC);
  const centerTop = centerTiles.length >= 4 ? pickTopW(centerTiles, minTileC) : null;
  let bestW = centerTop ? (0.70 * centerTop.w + 0.30 * globalTop.w) : globalTop.w;
  const lapVarVal = centerTop ? (0.70 * centerTop.lapVar + 0.30 * globalTop.lapVar) : globalTop.lapVar;
  const noiseSum = centerTop ? centerTop.noise : globalTop.noise;
  const globalScore = widthToScore(globalTop.w);

  const topTileSet = new Set();
  for (const it of [...(centerTop ? centerTop.picked : []), ...globalTop.picked]) {
    if (it.kind === 'grid') topTileSet.add(it.id);
    else if (it.kind === 'dense' && denseTilesRaw[it.id]) denseTilesRaw[it.id].isTop = true;
  }
  const topTiles = Array.from(topTileSet);

  // 使用已按最锐排序后的有效结构块 Top8 检测方向性手抖，避免误取未排序的顶部边缘块
  const motionPool = globalTop.sorted.length ? globalTop.sorted : tiles;
  let sumX = 0, cntX = 0, sumY = 0, cntY = 0;
  for (let k = 0; k < Math.min(8, motionPool.length); k++) {
    if (motionPool[k].p25X) { sumX += motionPool[k].p25X; cntX++; }
    if (motionPool[k].p25Y) { sumY += motionPool[k].p25Y; cntY++; }
  }
  const avgX = cntX >= 3 ? sumX / cntX : 0;
  const avgY = cntY >= 3 ? sumY / cntY : 0;

  let motionSuspected = false, motionDir = '';
  let effectiveW = bestW;
  if (avgX && avgY) {
    const worstAxis = Math.max(avgX, avgY);
    const bestAxis = Math.min(avgX, avgY);
    const ratio = worstAxis / bestAxis;
    const diff = worstAxis - bestAxis;
    // 连续平滑方向性手抖惩罚（从 0 起步过渡，避免跨门槛断崖与建筑横/竖纹理误杀）
    if ((bestW >= 1.55 && worstAxis >= 2.95 && ratio >= 1.55 && diff >= 1.00) || (worstAxis >= 3.80 && ratio >= 2.10)) {
      motionSuspected = true;
      motionDir = avgX > avgY ? '横向' : '纵向';
      const rProg = Math.max(0, Math.min(1, (ratio - 1.50) / 0.85));
      const wProg = Math.max(0, Math.min(1, (worstAxis - 2.85) / 1.45));
      const severity = Math.min(1, rProg * 0.55 + wProg * 0.45);
      effectiveW = bestW + (worstAxis - bestW) * (0.68 * severity);
      const minFloorW = Math.round(effectiveW * 0.85 * 100) / 100;
      for (let i = 0; i < tileWidths.length; i++) {
        if (tileWidths[i] < minFloorW) tileWidths[i] = minFloorW;
      }
    }
  }

  const score = widthToScore(effectiveW);
  const grade = score >= 65 ? '清晰' : (score >= 42 ? '一般' : '疑似糊片');
  const sharpTiles = tileWidths.filter((w) => w <= 1.82).length + denseTilesRaw.filter((d) => d.w <= 1.82).length;
  const totalSamples = cols * rows + denseTilesRaw.length;
  const centerScore = centerTop ? widthToScore(centerTop.w) : score;
  const edgeBackFocus = !motionSuspected && centerTop && centerScore < 60 && globalScore >= 78 && (globalScore - centerScore) >= 22;

  return {
    dims: `${W}×${H}`,
    mode: 'frame',
    score,
    grade,
    bestW: Math.round(effectiveW * 100) / 100,
    lapVar: Math.round(lapVarVal * 10) / 10,
    noiseSigma: Math.round(noiseSum * 10) / 10,
    motionSuspected,
    motionDir,
    bgScore: globalScore,
    backFocus: !!edgeBackFocus,
    cols,
    rows,
    patchNormW: Math.round((pw / W) * 10000) / 10000,
    patchNormH: Math.round((ph / H) * 10000) / 10000,
    gridCoords,
    topTiles,
    denseTiles: denseTilesRaw,
    skippedFast,
    centerW: centerTop ? Math.round(centerTop.w * 100) / 100 : null,
    centerScore,
    globalW: Math.round(globalTop.w * 100) / 100,
    tileWidths,
    sharpTiles,
    totalTiles: totalSamples,
    src: '1:1 中心加密与全图',
    ms: Math.round(performance.now() - t0),
  };
}

async function readHeadBuffer(abs, maxBytes = 262144) {
  let fh;
  try {
    fh = await fsp.open(abs, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

function isAfInsideFace(af, face) {
  if (!af || !face) return null;
  const padX = Math.max(0.025, face.w * 0.18);
  const padY = Math.max(0.025, face.h * 0.18);
  return af.x >= face.x - padX && af.x <= face.x + face.w + padX &&
         af.y >= face.y - padY && af.y <= face.y + face.h + padY;
}

function createSharpnessService({ sharpLib, kindOf, extractEmbeddedJpeg }) {
  const cache = new Map();

  async function analyzeFile(abs) {
    if (!sharpLib) return null;
    const kind = kindOf(abs);
    if (kind === 'video' || kind === 'other') return null;

    let st;
    try { st = await fsp.stat(abs); } catch { return null; }
    const key = `${SHARP_ALGO_VER}|${abs}|${st.size}|${Math.round(st.mtimeMs)}`;
    if (cache.has(key)) {
      const hit = cache.get(key);
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }

    const t0 = performance.now();
    let srcBuf = null;
    let afPoint = null;
    if (kind === 'raw') {
      const [emb, head] = await Promise.all([
        extractEmbeddedJpeg(abs, 12 * 1024 * 1024),
        readHeadBuffer(abs, 262144),
      ]);
      srcBuf = emb;
      if (!srcBuf) return null;
      if (head) afPoint = extractAfPointFromBuffer(head);
      if (!afPoint) afPoint = extractAfPointFromBuffer(srcBuf);
    } else {
      srcBuf = await fsp.readFile(abs);
      afPoint = extractAfPointFromBuffer(srcBuf);
    }

    // 并行：1) 解码 1:1 灰度缓冲  2) 单次解码 640px RGB 后跑 YuNet（检出人脸则跳过显著性热点检测）
    const [grayRes, rgbSide] = await Promise.all([
      sharpLib(srcBuf).rotate().greyscale().raw().toBuffer({ resolveWithObject: true }),
      sharpLib(srcBuf)
        .rotate()
        .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true })
        .then(async (rgb640Res) => {
          const faces = await runYunetOnRgb640(rgb640Res.data, rgb640Res.info.width, rgb640Res.info.height).catch(() => []);
          const salientHot = faces.length
            ? null
            : detectSalientHotspotFromRgb(rgb640Res.data, rgb640Res.info.width, rgb640Res.info.height);
          return { salientHot, faces };
        })
        .catch(() => ({ salientHot: null, faces: [] })),
    ]);
    const salientHot = rgbSide.salientHot;
    const faces = rgbSide.faces;
    const tAfterDecode = performance.now();
    const decodeMs = Math.round(tAfterDecode - t0);

    const { data, info } = grayRes;
    const W = info.width, H = info.height;
    const dims = `${W}×${H}`;

    const tLap0 = performance.now();
    const globalLapVar = computeGlobalLapVar(data, W, H);
    const lapMs = Math.round(performance.now() - tLap0);

    const tSharp0 = performance.now();
    let result = null;
    let afFallbackMeta = null;

    // 第 1 优先级：人像眼部模式（命中即短路，跳过 72 块全图网格与显著性层；仅眼部偏虚时做 12 块轻量背景抽查）
    if (faces.length) {
      let bestFaceEval = null;
      let bestFaceObj = null;
      let facePickBy = 'area';

      if (afPoint) {
        // 多人脸且有 EXIF 对焦点：1) 优先选 AF 点直接落入的人脸；2) 否则选离 AF 点最近的人脸
        const faceDist = (f) => Math.hypot((f.x + f.w * 0.5) - afPoint.x, (f.y + f.h * 0.5) - afPoint.y);
        const inside = faces.filter((f) => isAfInsideFace(afPoint, f)).sort((a, b) => faceDist(a) - faceDist(b));
        for (const f of inside) {
          const ev = measureEyeBand(data, W, H, f);
          if (ev) {
            bestFaceEval = ev;
            bestFaceObj = f;
            facePickBy = 'af-hit';
            break;
          }
        }
        if (!bestFaceEval) {
          const byDist = faces.slice().sort((a, b) => faceDist(a) - faceDist(b));
          for (const f of byDist) {
            const ev = measureEyeBand(data, W, H, f);
            if (ev) {
              bestFaceEval = ev;
              bestFaceObj = f;
              facePickBy = 'af-nearest';
              break;
            }
          }
        }
      }

      if (!bestFaceEval) {
        // 无 AF 点时，按“面积 × 置信度”挑主体人脸（合影大小相近的最多前 3 张取最清晰的一张）
        faces.sort((a, b) => (b.w * b.h * b.score) - (a.w * a.h * a.score));
        const mainArea = faces[0].w * faces[0].h;
        const candidates = faces.filter((f, idx) => idx === 0 || (idx < 3 && f.w * f.h >= mainArea * 0.45));
        for (const f of candidates) {
          const ev = measureEyeBand(data, W, H, f);
          if (ev && (!bestFaceEval || ev.score > bestFaceEval.score)) {
            bestFaceEval = ev;
            bestFaceObj = f;
          }
        }
      }

      if (bestFaceEval && bestFaceObj) {
        const bgCheck = bestFaceEval.score < 58 ? quickCheckBackground(data, W, H) : null;
        const bgBest = bgCheck ? bgCheck.bgScore : null;
        const backFocus = !!(bgCheck && bestFaceEval.score < 58 && bgCheck.bgScore >= 68 && (bgCheck.bgScore - bestFaceEval.score) >= 20);
        const inheritMotion = !!(bgCheck && !bestFaceEval.motionSuspected && bestFaceEval.score < 55 && bgCheck.motionSuspected);
        const finalScore = inheritMotion ? Math.min(bestFaceEval.score, bgCheck.bgScore) : bestFaceEval.score;
        const finalGrade = finalScore >= 65 ? '清晰' : (finalScore >= 42 ? '一般' : '疑似糊片');
        const afOnFace = afPoint ? isAfInsideFace(afPoint, bestFaceObj) : null;
        const toBox = (f) => ({
          x: Math.round(f.x * 1000) / 1000,
          y: Math.round(f.y * 1000) / 1000,
          w: Math.round(f.w * 1000) / 1000,
          h: Math.round(f.h * 1000) / 1000,
        });
        result = {
          dims,
          mode: 'face',
          score: finalScore,
          grade: finalGrade,
          bestW: bestFaceEval.iso,
          lapVar: globalLapVar,
          noiseSigma: bestFaceEval.noiseSigma,
          motionSuspected: bestFaceEval.motionSuspected || inheritMotion,
          motionDir: bestFaceEval.motionSuspected ? bestFaceEval.motionDir : (inheritMotion ? bgCheck.motionDir : ''),
          bgScore: bgBest,
          centerScore: bgCheck ? bgCheck.centerScore : null,
          backFocus,
          faceCount: faces.length,
          facePickBy,
          faceBox: toBox(bestFaceObj),
          faceBoxes: faces.slice(0, 8).map(toBox),
          eyeBox: bestFaceEval.box,
          eyePx: bestFaceEval.px,
          eyePy: bestFaceEval.py,
          afPoint: afPoint || null,
          afOnFace,
          src: '1:1 人脸眼部',
        };
      }
    }

    // 第 2 优先级：机身对焦点模式（命中即短路，跳过 72 块全图网格；仅偏软时做 12 块轻量抽查）
    if (!result && afPoint) {
      const afEval = measureAfPoint(data, W, H, afPoint);
      const afFarFromSalient = salientHot && salientHot.prominence >= 12 &&
        Math.hypot(afPoint.x - salientHot.x, afPoint.y - salientHot.y) > 0.12;
      if (afEval && afEval.skipped) {
        afFallbackMeta = { afPoint, afPatchBox: afEval.box, afFallbackReason: afEval.skipped };
      } else if (afEval && afFarFromSalient && afEval.darkRatio >= 0.85) {
        afFallbackMeta = { afPoint, afPatchBox: afEval.box, afFallbackReason: '对焦区大面积死黑，转交显著主体' };
      } else if (afEval) {
        const bgCheck = afEval.score < 60 ? quickCheckBackground(data, W, H) : null;
        const bgBest = bgCheck ? bgCheck.bgScore : null;
        const backFocus = !!(bgCheck && afEval.score < 58 && bgCheck.bgScore >= 70 && (bgCheck.bgScore - afEval.score) >= 18);
        const inheritMotion = !!(bgCheck && !afEval.motionSuspected && afEval.score < 55 && bgCheck.motionSuspected);
        const finalScore = inheritMotion ? Math.min(afEval.score, bgCheck.bgScore) : afEval.score;
        const finalGrade = finalScore >= 65 ? '清晰' : (finalScore >= 42 ? '一般' : '疑似糊片');
        result = {
          dims,
          mode: 'af',
          score: finalScore,
          grade: finalGrade,
          bestW: afEval.iso,
          lapVar: globalLapVar,
          noiseSigma: afEval.noiseSigma,
          motionSuspected: afEval.motionSuspected || inheritMotion,
          motionDir: afEval.motionSuspected ? afEval.motionDir : (inheritMotion ? bgCheck.motionDir : ''),
          bgScore: bgBest,
          centerScore: bgCheck ? bgCheck.centerScore : null,
          backFocus,
          afPoint,
          afPatchBox: afEval.box,
          afPx: afEval.px,
          afPy: afEval.py,
          src: `1:1 对焦点 (${afPoint.brand})`,
        };
      }
    }

    // 第 3 优先级：视觉显著主体模式（命中即短路，跳过 72 块全图网格）
    if (!result && salientHot) {
      const salEval = await measureSalientHotspot(srcBuf, sharpLib, W, H, salientHot).catch(() => null);
      if (salEval) {
        const bgCheck = salEval.score < 58 ? quickCheckBackground(data, W, H) : null;
        const bgBest = bgCheck ? bgCheck.bgScore : null;
        const backFocus = !!(bgCheck && salEval.score < 58 && bgCheck.bgScore >= 70 && (bgCheck.bgScore - salEval.score) >= 18);
        const inheritMotion = !!(bgCheck && !salEval.motionSuspected && salEval.score < 55 && bgCheck.motionSuspected);
        const finalScore = inheritMotion ? Math.min(salEval.score, bgCheck.bgScore) : salEval.score;
        const finalGrade = finalScore >= 65 ? '清晰' : (finalScore >= 42 ? '一般' : '疑似糊片');
        result = {
          ...(afFallbackMeta || {}),
          dims,
          mode: 'salient',
          score: finalScore,
          grade: finalGrade,
          bestW: salEval.iso,
          lapVar: globalLapVar,
          noiseSigma: salEval.noiseSigma,
          motionSuspected: salEval.motionSuspected || inheritMotion,
          motionDir: salEval.motionSuspected ? salEval.motionDir : (inheritMotion ? bgCheck.motionDir : ''),
          bgScore: bgBest,
          centerScore: bgCheck ? bgCheck.centerScore : null,
          backFocus,
          salientBox: salEval.box,
          salientPx: salEval.px,
          salientPy: salEval.py,
          salientProminence: salEval.prominence,
          src: '1:1 显著主体',
        };
      }
    }

    // 第 4 优先级：全图自适应网格 + 中心 3×3 九宫格兜底（仅前 3 层均未命中时才运行）
    if (!result) {
      const frameRes = analyzeGrayBuffer(data, W, H, t0);
      frameRes.lapVar = globalLapVar;
      result = afFallbackMeta ? { ...frameRes, ...afFallbackMeta } : (afPoint ? { ...frameRes, afPoint } : frameRes);
    }

    const sharpMs = Math.round(performance.now() - tSharp0);
    result = {
      ...result,
      decodeMs,
      sharpMs,
      lapMs,
      ms: Math.round(performance.now() - t0),
    };

    cache.set(key, result);
    if (cache.size > SHARP_CACHE_MAX) cache.delete(cache.keys().next().value);
    return result;
  }

  function invalidateFile(abs) {
    for (const k of cache.keys()) {
      if (k.includes('|' + abs + '|')) cache.delete(k);
    }
  }

  return { analyzeFile, invalidateFile };
}

module.exports = { createSharpnessService, detectFaces, detectFacesFromRawRgb, analyzeGrayBuffer, measureGrayPatch, measureEyeBand, measureAfPoint };
