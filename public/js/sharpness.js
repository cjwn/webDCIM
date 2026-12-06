/**
 * 原生 1:1 像素级清晰度 / 糊片指数 & 真合焦峰值对焦
 *
 * 设计要点：
 *   1) 对比度无关边缘宽度（width = Contrast / Slope）：高反差但糊掉的黑框配白墙不会被误判清晰。
 *   2) 原生 1:1 采样：
 *      - 原图模式（自然边长 >= 3000px）：浏览器直接从已解码的 <img> 截取 8×6 个 224×224 原生 1:1 块计算（~35ms，零网络开销）。
 *      - 高清预览 2048 模式：高像素原图（如 A7R5 61MP）缩到 2048px 后轻中度失焦会被缩图抹平，
 *        因此异步请求 /api/sharpness 在服务端对原文件做完全相同的 1:1 原生块分析（带 LRU 缓存）。
 *   3) 峰值对焦（P）使用 8×6 真实 1:1 边缘宽度图作为空间硬门槛，失焦区域绝不乱亮绿点。
 */
'use strict';

const PEAK_MAP_DIM = 800;
const PEAK_LEVELS = [
  { key: 'strict', label: '严格', maxW: 1.48, floor: 0.22, pct: 0.015 },
  { key: 'normal', label: '标准', maxW: 1.82, floor: 0.16, pct: 0.030 },
  { key: 'loose',  label: '宽松', maxW: 2.05, floor: 0.11, pct: 0.050 },
];

let lbSharpEnabled = (() => {
  try {
    const v = localStorage.getItem('lbSharpOn');
    return v === null ? true : v === '1';
  } catch { return true; }
})();
let focusPeakOn = false;
let focusBoxOn = false;
let sharpDebugOn = false;
let focusPeakLevelIdx = (() => {
  try {
    const saved = localStorage.getItem('focusPeakLevel');
    const idx = PEAK_LEVELS.findIndex((x) => x.key === saved);
    if (idx >= 0) return idx;
  } catch {}
  return 1; // 默认：标准
})();

let lbSharpToken = 0;
let lbCurrentSharp = null;    // { score, grade, bestW, noiseSigma, motionSuspected, motionDir, cols, rows, tileWidths, sharpTiles, dims, src, ms }
let lbCurrentExif = null;
let lbCurrentPeakData = null; // { w, h, crispMap: Float32Array, maxCrisp: number }
let lbPatchCanvas = null;
let lbPeakOffscreen = null;
const lbSharpCache = new Map(); // rel -> sharpness meta (incl. 48-element tileWidths)

function lbHidePeakCanvas() {
  const pk = $('#lbPeakCanvas');
  if (pk) pk.classList.remove('show');
}
function lbResetSharpState() {
  lbSharpToken++;
  lbCurrentSharp = null;
  lbCurrentExif = null;
  lbCurrentPeakData = null;
  const pk = $('#lbPeakCanvas');
  if (pk) pk.remove();
}
function lbSyncPeakBox() {
  const pk = $('#lbPeakCanvas');
  if (!pk || !lbView) return;
  const rs = lbView.renderScale || 1;
  pk.style.transition = 'none';
  pk.style.width = (lbView.nw * rs) + 'px';
  pk.style.height = (lbView.nh * rs) + 'px';
}
function syncPeakUI() {
  const bMain = $('#btnFocusPeak');
  const bLv = $('#btnPeakLevel');
  const bBox = $('#btnFocusBox');
  const lv = PEAK_LEVELS[focusPeakLevelIdx] || PEAK_LEVELS[1];
  if (bMain) bMain.classList.toggle('active', focusPeakOn);
  if (bLv) {
    bLv.textContent = lv.label;
    bLv.classList.toggle('on', focusPeakOn);
  }
  if (bBox) {
    bBox.classList.toggle('active', focusBoxOn);
    bBox.setAttribute('aria-pressed', focusBoxOn ? 'true' : 'false');
  }
}
function syncSharpToggleUI() {
  const btn = $('#btnSharpToggle');
  if (!btn) return;
  btn.classList.toggle('active', lbSharpEnabled);
  btn.setAttribute('aria-pressed', lbSharpEnabled ? 'true' : 'false');
  btn.title = lbSharpEnabled ? '已开启清晰度分析（点击关闭以跳过计算）' : '点击开启清晰度分析';
}

function parseExifSlowShutter(exif) {
  if (!exif || !exif.focal || !exif.shutter) return null;
  const fm = String(exif.focal).match(/(\d+(?:\.\d+)?)/);
  if (!fm) return null;
  const focalMm = parseFloat(fm[1]);
  if (!Number.isFinite(focalMm) || focalMm <= 0) return null;
  const sStr = String(exif.shutter).trim();
  let sec = NaN;
  const frac = sStr.match(/^1\s*\/\s*(\d+(?:\.\d+)?)/);
  if (frac) {
    const denom = parseFloat(frac[1]);
    if (denom > 0) sec = 1 / denom;
  } else {
    const dec = sStr.match(/^(\d+(?:\.\d+)?)/);
    if (dec) sec = parseFloat(dec[1]);
  }
  if (!Number.isFinite(sec) || sec <= 0) return null;
  const safeSec = 1.25 / Math.max(24, focalMm);
  if (sec > safeSec) {
    return `快门偏慢 (${sStr} @ ${Math.round(focalMm)}mm)`;
  }
  return null;
}

function renderLbSharpUI() {
  syncSharpToggleUI();
  const el = $('#lbSharp');
  if (!el) return;
  if (!lbSharpEnabled) {
    el.style.color = 'var(--fg3)';
    el.textContent = '未开启';
    return;
  }
  const s = lbCurrentSharp;
  if (!s) return;
  const cls = s.score >= 65 ? 'good' : (s.score >= 42 ? 'mid' : 'bad');
  const isFace = s.mode === 'face';
  const isAf = s.mode === 'af';
  const isSalient = s.mode === 'salient';
  const notes = [];
  if (isFace && s.afPoint && s.afOnFace === false) {
    notes.push('对焦点未在面部');
  }
  if (isAf && s.score < 60 && Number.isFinite(s.centerScore) && s.centerScore >= 65 && (s.centerScore - s.score) >= 18) {
    notes.push(`对焦处偏软（中央 ${s.centerScore}）`);
  } else if (s.backFocus) {
    notes.push((isAf || isSalient) ? `疑似跑焦（全图 ${s.bgScore}）` : (isFace ? `疑似跑焦（背景 ${s.bgScore}）` : `主体偏虚（边缘 ${s.bgScore}）`));
  }
  if (s.motionSuspected) notes.push(`疑似${s.motionDir}手抖拖影`);
  if (s.score < 65) {
    const slow = parseExifSlowShutter(lbCurrentExif);
    if (slow) notes.push(slow);
  }
  const totalTiles = s.totalTiles || (s.cols && s.rows ? s.cols * s.rows : 48);
  const hasLap = Number.isFinite(s.lapVar);
  const lapText = hasLap ? (s.lapVar >= 100 ? String(Math.round(s.lapVar)) : s.lapVar.toFixed(1)) : '';
  const hasMs = Number.isFinite(s.ms);
  const msText = hasMs ? (s.ms >= 1000 ? `${(s.ms / 1000).toFixed(1)}s` : `${Math.round(s.ms)}ms`) : '';
  const lapTipPart = hasLap ? ` · 拉式方差 ${lapText}` : '';
  let tip;
  const bgPart = Number.isFinite(s.bgScore) ? ` · 背景最锐 ${s.bgScore} 分` : ' · 已跳过全图网格';
  if (isFace) {
    const afLine = s.afPoint
      ? `\n机身对焦点（${s.afPoint.brand}）：${s.afOnFace ? '已落在面部' : '未落在面部'}`
      : '';
    tip = `YuNet 人脸眼部 1:1 各向同性锐度（${s.dims || ''}）\n` +
      `眼带边缘宽 ${s.bestW}px（≤1.6 锐利 / ≥2.6 模糊）${bgPart}${afLine}\n` +
      `噪声估计 σ=${s.noiseSigma}${lapTipPart} · 耗时 ${s.ms}ms`;
  } else if (isAf) {
    tip = `机身对焦点 1:1 锐度（${s.afPoint ? s.afPoint.brand : 'AF'} · ${s.dims || ''}）\n` +
      `对焦区边缘宽 ${s.bestW}px（≤1.45 锐利 / ≥1.95 模糊）${bgPart}\n` +
      `噪声估计 σ=${s.noiseSigma}${lapTipPart} · 耗时 ${s.ms}ms`;
  } else if (isSalient) {
    tip = `视觉显著主体 1:1 锐度（RGB 最大通道 · 突出度 ${s.salientProminence || ''}× · ${s.dims || ''}）\n` +
      `显著区边缘宽 ${s.bestW}px（≤1.6 锐利 / ≥2.5 模糊）${bgPart}\n` +
      `噪声估计 σ=${s.noiseSigma}${lapTipPart} · 耗时 ${s.ms}ms`;
  } else {
    tip = `对比度无关边缘宽度（${s.src || '1:1'} · ${s.dims || ''}）\n` +
      `主体综合边缘宽 ${s.bestW}px（≤1.45 锐利 / ≥1.95 模糊）· 合焦区 ${s.sharpTiles}/${totalTiles} 块\n` +
      `噪声估计 σ=${s.noiseSigma}${lapTipPart} · 耗时 ${s.ms}ms`;
  }
  const badgePrefix = isFace ? '👤 ' : (isAf ? '⌖ ' : (isSalient ? '✦ ' : ''));
  const tipWithClick = tip + '\n\n点击可显示/隐藏采样区域与计算过程';
  const metaHtml = (hasLap ? `<span class="sharp-meta" title="整图 1:1 拉普拉斯方差（独立于人脸/对焦点选区，同构图连拍越大越锐）">L ${escHtml(lapText)}</span>` : '') +
    (hasMs ? `<span class="sharp-meta sharp-time" title="清晰度分析计算耗时">⏱ ${escHtml(msText)}</span>` : '');
  el.style.color = '';
  el.innerHTML = `<span class="sharp-row"><button type="button" class="sharp-badge ${cls}${sharpDebugOn ? ' debug-on' : ''}" id="btnSharpDebug" title="${escHtml(tipWithClick)}" aria-pressed="${sharpDebugOn ? 'true' : 'false'}">${badgePrefix}${s.score} · ${s.grade}</button>${metaHtml}</span>` +
    (notes.length ? `<span class="sharp-sub">${escHtml(notes.join(' · '))}</span>` : '');
  const dbgBtn = $('#btnSharpDebug');
  if (dbgBtn) dbgBtn.addEventListener('click', toggleSharpDebug);
}

/**
 * 测量单个 1:1 原生像素块的对比度无关边缘宽度（与 lib/sharpness.js 完全一致的数学公式）
 */
function measurePatchEdgeWidth(rgba, w, h) {
  const n = w * h;
  const gray = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    gray[i] = 0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2];
  }
  const sm = new Float32Array(n);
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
  for (let y = 2; y < h - 2; y += 2) {
    const r0 = (y - 1) * w, r1 = y * w, r2 = (y + 1) * w;
    for (let x = 2; x < w - 2; x += 2) {
      const lap = 4 * gray[r1 + x] - gray[r1 + x - 1] - gray[r1 + x + 1] - gray[r0 + x] - gray[r2 + x];
      lapSum += lap;
      lapSqSum += lap * lap;
      lapCnt++;
      const lum = sm[r1 + x];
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

  let minL = 255, maxL = 0;
  for (let i = 0; i < n; i += 4) {
    const v = sm[i];
    if (v < minL) minL = v;
    if (v > maxL) maxL = v;
  }
  const darkFactor = Math.min(1, Math.max(15, maxL - minL) / 120);

  const gxArr = new Float32Array(n), gyArr = new Float32Array(n), mag = new Float32Array(n);
  for (let y = 2; y < h - 2; y++) {
    const r0 = (y - 1) * w, r1 = y * w, r2 = (y + 1) * w;
    for (let x = 2; x < w - 2; x++) {
      const idx = r1 + x;
      const gx = (-sm[r0 + x - 1] + sm[r0 + x + 1] - 2 * sm[r1 + x - 1] + 2 * sm[r1 + x + 1] - sm[r2 + x - 1] + sm[r2 + x + 1]) * 0.25;
      const gy = (-sm[r0 + x - 1] - 2 * sm[r0 + x] - sm[r0 + x + 1] + sm[r2 + x - 1] + 2 * sm[r2 + x] + sm[r2 + x + 1]) * 0.25;
      gxArr[idx] = gx; gyArr[idx] = gy;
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
  const gate = Math.max(3.5 * darkFactor + 1.5, noiseSigma * 3.8);
  const minC = Math.max(10 * darkFactor + 6, noiseSigma * 7.5);

  for (let y = 14; y < h - 14; y += 2) {
    for (let x = 14; x < w - 14; x += 2) {
      const idx = y * w + x;
      const m = mag[idx];
      if (m < gate) continue;
      const gx = gxArr[idx], gy = gyArr[idx];
      const ux = gx / m, uy = gy / m;
      const m1 = mag[Math.round(y + uy) * w + Math.round(x + ux)];
      const m2 = mag[Math.round(y - uy) * w + Math.round(x - ux)];
      if (m < m1 || m < m2) continue;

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
      widths.push(ew);
      const agx = Math.abs(gx), agy = Math.abs(gy);
      if (agx > agy * 1.7) wx.push(ew);
      else if (agy > agx * 1.7) wy.push(ew);
    }
  }
  if (widths.length < 12) return null;
  widths.sort((a, b) => a - b);
  wx.sort((a, b) => a - b);
  wy.sort((a, b) => a - b);
  const p25 = widths[Math.floor(widths.length * 0.25)];
  const p25X = wx.length >= 8 ? wx[Math.floor(wx.length * 0.25)] : 0;
  const p25Y = wy.length >= 8 ? wy[Math.floor(wy.length * 0.25)] : 0;
  return { cnt: widths.length, p25, p25X, p25Y, noiseSigma, lapVar };
}

/**
 * 浏览器本地原生 1:1 采样分析（原图模式直接用，无需请求服务端，约 30~50ms）
 */
function analyzeNativeImgLocal(img) {
  const t0 = performance.now();
  const W = img.naturalWidth, H = img.naturalHeight;
  if (!W || !H) return null;
  const cols = W >= H ? 8 : 6;
  const rows = W >= H ? 6 : 8;
  const pw = Math.min(240, Math.max(48, Math.floor(W / cols)));
  const ph = Math.min(240, Math.max(48, Math.floor(H / rows)));
  if (!lbPatchCanvas) lbPatchCanvas = document.createElement('canvas');
  lbPatchCanvas.width = pw;
  lbPatchCanvas.height = ph;
  const ctx = lbPatchCanvas.getContext('2d', { willReadFrequently: true });

  const tileWidths = new Array(cols * rows).fill(9.9);
  const tiles = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x0 = Math.max(0, Math.min(W - pw, Math.floor((c + 0.5) * (W / cols) - pw / 2)));
      const y0 = Math.max(0, Math.min(H - ph, Math.floor((r + 0.5) * (H / rows) - ph / 2)));
      ctx.drawImage(img, x0, y0, pw, ph, 0, 0, pw, ph);
      const rgba = ctx.getImageData(0, 0, pw, ph).data;
      const m = measurePatchEdgeWidth(rgba, pw, ph);
      if (m) {
        tileWidths[r * cols + c] = Math.round(m.p25 * 100) / 100;
        tiles.push({ r, c, ...m });
      }
    }
  }

  tiles.sort((a, b) => a.p25 - b.p25);
  const weights = [0.45, 0.35, 0.20];
  let bestW = 9.9, wSum = 0, noiseSum = 0, lapSum = 0;
  if (tiles.length) {
    bestW = 0;
    const kMax = Math.min(3, tiles.length);
    for (let k = 0; k < kMax; k++) {
      bestW += tiles[k].p25 * weights[k];
      lapSum += (tiles[k].lapVar || 0) * weights[k];
      wSum += weights[k];
      noiseSum += tiles[k].noiseSigma;
    }
    bestW /= wSum;
    lapSum /= wSum;
    noiseSum /= kMax;
  }

  let sumX = 0, cntX = 0, sumY = 0, cntY = 0;
  for (let k = 0; k < Math.min(8, tiles.length); k++) {
    if (tiles[k].p25X) { sumX += tiles[k].p25X; cntX++; }
    if (tiles[k].p25Y) { sumY += tiles[k].p25Y; cntY++; }
  }
  const avgX = cntX ? sumX / cntX : 0;
  const avgY = cntY ? sumY / cntY : 0;

  let motionSuspected = false, motionDir = '';
  let effectiveW = bestW;
  if (avgX && avgY) {
    const worstAxis = Math.max(avgX, avgY);
    const bestAxis = Math.min(avgX, avgY);
    const ratio = worstAxis / bestAxis;
    const diff = worstAxis - bestAxis;
    if ((bestW >= 1.48 && worstAxis >= 2.70 && ratio >= 1.45 && diff >= 0.85) || (worstAxis >= 3.50 && ratio >= 2.00)) {
      motionSuspected = true;
      motionDir = avgX > avgY ? '横向' : '纵向';
      effectiveW = Math.max(bestW, 0.25 * bestW + 0.75 * worstAxis);
      const minFloorW = Math.round(effectiveW * 0.85 * 100) / 100;
      for (let i = 0; i < tileWidths.length; i++) {
        if (tileWidths[i] < minFloorW) tileWidths[i] = minFloorW;
      }
    }
  }

  const score = Math.round(Math.max(1, Math.min(99, 100 / (1 + Math.exp((effectiveW - 1.90) * 3.2)))));
  const grade = score >= 65 ? '清晰' : (score >= 42 ? '一般' : '疑似糊片');
  const sharpTiles = tileWidths.filter((w) => w <= 1.82).length;

  return {
    dims: `${W}×${H}`,
    score,
    grade,
    bestW: Math.round(effectiveW * 100) / 100,
    lapVar: Math.round(lapSum * 10) / 10,
    noiseSigma: Math.round(noiseSum * 10) / 10,
    motionSuspected,
    motionDir,
    cols,
    rows,
    tileWidths,
    sharpTiles,
    src: Math.max(W, H) >= 3000 ? '1:1 原生像素' : '预览像素',
    ms: Math.round(performance.now() - t0),
  };
}

/**
 * 为峰值对焦生成对比度归一化的边缘锐度底图（最长边 800px，约 12ms）
 */
function buildPeakCrispMap(img) {
  const nw = img.naturalWidth, nh = img.naturalHeight;
  if (!nw || !nh) return null;
  const scale = Math.min(1, PEAK_MAP_DIM / Math.max(nw, nh));
  const w = Math.max(32, Math.round(nw * scale));
  const h = Math.max(32, Math.round(nh * scale));
  if (!lbPeakOffscreen) lbPeakOffscreen = document.createElement('canvas');
  lbPeakOffscreen.width = w;
  lbPeakOffscreen.height = h;
  const ctx = lbPeakOffscreen.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  const rgba = ctx.getImageData(0, 0, w, h).data;

  const n = w * h;
  const gray = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    gray[i] = 0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2];
  }
  const sm = new Float32Array(n);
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

  const crispMap = new Float32Array(n);
  let maxCrisp = 0;
  for (let y = 2; y < h - 2; y++) {
    const r0 = (y - 1) * w, r1 = y * w, r2 = (y + 1) * w;
    for (let x = 2; x < w - 2; x++) {
      const idx = r1 + x;
      const gx = (-sm[r0 + x - 1] + sm[r0 + x + 1] - 2 * sm[r1 + x - 1] + 2 * sm[r1 + x + 1] - sm[r2 + x - 1] + sm[r2 + x + 1]) * 0.25;
      const gy = (-sm[r0 + x - 1] - 2 * sm[r0 + x] - sm[r0 + x + 1] + sm[r2 + x - 1] + 2 * sm[r2 + x] + sm[r2 + x + 1]) * 0.25;
      const m = Math.hypot(gx, gy);
      if (m < 7) continue;
      // 对比度归一化：二阶拉普拉斯 / 一阶梯度，抑制纯靠黑白大反差抢镜头的边缘
      const lap = Math.abs(
        sm[r0 + x] + sm[r2 + x] + sm[r1 + x - 1] + sm[r1 + x + 1] - 4 * sm[idx]
      );
      const strengthW = Math.min(1, m / 26);
      const val = (lap / (m + 8)) * strengthW;
      crispMap[idx] = val;
      if (val > maxCrisp) maxCrisp = val;
    }
  }
  return { w, h, crispMap, maxCrisp };
}

function sampleTileWidthBilinear(meta, fx, fy) {
  if (!meta || !meta.tileWidths || !meta.cols || !meta.rows) return 1.5;
  const cols = meta.cols, rows = meta.rows, tw = meta.tileWidths;
  const gx = fx * cols - 0.5;
  const gy = fy * rows - 0.5;
  const x0 = Math.max(0, Math.min(cols - 1, Math.floor(gx)));
  const y0 = Math.max(0, Math.min(rows - 1, Math.floor(gy)));
  const x1 = Math.min(cols - 1, x0 + 1);
  const y1 = Math.min(rows - 1, y0 + 1);
  const dx = Math.max(0, Math.min(1, gx - x0));
  const dy = Math.max(0, Math.min(1, gy - y0));
  const w00 = tw[y0 * cols + x0], w10 = tw[y0 * cols + x1];
  const w01 = tw[y1 * cols + x0], w11 = tw[y1 * cols + x1];
  return (w00 * (1 - dx) + w10 * dx) * (1 - dy) + (w01 * (1 - dx) + w11 * dx) * dy;
}

function drawSharpDebugOverlay(ctx, w, h, meta) {
  if (!meta) return;
  const cols = meta.cols || 0;
  const rows = meta.rows || 0;
  const tw = meta.tileWidths || [];
  const topSet = new Set(meta.topTiles || []);
  const unit = Math.max(1, w / 900);

  // 1) 画出全图网格每个实际采样块（真实大小，直观暴露块与块之间的盲区）
  if (cols && rows && tw.length === cols * rows) {
    const pw = (meta.patchNormW ? meta.patchNormW * w : Math.min(w / cols, (w / cols) * 0.45));
    const ph = (meta.patchNormH ? meta.patchNormH * h : Math.min(h / rows, (h / rows) * 0.45));

    // 中心主体构图区（中间 72%）虚线参考框
    ctx.save();
    ctx.setLineDash([6 * unit, 4 * unit]);
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.35)';
    ctx.lineWidth = Math.max(1, 1.2 * unit);
    ctx.strokeRect(w * 0.14, h * 0.14, w * 0.72, h * 0.72);
    ctx.restore();

    const fontSize = Math.max(10, Math.round(11.5 * unit));
    ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.textBaseline = 'top';

    const drawPatchBox = (nx, ny, val, isTop) => {
      const x0 = Math.max(0, Math.min(w - pw, nx * w - pw / 2));
      const y0 = Math.max(0, Math.min(h - ph, ny * h - ph / 2));
      const skipped = val >= 9.0;

      ctx.save();
      if (skipped) {
        ctx.setLineDash([3 * unit, 3 * unit]);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
        ctx.lineWidth = Math.max(0.8, 0.9 * unit);
        ctx.strokeRect(x0, y0, pw, ph);
      } else {
        const col = val <= 1.50 ? '#4ee6a8' : (val <= 1.82 ? '#ffd166' : (val <= 2.40 ? '#fb923c' : '#f87171'));
        if (isTop) {
          ctx.fillStyle = val <= 1.82 ? 'rgba(78, 230, 168, 0.14)' : 'rgba(251, 146, 60, 0.16)';
          ctx.fillRect(x0, y0, pw, ph);
        }
        ctx.strokeStyle = col;
        ctx.lineWidth = isTop ? Math.max(2, 2.4 * unit) : Math.max(1, 1.1 * unit);
        ctx.strokeRect(x0, y0, pw, ph);

        const label = val.toFixed(2) + (isTop ? '★' : '');
        const pad = 2 * unit;
        const twPx = ctx.measureText(label).width;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.68)';
        ctx.fillRect(x0 + 1, y0 + 1, twPx + pad * 2, fontSize + pad);
        ctx.fillStyle = col;
        ctx.fillText(label, x0 + 1 + pad, y0 + 1 + pad * 0.4);
      }
      ctx.restore();
    };

    const gc = Array.isArray(meta.gridCoords) ? meta.gridCoords : null;
    for (let r = 0; r < rows; r++) {
      const defNy = (r + 0.5) / rows;
      for (let c = 0; c < cols; c++) {
        const defNx = (c + 0.5) / cols;
        const idx = r * cols + c;
        const pt = gc && gc[idx];
        const nx = pt ? pt[0] : defNx;
        const ny = pt ? pt[1] : defNy;
        drawPatchBox(nx, ny, tw[idx], topSet.has(idx));
      }
    }
    if (Array.isArray(meta.denseTiles)) {
      for (const d of meta.denseTiles) {
        drawPatchBox(d.nx, d.ny, d.w, !!d.isTop);
      }
    }
  }

  // 2) 人脸模式：标出全部检出人脸（未选中的用淡虚线）+ 选中人脸的实际 1:1 眼带采样区
  if (Array.isArray(meta.faceBoxes) && meta.faceBoxes.length > 1) {
    ctx.save();
    ctx.setLineDash([4 * unit, 4 * unit]);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.lineWidth = Math.max(1, 1.2 * unit);
    for (const fb of meta.faceBoxes) {
      if (meta.faceBox && Math.abs(fb.x - meta.faceBox.x) < 0.005 && Math.abs(fb.y - meta.faceBox.y) < 0.005) continue;
      ctx.strokeRect(fb.x * w, fb.y * h, fb.w * w, fb.h * h);
    }
    ctx.restore();
  }
  if (meta.eyeBox) {
    const eb = meta.eyeBox;
    const ex = eb.x * w, ey = eb.y * h, ew = eb.w * w, eh = eb.h * h;
    ctx.save();
    ctx.strokeStyle = '#38bdf8';
    ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
    ctx.lineWidth = Math.max(2, 2.2 * unit);
    ctx.fillRect(ex, ey, ew, eh);
    ctx.strokeRect(ex, ey, ew, eh);
    const fs = Math.max(11, Math.round(12 * unit));
    ctx.font = `600 ${fs}px system-ui, -apple-system, sans-serif`;
    const tag = `眼带采样 iso=${meta.bestW}px` + (meta.eyePx ? ` (X:${meta.eyePx}/Y:${meta.eyePy})` : '');
    const twPx = ctx.measureText(tag).width;
    const ty = Math.max(4, ey - fs - 6 * unit);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.78)';
    ctx.fillRect(ex, ty, twPx + 8 * unit, fs + 4 * unit);
    ctx.fillStyle = '#7dd3fc';
    ctx.fillText(tag, ex + 4 * unit, ty + 2 * unit);
    ctx.restore();
  }

  // 3) 对焦点模式或回退态：标出实际 1:1 AF 采样区
  if (meta.afPatchBox) {
    const ab = meta.afPatchBox;
    const ax = ab.x * w, ay = ab.y * h, aw = ab.w * w, ah = ab.h * h;
    const isFallback = !!meta.afFallbackReason;
    ctx.save();
    if (isFallback) ctx.setLineDash([5 * unit, 4 * unit]);
    ctx.strokeStyle = isFallback ? '#fbbf24' : '#2dd4bf';
    ctx.fillStyle = isFallback ? 'rgba(251, 191, 36, 0.12)' : 'rgba(45, 212, 191, 0.14)';
    ctx.lineWidth = Math.max(2, 2.2 * unit);
    ctx.fillRect(ax, ay, aw, ah);
    ctx.strokeRect(ax, ay, aw, ah);
    const fs = Math.max(11, Math.round(12 * unit));
    ctx.font = `600 ${fs}px system-ui, -apple-system, sans-serif`;
    const tag = isFallback
      ? `AF采样区跳过：${meta.afFallbackReason}`
      : `AF采样区 iso=${meta.bestW}px` + (meta.afPx ? ` (X:${meta.afPx}/Y:${meta.afPy})` : '');
    const twPx = ctx.measureText(tag).width;
    const ty = Math.max(4, ay - fs - 6 * unit);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.80)';
    ctx.fillRect(ax, ty, twPx + 8 * unit, fs + 4 * unit);
    ctx.fillStyle = isFallback ? '#fde68a' : '#5eead4';
    ctx.fillText(tag, ax + 4 * unit, ty + 2 * unit);
    ctx.restore();
  }

  // 3.5) 显著主体模式：用品红色框标出视觉显著热点采样区（如夜景招牌/高反差文字）
  if (meta.salientBox) {
    const sb = meta.salientBox;
    const sx = sb.x * w, sy = sb.y * h, sw = sb.w * w, sh = sb.h * h;
    ctx.save();
    ctx.strokeStyle = '#e879f9';
    ctx.fillStyle = 'rgba(232, 121, 249, 0.14)';
    ctx.lineWidth = Math.max(2, 2.4 * unit);
    ctx.fillRect(sx, sy, sw, sh);
    ctx.strokeRect(sx, sy, sw, sh);
    const fs = Math.max(11, Math.round(12 * unit));
    ctx.font = `600 ${fs}px system-ui, -apple-system, sans-serif`;
    const tag = `✦ 显著主体 iso=${meta.bestW}px` +
      (meta.salientPx ? ` (X:${meta.salientPx}/Y:${meta.salientPy})` : '') +
      (meta.salientProminence ? ` · 突出 ${meta.salientProminence}×` : '');
    const twPx = ctx.measureText(tag).width;
    const ty = Math.max(4, sy - fs - 6 * unit);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.82)';
    ctx.fillRect(sx, ty, twPx + 8 * unit, fs + 4 * unit);
    ctx.fillStyle = '#f0abfc';
    ctx.fillText(tag, sx + 4 * unit, ty + 2 * unit);
    ctx.restore();
  }

  // 4) 左上角紧凑计算过程浮层
  const lines = [];
  const modeName = meta.mode === 'face'
    ? '👤 人脸眼部优先'
    : (meta.mode === 'af'
      ? `⌖ 机身对焦点 (${meta.afPoint ? meta.afPoint.brand : 'AF'})`
      : (meta.mode === 'salient' ? `✦ 显著主体优先 (${meta.salientProminence || ''}×)` : '▦ 全图主体兜底'));
  const totalBlocks = cols * rows + (Array.isArray(meta.denseTiles) ? meta.denseTiles.length : 0);
  const validBlocks = tw.filter((v) => v < 9.0).length +
    (Array.isArray(meta.denseTiles) ? meta.denseTiles.filter((d) => d.w < 9.0).length : 0);
  const covPct = (meta.patchNormW && meta.patchNormH && totalBlocks)
    ? Math.min(100, Math.round(meta.patchNormW * meta.patchNormH * totalBlocks * 100))
    : null;
  lines.push(`${modeName} · 得分 ${meta.score} (${meta.grade})${covPct !== null ? ` · 采样覆盖 ${covPct}%` : ''}`);
  const cardBgPart = Number.isFinite(meta.bgScore) ? ` · 背景最锐 ${meta.bgScore} 分` : ' · 已短路跳过全图网格';
  if (meta.mode === 'frame') {
    const cPart = meta.centerW != null ? `中心Top3 ${meta.centerW}px (70%) + ` : '';
    const gPart = meta.globalW != null ? `全图Top3 ${meta.globalW}px${meta.centerW != null ? ' (30%)' : ''}` : '';
    const skipPart = Number.isFinite(meta.skippedFast) ? ` · 秒跳 ${meta.skippedFast}` : '';
    lines.push(`${cPart}${gPart} → bestW ${meta.bestW}px · 有效 ${validBlocks}/${totalBlocks}${skipPart}`);
  } else if (meta.mode === 'af') {
    lines.push(`对焦区 iso ${meta.bestW}px → ${meta.score} 分${cardBgPart}`);
  } else if (meta.mode === 'salient') {
    lines.push(`显著区 iso ${meta.bestW}px → ${meta.score} 分${cardBgPart}`);
  } else if (meta.mode === 'face') {
    const pickText = meta.faceCount > 1
      ? (meta.facePickBy === 'af-hit' ? ` · ${meta.faceCount}人/AF命中` : (meta.facePickBy === 'af-nearest' ? ` · ${meta.faceCount}人/离AF最近` : ` · ${meta.faceCount}人/主脸`))
      : '';
    lines.push(`眼带 iso ${meta.bestW}px → ${meta.score} 分${cardBgPart}${pickText}` +
      (meta.afPoint ? ` · AF${meta.afOnFace ? '在面部' : '未在面部'}` : ''));
  }
  const extra = [];
  if (meta.afFallbackReason) extra.push(meta.afFallbackReason);
  if (Number.isFinite(meta.lapVar)) extra.push(`整图L=${meta.lapVar}`);
  if (Number.isFinite(meta.noiseSigma)) extra.push(`σ=${meta.noiseSigma}`);
  if (extra.length) lines.push(extra.join(' · '));
  if (Number.isFinite(meta.sharpMs) || Number.isFinite(meta.lapMs) || Number.isFinite(meta.decodeMs)) {
    const tParts = [];
    if (Number.isFinite(meta.decodeMs)) tParts.push(`解码/人脸 ${meta.decodeMs}ms`);
    if (Number.isFinite(meta.sharpMs)) tParts.push(`清晰度 ${meta.sharpMs}ms`);
    if (Number.isFinite(meta.lapMs)) tParts.push(`L值 ${meta.lapMs}ms`);
    lines.push(`耗时：${tParts.join(' · ')}（总 ${meta.ms}ms）`);
  } else if (Number.isFinite(meta.ms)) {
    lines.push(`总耗时：${meta.ms}ms`);
  }

  ctx.save();
  const fs = Math.max(11, Math.round(12.5 * unit));
  const lh = Math.round(fs * 1.42);
  ctx.font = `500 ${fs}px system-ui, -apple-system, sans-serif`;
  ctx.textBaseline = 'top';
  let maxW = 0;
  for (const s of lines) maxW = Math.max(maxW, ctx.measureText(s).width);
  const bx = Math.round(12 * unit), by = Math.round(12 * unit);
  const padX = Math.round(10 * unit), padY = Math.round(7 * unit);
  ctx.fillStyle = 'rgba(10, 14, 20, 0.82)';
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
  ctx.lineWidth = Math.max(1, unit);
  ctx.fillRect(bx, by, maxW + padX * 2, lines.length * lh + padY * 2 - Math.round(3 * unit));
  ctx.strokeRect(bx, by, maxW + padX * 2, lines.length * lh + padY * 2 - Math.round(3 * unit));
  lines.forEach((s, i) => {
    ctx.fillStyle = i === 0 ? '#f8fafc' : '#cbd5e1';
    ctx.fillText(s, bx + padX, by + padY + i * lh);
  });
  ctx.restore();
}

function renderFocusPeakingOverlay() {
  const meta = lbCurrentSharp;
  const wantPeak = !!(focusPeakOn && lbCurrentPeakData);
  const wantBoxes = !!((focusBoxOn || sharpDebugOn) && meta && (meta.faceBox || meta.afPoint));
  const wantDebug = !!(sharpDebugOn && meta);
  if ((!wantPeak && !wantBoxes && !wantDebug) || !lbView) {
    lbHidePeakCanvas();
    return;
  }
  const canvasEl = $('#lbCanvas');
  if (!canvasEl) return;
  let pk = $('#lbPeakCanvas');
  if (!pk) {
    pk = document.createElement('canvas');
    pk.id = 'lbPeakCanvas';
    canvasEl.appendChild(pk);
  }
  let w, h;
  if (wantPeak) {
    w = lbCurrentPeakData.w;
    h = lbCurrentPeakData.h;
  } else {
    const nw = lbView.nw || 800, nh = lbView.nh || 600;
    const maxDim = wantDebug ? 1200 : PEAK_MAP_DIM;
    const sc = Math.min(1, maxDim / Math.max(nw, nh));
    w = Math.max(16, Math.round(nw * sc));
    h = Math.max(16, Math.round(nh * sc));
  }

  pk.width = w;
  pk.height = h;
  const ctx = pk.getContext('2d');
  ctx.clearRect(0, 0, w, h);

  if (wantPeak) {
    const { crispMap } = lbCurrentPeakData;
    const lv = PEAK_LEVELS[focusPeakLevelIdx] || PEAK_LEVELS[1];
    const imgData = ctx.createImageData(w, h);
    const out = imgData.data;

    // 先结合 1:1 空间合焦宽度遮罩（tileWidths）计算每个像素的真实合焦权重
    const total = w * h;
    const weighted = new Float32Array(total);
    const BINS = 256;
    const hist = new Int32Array(BINS);
    let maxVal = 0;

    for (let y = 0; y < h; y++) {
      const fy = (y + 0.5) / h;
      const rowOff = y * w;
      for (let x = 0; x < w; x++) {
        const idx = rowOff + x;
        const c = crispMap[idx];
        if (c <= lv.floor) continue;
        // 用 1:1 原生边缘宽度做空间硬门槛：失焦块直接归零，绝不给糊掉的物体亮绿点
        const tileW = sampleTileWidthBilinear(meta, (x + 0.5) / w, fy);
        if (tileW >= lv.maxW) continue;
        const focusW = Math.min(1, Math.max(0.18, (lv.maxW - tileW) / Math.max(0.35, lv.maxW - 1.15)));
        const v = c * focusW;
        if (v <= lv.floor) continue;
        weighted[idx] = v;
        if (v > maxVal) maxVal = v;
      }
    }

    if (maxVal > lv.floor) {
      const cap = Math.max(lv.floor * 2.5, maxVal);
      const invScale = (BINS - 1) / cap;
      for (let i = 0; i < total; i++) {
        const v = weighted[i];
        if (v <= lv.floor) continue;
        let b = (v * invScale) | 0;
        if (b >= BINS) b = BINS - 1;
        hist[b]++;
      }
      const targetPx = Math.max(100, Math.floor(total * lv.pct));
      let acc = 0, thresh = lv.floor;
      for (let b = BINS - 1; b >= 0; b--) {
        acc += hist[b];
        if (acc >= targetPx) {
          thresh = Math.max(lv.floor, b / invScale);
          break;
        }
      }
      const denom = Math.max(0.12, (maxVal - thresh) * 0.85);
      for (let i = 0, p = 0; i < total; i++, p += 4) {
        const v = weighted[i];
        if (v <= thresh) continue;
        const t = Math.min(1, (v - thresh) / denom);
        out[p]     = (40 + t * 110) | 0;
        out[p + 1] = 255;
        out[p + 2] = (145 + t * 75) | 0;
        out[p + 3] = (115 + t * 125) | 0;
      }
    }
    ctx.putImageData(imgData, 0, 0);
  }

  // 开启「对焦/人脸」时，在叠加层绘制人脸四角对焦框与机身 EXIF 对焦点框
  if (wantBoxes && meta.faceBox) {
    const fb = meta.faceBox;
    const fx = fb.x * w, fy = fb.y * h, fw = fb.w * w, fh = fb.h * h;
    const corner = Math.max(6, Math.min(18, Math.min(fw, fh) * 0.25));
    ctx.strokeStyle = meta.score >= 65 ? 'rgba(78, 230, 168, 0.92)'
      : (meta.score >= 42 ? 'rgba(255, 209, 102, 0.92)' : 'rgba(255, 118, 118, 0.92)');
    ctx.lineWidth = Math.max(1.5, w / 420);
    ctx.beginPath();
    // 左上
    ctx.moveTo(fx, fy + corner); ctx.lineTo(fx, fy); ctx.lineTo(fx + corner, fy);
    // 右上
    ctx.moveTo(fx + fw - corner, fy); ctx.lineTo(fx + fw, fy); ctx.lineTo(fx + fw, fy + corner);
    // 左下
    ctx.moveTo(fx, fy + fh - corner); ctx.lineTo(fx, fy + fh); ctx.lineTo(fx + corner, fy + fh);
    // 右下
    ctx.moveTo(fx + fw - corner, fy + fh); ctx.lineTo(fx + fw, fy + fh); ctx.lineTo(fx + fw, fy + fh - corner);
    ctx.stroke();
  }

  // 若有机身 EXIF 对焦点，在叠加图层上绘制相机对焦点框与中心十字，直观展示焦点落点
  if (wantBoxes && meta.afPoint) {
    const af = meta.afPoint;
    const cx = af.x * w, cy = af.y * h;
    const aw = Math.max(18, (af.w || 0.06) * w);
    const ah = Math.max(18, (af.h || 0.06) * h);
    const ax = cx - aw / 2, ay = cy - ah / 2;
    const offTarget = (meta.mode === 'face' && meta.afOnFace === false) || meta.backFocus;
    ctx.strokeStyle = offTarget
      ? 'rgba(255, 118, 118, 0.95)'
      : (meta.score >= 65 ? 'rgba(94, 234, 212, 0.95)' : 'rgba(255, 209, 102, 0.95)');
    ctx.lineWidth = Math.max(1.5, w / 440);
    ctx.strokeRect(ax, ay, aw, ah);
    const tick = Math.max(3, Math.min(7, Math.min(aw, ah) * 0.22));
    ctx.beginPath();
    ctx.moveTo(cx - tick, cy); ctx.lineTo(cx + tick, cy);
    ctx.moveTo(cx, cy - tick); ctx.lineTo(cx, cy + tick);
    ctx.stroke();
  }

  if (wantDebug) {
    drawSharpDebugOverlay(ctx, w, h, meta);
  }

  lbSyncPeakBox();
  pk.classList.add('show');
  lbApply();
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (pk) pk.style.transition = '';
  }));
}

async function fetchServerSharpness(rel) {
  if (!rel) return null;
  try {
    const r = await fetch('/api/sharpness?rel=' + enc(rel) + '&v=16');
    if (!r.ok) return null;
    const d = await r.json();
    return (d && d.ok && d.sharpness) ? d.sharpness : null;
  } catch {
    return null;
  }
}

function scheduleLbSharpness(img, g, isClipOverlay) {
  if (!img || !g || isVideoGroup(g)) return;
  if (!lbSharpEnabled && !focusPeakOn && !focusBoxOn && !sharpDebugOn) {
    renderLbSharpUI();
    return;
  }
  if (isClipOverlay) {
    if (lbCurrentSharp) renderLbSharpUI();
    if ((focusPeakOn && lbCurrentPeakData) || ((focusBoxOn || sharpDebugOn) && lbCurrentSharp)) {
      renderFocusPeakingOverlay();
    }
    return;
  }

  const token = ++lbSharpToken;
  const targetRel = exifRelFor(g) || g.main.rel;
  const cached = lbSharpCache.get(targetRel);

  const finishWithMeta = (meta) => {
    if (token !== lbSharpToken) return;
    if (!meta) {
      const el = $('#lbSharp');
      if (el && lbSharpEnabled && !lbCurrentSharp) el.textContent = '无';
      return;
    }
    lbCurrentSharp = meta;
    lbSharpCache.set(targetRel, meta);
    if (lbSharpCache.size > 300) lbSharpCache.delete(lbSharpCache.keys().next().value);
    renderLbSharpUI();
    if (focusPeakOn || focusBoxOn || sharpDebugOn) {
      if (focusPeakOn && !lbCurrentPeakData && lbView && lbView.img === img) {
        lbCurrentPeakData = buildPeakCrispMap(img);
      }
      renderFocusPeakingOverlay();
    }
  };

  if (cached) {
    finishWithMeta(cached);
    return;
  }

  requestAnimationFrame(() => {
    setTimeout(async () => {
      if (token !== lbSharpToken) return;
      if (!lbView || lbView.img !== img) return;
      try {
        // 优先走服务端 1:1 + YuNet 人脸眼部识别（原图和高清预览统一口径，带 LRU 缓存）
        let meta = await fetchServerSharpness(targetRel);
        if (!meta && token === lbSharpToken && lbView && lbView.img === img) {
          meta = analyzeNativeImgLocal(img);
        }
        finishWithMeta(meta);
      } catch {
        const el = $('#lbSharp');
        if (el && lbSharpEnabled && !lbCurrentSharp) el.textContent = '无';
      }
    }, 0);
  });
}

function toggleLbSharpness() {
  lbSharpEnabled = !lbSharpEnabled;
  try { localStorage.setItem('lbSharpOn', lbSharpEnabled ? '1' : '0'); } catch {}
  syncSharpToggleUI();
  if (!lbSharpEnabled) {
    if (!focusPeakOn && !focusBoxOn) lbSharpToken++;
    renderLbSharpUI();
    return;
  }
  const g = (window._shownGroups || [])[lbIndex];
  if (!g || isVideoGroup(g)) return;
  const targetRel = exifRelFor(g) || g.main.rel;
  if (lbCurrentSharp) {
    renderLbSharpUI();
    return;
  }
  const cached = lbSharpCache.get(targetRel);
  if (cached) {
    lbCurrentSharp = cached;
    renderLbSharpUI();
    return;
  }
  if (rawClip) {
    toast('请先关闭溢出检查 [G] 再分析清晰度');
    return;
  }
  const el = $('#lbSharp');
  if (el) { el.style.color = 'var(--fg3)'; el.textContent = '分析中…'; }
  if (lbView && lbView.img) {
    scheduleLbSharpness(lbView.img, g, false);
  }
}

function toggleFocusPeaking() {
  const g = (window._shownGroups || [])[lbIndex];
  if (!g || isVideoGroup(g)) return;
  const next = !(focusPeakOn || focusBoxOn);
  focusPeakOn = next;
  focusBoxOn = next;
  syncPeakUI();
  if (!next) {
    if (sharpDebugOn && lbCurrentSharp) renderFocusPeakingOverlay();
    else lbHidePeakCanvas();
    return;
  }
  if (rawClip && !lbCurrentPeakData) {
    toast('请先关闭溢出检查 [G] 再生成峰值对焦');
    return;
  }
  if (lbCurrentSharp && lbCurrentPeakData) {
    renderFocusPeakingOverlay();
  } else if (lbView && lbView.img) {
    if (!lbCurrentSharp) {
      scheduleLbSharpness(lbView.img, g, false);
    } else {
      lbCurrentPeakData = buildPeakCrispMap(lbView.img);
      renderFocusPeakingOverlay();
    }
  }
}

function toggleSharpDebug() {
  const g = (window._shownGroups || [])[lbIndex];
  if (!g || isVideoGroup(g)) return;
  sharpDebugOn = !sharpDebugOn;
  renderLbSharpUI();
  if (!sharpDebugOn) {
    if ((focusPeakOn && lbCurrentPeakData) || (focusBoxOn && lbCurrentSharp)) renderFocusPeakingOverlay();
    else lbHidePeakCanvas();
    return;
  }
  if (lbCurrentSharp) {
    renderFocusPeakingOverlay();
  } else if (lbView && lbView.img) {
    scheduleLbSharpness(lbView.img, g, false);
  }
}

function toggleFocusBox() {
  const g = (window._shownGroups || [])[lbIndex];
  if (!g || isVideoGroup(g)) return;
  focusBoxOn = !focusBoxOn;
  syncPeakUI();
  if (!focusBoxOn) {
    if ((focusPeakOn && lbCurrentPeakData) || (sharpDebugOn && lbCurrentSharp)) renderFocusPeakingOverlay();
    else lbHidePeakCanvas();
    return;
  }
  if (lbCurrentSharp) {
    renderFocusPeakingOverlay();
  } else if (lbView && lbView.img) {
    scheduleLbSharpness(lbView.img, g, false);
  }
}

function cyclePeakLevel() {
  focusPeakLevelIdx = (focusPeakLevelIdx + 1) % PEAK_LEVELS.length;
  try { localStorage.setItem('focusPeakLevel', PEAK_LEVELS[focusPeakLevelIdx].key); } catch {}
  if (!focusPeakOn) focusPeakOn = true;
  syncPeakUI();
  if (lbCurrentSharp && lbCurrentPeakData) {
    renderFocusPeakingOverlay();
  } else if (lbView && lbView.img && !rawClip) {
    const g = (window._shownGroups || [])[lbIndex];
    if (g) scheduleLbSharpness(lbView.img, g, false);
  }
}
$('#btnFocusPeak').addEventListener('click', toggleFocusPeaking);
$('#btnPeakLevel').addEventListener('click', cyclePeakLevel);
$('#btnFocusBox').addEventListener('click', toggleFocusBox);
