/**
 * 重复 / 相似照片筛选服务（低开销两级漏斗 + 选择性 1:1 清晰度排序 + 自清理轻缓存）
 *
 * 设计要点：
 *   1) 按照片组（base）去重：同名 RAW + JPG 属于同一张照片，不会被误判为重复。
 *   2) 第一级（极低开销指纹）：优先复用已有 640px 缩略图缓存；未命中时直接用 sharp
 *      以 shrink-on-load 解码为 32×32（RAW 仅抽文件头内嵌 JPEG 预览），一次解码同时算出：
 *      - 12×12 亮度 + 6×6 色度低频特征（216 字节 YCbCr 4:2:0）：支持 ±1~2 格滑窗 ZNCC（零均值归一化互相关），
 *        天然抗手持连拍 5%~16% 构图平移、曝光变化与背景高频网格相位翻转
 *      - 2×2 分区颜色特征（12 字节 RGB，用于毫秒级粗剪枝）
 *      - 64-bit pHash / dHash（兼容辅助指标）与旋转修正后的宽高比 ar（横竖图直接跳过）
 *   3) 有界凝聚聚类（Bounded Agglomerative Clustering）：按平移容错相似度从高到低优先合并最相近的照片对，
 *      合并两簇时要求跨簇平均相似度与最低相似度均满足档位下限，既避免边界拆组，又彻底杜绝单链滚雪球漂移。
 *   4) 第二级（按需 1:1 清晰度评分）：仅对命中相似组的照片调用 sharpnessSvc.analyzeFile，
 *      独一无二的照片零开销跳过；每组内自动将最清晰的排在第一位。
 *   5) 轻缓存与自动清理：每照片约 480 字节纯 JSON，支持删除同步清理、重扫清理失效项、
 *      mtime/size 变更自动失效、算法升级保留清晰度缓存、容量上限 LRU 淘汰与 90 天过期回收。
 */
'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const FP_ALGO_VER = 'v2';
const SHARP_SUMMARY_VER = 'v7';
const DUP_CACHE_MAX_ENTRIES = 30000;          // 单库上限约 3 万条（~14 MiB）
const DUP_CACHE_TTL_MS = 90 * 24 * 3600 * 1000; // 90 天未访问自动回收

// 12×12 亮度 + 6×6 色度平移容错特征尺寸（216 字节）
const ZN_Y = 12;
const ZN_C = 6;
const ZN_BYTES = ZN_Y * ZN_Y + ZN_C * ZN_C * 2;

// 预计算 8×32 DCT 余弦表（避免每张图重复 Math.cos）
const DCT_N = 32;
const DCT_K = 8;
const COS_TABLE = Array.from({ length: DCT_K }, (_, u) => {
  const row = new Float64Array(DCT_N);
  const scale = u === 0 ? Math.sqrt(1 / DCT_N) : Math.sqrt(2 / DCT_N);
  for (let x = 0; x < DCT_N; x++) {
    row[x] = scale * Math.cos(((2 * x + 1) * u * Math.PI) / (2 * DCT_N));
  }
  return row;
});

function popcnt32(v) {
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function parseHex64(hex) {
  if (!hex || hex.length !== 16) return [0, 0];
  return [parseInt(hex.slice(0, 8), 16) >>> 0, parseInt(hex.slice(8, 16), 16) >>> 0];
}

function formatHex64(hi, lo) {
  return (hi >>> 0).toString(16).padStart(8, '0') + (lo >>> 0).toString(16).padStart(8, '0');
}

function hamming64(a, b) {
  return popcnt32((a[0] ^ b[0]) >>> 0) + popcnt32((a[1] ^ b[1]) >>> 0);
}

/**
 * 从 32×32 RGB 缓冲计算 pHash(64b)、dHash(64b) 和 2×2 颜色特征(12 字节)
 */
function computeFingerprintFromRgb32(rgb32, aspectRatio) {
  const gray = new Float64Array(DCT_N * DCT_N);
  for (let i = 0, p = 0; i < DCT_N * DCT_N; i++, p += 3) {
    gray[i] = 0.299 * rgb32[p] + 0.587 * rgb32[p + 1] + 0.114 * rgb32[p + 2];
  }

  // 1) 64-bit pHash：可分离 2D-DCT (32×32 -> 8×8)
  const tmp = new Float64Array(DCT_N * DCT_K);
  for (let y = 0; y < DCT_N; y++) {
    const rowOff = y * DCT_N;
    for (let u = 0; u < DCT_K; u++) {
      const cu = COS_TABLE[u];
      let sum = 0;
      for (let x = 0; x < DCT_N; x++) sum += gray[rowOff + x] * cu[x];
      tmp[y * DCT_K + u] = sum;
    }
  }
  const dct = new Float64Array(DCT_K * DCT_K);
  const ac = [];
  for (let v = 0; v < DCT_K; v++) {
    const cv = COS_TABLE[v];
    for (let u = 0; u < DCT_K; u++) {
      let sum = 0;
      for (let y = 0; y < DCT_N; y++) sum += tmp[y * DCT_K + u] * cv[y];
      const idx = v * DCT_K + u;
      dct[idx] = sum;
      if (idx > 0) ac.push(sum);
    }
  }
  ac.sort((a, b) => a - b);
  const med = ac[Math.floor(ac.length / 2)];
  let pHi = 0, pLo = 0;
  for (let i = 0; i < 64; i++) {
    // 第 0 位（DC 直流亮度）固定为 0，其余 63 位取与 AC 中位数比较，抗全局曝光偏移
    const bit = i > 0 && dct[i] > med ? 1 : 0;
    if (bit) {
      if (i < 32) pHi = (pHi | (1 << (31 - i))) >>> 0;
      else pLo = (pLo | (1 << (63 - i))) >>> 0;
    }
  }

  // 2) 64-bit dHash：降采样到 9×8 计算水平梯度
  const g9x8 = new Float64Array(9 * 8);
  for (let r = 0; r < 8; r++) {
    const y0 = r * 4, y1 = y0 + 4;
    for (let c = 0; c < 9; c++) {
      const x0 = Math.floor((c * DCT_N) / 9);
      const x1 = Math.max(x0 + 1, Math.floor(((c + 1) * DCT_N) / 9));
      let s = 0, cnt = 0;
      for (let y = y0; y < y1; y++) {
        const ro = y * DCT_N;
        for (let x = x0; x < x1; x++) { s += gray[ro + x]; cnt++; }
      }
      g9x8[r * 9 + c] = s / cnt;
    }
  }
  let dHi = 0, dLo = 0;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const i = r * 8 + c;
      if (g9x8[r * 9 + c] < g9x8[r * 9 + c + 1]) {
        if (i < 32) dHi = (dHi | (1 << (31 - i))) >>> 0;
        else dLo = (dLo | (1 << (63 - i))) >>> 0;
      }
    }
  }

  // 3) 2×2 分区平均色（12 字节 RGB，后续转 YCbCr 计算抗曝光色差）
  const col = new Uint8Array(12);
  for (let qy = 0; qy < 2; qy++) {
    for (let qx = 0; qx < 2; qx++) {
      let rSum = 0, gSum = 0, bSum = 0, cnt = 0;
      const yStart = qy * 16, yEnd = yStart + 16;
      const xStart = qx * 16, xEnd = xStart + 16;
      for (let y = yStart; y < yEnd; y++) {
        for (let x = xStart; x < xEnd; x++) {
          const p = (y * DCT_N + x) * 3;
          rSum += rgb32[p];
          gSum += rgb32[p + 1];
          bSum += rgb32[p + 2];
          cnt++;
        }
      }
      const qIdx = (qy * 2 + qx) * 3;
      col[qIdx] = Math.round(rSum / cnt);
      col[qIdx + 1] = Math.round(gSum / cnt);
      col[qIdx + 2] = Math.round(bSum / cnt);
    }
  }

  // 4) 12×12 亮度 + 6×6 色度（YCbCr 4:2:0，共 216 字节），用于平移容错 ZNCC 相似度计算
  const znBuf = Buffer.allocUnsafe(ZN_BYTES);
  for (let gy = 0; gy < ZN_Y; gy++) {
    const y0 = Math.floor((gy * DCT_N) / ZN_Y);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * DCT_N) / ZN_Y));
    for (let gx = 0; gx < ZN_Y; gx++) {
      const x0 = Math.floor((gx * DCT_N) / ZN_Y);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * DCT_N) / ZN_Y));
      let s = 0, cnt = 0;
      for (let y = y0; y < y1; y++) {
        const ro = y * DCT_N;
        for (let x = x0; x < x1; x++) { s += gray[ro + x]; cnt++; }
      }
      znBuf[gy * ZN_Y + gx] = Math.max(0, Math.min(255, Math.round(s / cnt)));
    }
  }
  const cbOff = ZN_Y * ZN_Y;
  const crOff = cbOff + ZN_C * ZN_C;
  for (let gy = 0; gy < ZN_C; gy++) {
    const y0 = Math.floor((gy * DCT_N) / ZN_C);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * DCT_N) / ZN_C));
    for (let gx = 0; gx < ZN_C; gx++) {
      const x0 = Math.floor((gx * DCT_N) / ZN_C);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * DCT_N) / ZN_C));
      let rSum = 0, gSum = 0, bSum = 0, cnt = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const p = (y * DCT_N + x) * 3;
          rSum += rgb32[p];
          gSum += rgb32[p + 1];
          bSum += rgb32[p + 2];
          cnt++;
        }
      }
      const r = rSum / cnt, g = gSum / cnt, b = bSum / cnt;
      const cb = -0.168736 * r - 0.331264 * g + 0.5 * b + 128;
      const cr = 0.5 * r - 0.418688 * g - 0.081312 * b + 128;
      const ci = gy * ZN_C + gx;
      znBuf[cbOff + ci] = Math.max(0, Math.min(255, Math.round(cb)));
      znBuf[crOff + ci] = Math.max(0, Math.min(255, Math.round(cr)));
    }
  }

  return {
    ph: formatHex64(pHi, pLo),
    dh: formatHex64(dHi, dLo),
    col: Buffer.from(col).toString('hex'),
    zn: znBuf.toString('base64'),
    ar: Math.round((aspectRatio || 1) * 100) / 100,
  };
}

function parseColorYCbCr(hex) {
  const out = new Float32Array(12); // 4 quadrants × (Y, Cb, Cr)
  if (!hex || hex.length !== 24) return out;
  for (let q = 0; q < 4; q++) {
    const off = q * 6;
    const r = parseInt(hex.slice(off, off + 2), 16) || 0;
    const g = parseInt(hex.slice(off + 2, off + 4), 16) || 0;
    const b = parseInt(hex.slice(off + 4, off + 6), 16) || 0;
    out[q * 3] = 0.299 * r + 0.587 * g + 0.114 * b;
    out[q * 3 + 1] = -0.168736 * r - 0.331264 * g + 0.5 * b;
    out[q * 3 + 2] = 0.5 * r - 0.418688 * g - 0.081312 * b;
  }
  return out;
}

/** 颜色距离（0~100 标度：以色度 Cb/Cr 为主，弱化全局曝光亮度差异） */
function colorDistance(aYcc, bYcc) {
  let sum = 0;
  for (let q = 0; q < 4; q++) {
    const i = q * 3;
    const dy = Math.abs(aYcc[i] - bYcc[i]);
    const dcb = Math.abs(aYcc[i + 1] - bYcc[i + 1]);
    const dcr = Math.abs(aYcc[i + 2] - bYcc[i + 2]);
    sum += dcb * 0.9 + dcr * 0.9 + dy * 0.25;
  }
  return sum / 4;
}

function parseZnFeature(b64) {
  if (!b64 || typeof b64 !== 'string') return null;
  const buf = Buffer.from(b64, 'base64');
  if (buf.length !== ZN_BYTES) return null;
  const yLen = ZN_Y * ZN_Y;
  const cLen = ZN_C * ZN_C;
  const Y = new Float32Array(yLen);
  const Yn = new Float32Array(yLen);
  const Cb = new Float32Array(cLen);
  const Cr = new Float32Array(cLen);
  let sumY = 0;
  for (let i = 0; i < yLen; i++) {
    const v = buf[i];
    Y[i] = v;
    sumY += v;
  }
  const meanY = sumY / yLen;
  let normY = 0;
  for (let i = 0; i < yLen; i++) {
    const v = Y[i] - meanY;
    Yn[i] = v;
    normY += v * v;
  }
  const invNorm = normY > 1e-3 ? 1 / Math.sqrt(normY) : 0;
  for (let i = 0; i < yLen; i++) Yn[i] *= invNorm;

  const cbOff = yLen;
  const crOff = yLen + cLen;
  for (let i = 0; i < cLen; i++) {
    Cb[i] = buf[cbOff + i] - 128;
    Cr[i] = buf[crOff + i] - 128;
  }
  return { Y, Yn, Cb, Cr };
}

/** 计算给定 2D 网格平移 (dx, dy) 下的加权零均值归一化互相关相似度（-1 ~ 1） */
function znccAtShift(a, b, dx, dy) {
  const ya0 = dy > 0 ? dy : 0;
  const ya1 = dy < 0 ? ZN_Y + dy : ZN_Y;
  const xa0 = dx > 0 ? dx : 0;
  const xa1 = dx < 0 ? ZN_Y + dx : ZN_Y;
  const cnt = (ya1 - ya0) * (xa1 - xa0);
  let sA = 0, sB = 0;
  for (let ya = ya0; ya < ya1; ya++) {
    const oa = ya * ZN_Y;
    const ob = (ya - dy) * ZN_Y - dx;
    for (let xa = xa0; xa < xa1; xa++) {
      sA += a.Y[oa + xa];
      sB += b.Y[ob + xa];
    }
  }
  const mA = sA / cnt, mB = sB / cnt;
  let num = 0, dA = 0, dB = 0;
  for (let ya = ya0; ya < ya1; ya++) {
    const oa = ya * ZN_Y;
    const ob = (ya - dy) * ZN_Y - dx;
    for (let xa = xa0; xa < xa1; xa++) {
      const va = a.Y[oa + xa] - mA;
      const vb = b.Y[ob + xa] - mB;
      num += va * vb;
      dA += va * va;
      dB += vb * vb;
    }
  }
  const corrY = (dA > 1e-3 && dB > 1e-3) ? num / Math.sqrt(dA * dB) : 1;

  // 色度 6×6 对应平移步长
  const cdx = dx === 0 ? 0 : (dx > 0 ? ((dx + 1) >> 1) : -((-dx + 1) >> 1));
  const cdy = dy === 0 ? 0 : (dy > 0 ? ((dy + 1) >> 1) : -((-dy + 1) >> 1));
  const cya0 = cdy > 0 ? cdy : 0;
  const cya1 = cdy < 0 ? ZN_C + cdy : ZN_C;
  const cxa0 = cdx > 0 ? cdx : 0;
  const cxa1 = cdx < 0 ? ZN_C + cdx : ZN_C;
  const ccnt = (cya1 - cya0) * (cxa1 - cxa0);
  let sAcb = 0, sBcb = 0, sAcr = 0, sBcr = 0;
  for (let ya = cya0; ya < cya1; ya++) {
    const oa = ya * ZN_C;
    const ob = (ya - cdy) * ZN_C - cdx;
    for (let xa = cxa0; xa < cxa1; xa++) {
      const ia = oa + xa, ib = ob + xa;
      sAcb += a.Cb[ia]; sBcb += b.Cb[ib];
      sAcr += a.Cr[ia]; sBcr += b.Cr[ib];
    }
  }
  const mAcb = sAcb / ccnt, mBcb = sBcb / ccnt;
  const mAcr = sAcr / ccnt, mBcr = sBcr / ccnt;
  let numC = 0, dAc = 0, dBc = 0, colDiff = 0;
  for (let ya = cya0; ya < cya1; ya++) {
    const oa = ya * ZN_C;
    const ob = (ya - cdy) * ZN_C - cdx;
    for (let xa = cxa0; xa < cxa1; xa++) {
      const ia = oa + xa, ib = ob + xa;
      const acb = a.Cb[ia] - mAcb, bcb = b.Cb[ib] - mBcb;
      const acr = a.Cr[ia] - mAcr, bcr = b.Cr[ib] - mBcr;
      numC += acb * bcb + acr * bcr;
      dAc += acb * acb + acr * acr;
      dBc += bcb * bcb + bcr * bcr;
      colDiff += Math.abs(a.Cb[ia] - b.Cb[ib]) + Math.abs(a.Cr[ia] - b.Cr[ib]);
    }
  }
  const corrC = (dAc > 1e-2 && dBc > 1e-2) ? numC / Math.sqrt(dAc * dBc) : 1;
  const meanColDiff = colDiff / (ccnt * 2);
  return corrY * 0.68 + corrC * 0.32 - Math.max(0, meanColDiff - 5) * 0.015;
}

const SHIFT2_DIRS = [
  [-2, 0], [2, 0], [0, -2], [0, 2],
  [-2, -1], [-2, 1], [2, -1], [2, 1],
  [-1, -2], [1, -2], [-1, 2], [1, 2],
];

/** 平移容错相似度（先用 0 位移归一化点积极速剪枝，再在 ±maxShift 内滑窗取最优） */
function pairShiftSimilarity(aZn, bZn, maxShift = 1) {
  if (!aZn || !bZn) return -1;
  let dot0 = 0;
  const aYn = aZn.Yn, bYn = bZn.Yn;
  for (let i = 0; i < ZN_Y * ZN_Y; i++) dot0 += aYn[i] * bYn[i];
  if (dot0 < 0.35) return -1;

  let best = znccAtShift(aZn, bZn, 0, 0);
  if (maxShift >= 1) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const s = znccAtShift(aZn, bZn, dx, dy);
        if (s > best) best = s;
      }
    }
  }
  if (maxShift >= 2 && best >= 0.56) {
    for (let k = 0; k < SHIFT2_DIRS.length; k++) {
      const [dx, dy] = SHIFT2_DIRS[k];
      const s = znccAtShift(aZn, bZn, dx, dy);
      if (s > best) best = s;
    }
  }
  return best;
}

const SENSITIVITY_PRESETS = {
  strict: {
    label: '严格',
    maxArDiff: 0.08,
    maxDc: 14,
    maxShift: 1,
    minSim: 0.91,     // 建边阈值
    boundSim: 0.85,   // 簇合并最低跨簇相似度（防链式漂移）
    avgSim: 0.89,     // 簇合并跨簇平均相似度下限
  },
  normal: {
    label: '标准',
    maxArDiff: 0.12,
    maxDc: 20,
    maxShift: 1,
    minSim: 0.84,
    boundSim: 0.74,
    avgSim: 0.81,
  },
  loose: {
    label: '宽松',
    maxArDiff: 0.18,
    maxDc: 26,
    maxShift: 2,
    minSim: 0.76,
    boundSim: 0.64,
    avgSim: 0.73,
  },
};

function classifySimTier(minSim) {
  if (minSim >= 0.94) return 'exact';
  if (minSim >= 0.87) return 'high';
  return 'similar';
}

function createDuplicatesService({
  IS_WIN,
  CACHE_DIR,
  PREV_DIR,
  PREV_VERSION,
  LIGHT_N,
  sha1,
  sameRoot,
  kindOf,
  baseOfRel,
  resolveRel,
  sharpLib,
  extractEmbeddedJpeg,
  makePreview,
  sharpnessSvc,
  isPreviewPaused,
  logOp,
}) {
  let currentRoot = '';
  let cacheEntries = new Map(); // rel -> { sz, mt, v, ph, dh, col, ar, sh?, at }
  let cacheDirty = false;
  let saveTimer = null;
  let saveChain = Promise.resolve();

  // 活跃任务表（支持取消与前端轮询进度）
  const jobs = new Map(); // jobId -> jobState
  let jobSeq = 0;

  const cacheFileFor = (root) => {
    const norm = IS_WIN ? path.resolve(root).toLowerCase() : path.resolve(root);
    return path.join(CACHE_DIR, `dup-cache-${sha1(norm).slice(0, 12)}.json`);
  };

  function prevCachePathFor(rel, size, mt, kind) {
    const verTag = kind === 'heif' ? `${PREV_VERSION}_hif2` : PREV_VERSION;
    const key = sha1(`${rel}|${size}|${Math.round(mt)}|${verTag}`);
    return path.join(PREV_DIR, key + '.jpg');
  }

  function pruneCapacityAndTtl(now = Date.now()) {
    let removed = 0;
    for (const [k, v] of cacheEntries.entries()) {
      if (!v || (v.at && now - v.at > DUP_CACHE_TTL_MS)) {
        cacheEntries.delete(k);
        removed++;
      }
    }
    if (cacheEntries.size > DUP_CACHE_MAX_ENTRIES) {
      const sorted = [...cacheEntries.entries()].sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
      const dropN = cacheEntries.size - Math.floor(DUP_CACHE_MAX_ENTRIES * 0.9);
      for (let i = 0; i < dropN && i < sorted.length; i++) {
        cacheEntries.delete(sorted[i][0]);
        removed++;
      }
    }
    return removed;
  }

  async function loadCache(rootDir) {
    clearTimeout(saveTimer);
    saveTimer = null;
    currentRoot = rootDir || '';
    cacheEntries = new Map();
    cacheDirty = false;
    if (!currentRoot) return;
    try {
      const raw = await fsp.readFile(cacheFileFor(currentRoot), 'utf8');
      const data = JSON.parse(raw);
      if (data.root && !sameRoot(path.resolve(data.root), path.resolve(currentRoot))) return;
      if (data.version !== 1 || !data.entries || typeof data.entries !== 'object') return;
      const now = Date.now();
      for (const [rel, ent] of Object.entries(data.entries)) {
        if (!rel || !ent || typeof ent !== 'object') continue;
        if (ent.at && now - ent.at > DUP_CACHE_TTL_MS) continue;
        // 算法版本升级时保留旧条目里的 1:1 清晰度摘要 sh，避免重复跑耗时的清晰度分析
        if (ent.v !== FP_ALGO_VER && !ent.sh) continue;
        cacheEntries.set(rel, ent);
      }
      if (pruneCapacityAndTtl(now) > 0) scheduleSave();
    } catch {}
  }

  function scheduleSave(delayMs = 800) {
    if (!currentRoot) return;
    cacheDirty = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flushSave();
    }, delayMs);
  }

  function flushSave() {
    if (!currentRoot || !cacheDirty) return Promise.resolve();
    cacheDirty = false;
    pruneCapacityAndTtl();
    const targetRoot = currentRoot;
    const targetFile = cacheFileFor(targetRoot);
    const entriesObj = {};
    for (const [rel, ent] of cacheEntries.entries()) entriesObj[rel] = ent;
    const payload = JSON.stringify({
      version: 1,
      algo: FP_ALGO_VER,
      root: targetRoot,
      updatedAt: Date.now(),
      entries: entriesObj,
    });
    const job = saveChain.then(async () => {
      try {
        await fsp.mkdir(CACHE_DIR, { recursive: true });
        const tmp = targetFile + '.tmp';
        await fsp.writeFile(tmp, payload, 'utf8');
        await fsp.rename(tmp, targetFile);
      } catch (e) {
        console.error('重复筛选缓存写入失败:', e.message);
      }
    });
    saveChain = job.catch(() => {});
    return job;
  }

  function invalidateRels(relSet) {
    if (!relSet || !relSet.size || !cacheEntries.size) return;
    let removed = 0;
    for (const r of relSet) {
      if (cacheEntries.delete(r)) removed++;
    }
    if (removed > 0) scheduleSave(500);
  }

  /** 全库重扫后，剔除磁盘上已不存在的陈旧指纹条目 */
  function pruneMissingFromFolders(folders) {
    if (!cacheEntries.size || !Array.isArray(folders)) return 0;
    const alive = new Set();
    for (const f of folders) {
      if (!f || !Array.isArray(f.fileList)) continue;
      for (const [r] of f.fileList) alive.add(r);
    }
    let removed = 0;
    for (const r of [...cacheEntries.keys()]) {
      if (!alive.has(r)) {
        cacheEntries.delete(r);
        removed++;
      }
    }
    if (removed > 0) {
      scheduleSave(500);
      if (logOp) logOp('重复缓存', `扫描同步清理失效条目 ${removed} 项`);
    }
    return removed;
  }

  async function clearAllCaches() {
    clearTimeout(saveTimer);
    saveTimer = null;
    cacheEntries.clear();
    cacheDirty = false;
    for (const j of jobs.values()) j.aborted = true;
    jobs.clear();
    try {
      const names = await fsp.readdir(CACHE_DIR);
      for (const n of names) {
        if (/^dup-cache-[a-f0-9]+\.json(\.tmp)?$/i.test(n)) {
          try { await fsp.unlink(path.join(CACHE_DIR, n)); } catch {}
        }
      }
    } catch {}
  }

  async function getCacheStats() {
    let files = 0, bytes = 0;
    try {
      const names = await fsp.readdir(CACHE_DIR);
      for (const n of names) {
        if (/^dup-cache-[a-f0-9]+\.json$/i.test(n)) {
          try {
            const st = await fsp.stat(path.join(CACHE_DIR, n));
            files++;
            bytes += st.size;
          } catch {}
        }
      }
    } catch {}
    return { files, bytes, entries: cacheEntries.size, maxEntries: DUP_CACHE_MAX_ENTRIES };
  }

  /** 把 folder.fileList 聚合成照片组（与前端 groupFiles 规则一致，仅保留照片） */
  function buildPhotoGroups(fileList) {
    const map = new Map();
    for (const [rel, size, mt] of fileList || []) {
      const k = kindOf(rel);
      if (k !== 'jpg' && k !== 'raw' && k !== 'heif') continue;
      const base = baseOfRel(rel);
      let g = map.get(base);
      if (!g) {
        g = { base, items: [], totalSize: 0 };
        map.set(base, g);
      }
      g.items.push({ rel, size, mt, kind: k });
      g.totalSize += size || 0;
    }
    const out = [];
    for (const g of map.values()) {
      // 指纹来源优先级：jpg（sharp shrink-on-load 极快）> raw（读头抽内嵌 JPEG）> heif
      const fpItem =
        g.items.find((x) => x.kind === 'jpg') ||
        g.items.find((x) => x.kind === 'raw') ||
        g.items.find((x) => x.kind === 'heif') ||
        g.items[0];
      // 清晰度来源优先级：jpg > raw > heif（与灯箱 sharpness.js 一致）
      const sharpItem =
        g.items.find((x) => x.kind === 'jpg') ||
        g.items.find((x) => x.kind === 'raw') ||
        g.items.find((x) => x.kind === 'heif') ||
        g.items[0];
      g.fpItem = fpItem;
      g.sharpItem = sharpItem;
      out.push(g);
    }
    out.sort((a, b) => a.base.localeCompare(b.base));
    return out;
  }

  /** 为单个照片组提取（或复用缓存）视觉指纹 */
  async function getOrComputeFingerprint(photoGroup, signal) {
    const item = photoGroup.fpItem;
    const now = Date.now();
    const cached = cacheEntries.get(item.rel);
    if (
      cached &&
      cached.v === FP_ALGO_VER &&
      cached.sz === item.size &&
      Math.abs((cached.mt || 0) - Math.round(item.mt || 0)) <= 2 &&
      cached.ph && cached.dh && cached.col && cached.zn
    ) {
      cached.at = now;
      return { entry: cached, fromCache: true };
    }

    const abs = resolveRel(item.rel);
    if (!abs) return null;

    let srcBuf = null;
    // 1) 优先复用已有 640px 缩略图缓存（~35KB，零原图解码开销）
    for (const cand of photoGroup.items) {
      const pFile = prevCachePathFor(cand.rel, cand.size, cand.mt, cand.kind);
      try {
        srcBuf = await fsp.readFile(pFile);
        if (srcBuf && srcBuf.length > 500) break;
        srcBuf = null;
      } catch {
        srcBuf = null;
      }
    }

    // 2) 未命中已有缩略图，按格式走最轻路径
    if (!srcBuf) {
      if (item.kind === 'jpg') {
        // Windows 读入 Buffer 避免 libvips 文件句柄残留；macOS 直接读或传路径都快
        srcBuf = IS_WIN ? await fsp.readFile(abs) : abs;
      } else if (item.kind === 'raw') {
        srcBuf = await extractEmbeddedJpeg(abs, 3 * 1024 * 1024);
        if (!srcBuf && makePreview) {
          const r = await makePreview(abs, item.rel, signal, true);
          if (r && r.file) srcBuf = await fsp.readFile(r.file);
        }
      } else if (item.kind === 'heif') {
        if (makePreview) {
          const r = await makePreview(abs, item.rel, signal, true);
          if (r && r.file) srcBuf = await fsp.readFile(r.file);
        }
        if (!srcBuf) srcBuf = await fsp.readFile(abs);
      }
    }

    if (!srcBuf) return null;

    const img = sharpLib(srcBuf, { failOn: 'none' });
    let ar = 1;
    try {
      const meta = await img.metadata();
      let w = meta.width || 0, h = meta.height || 0;
      if (meta.orientation >= 5 && meta.orientation <= 8) { const t = w; w = h; h = t; }
      if (w > 0 && h > 0) ar = w / h;
    } catch {}

    const rgb32 = await sharpLib(srcBuf, { failOn: 'none' })
      .rotate()
      .resize(DCT_N, DCT_N, { fit: 'fill', kernel: 'cubic' })
      .removeAlpha()
      .raw()
      .toBuffer();

    if (!rgb32 || rgb32.length < DCT_N * DCT_N * 3) return null;

    const fp = computeFingerprintFromRgb32(rgb32, ar);
    const prevSh = (cached && cached.sz === item.size && Math.abs((cached.mt || 0) - Math.round(item.mt || 0)) <= 2) ? cached.sh : undefined;
    const entry = {
      sz: item.size,
      mt: Math.round(item.mt || 0),
      v: FP_ALGO_VER,
      ph: fp.ph,
      dh: fp.dh,
      col: fp.col,
      zn: fp.zn,
      ar: fp.ar,
      at: now,
    };
    if (prevSh) entry.sh = prevSh;
    cacheEntries.set(item.rel, entry);
    scheduleSave();
    return { entry, fromCache: false };
  }

  /** 为命中相似组的单张照片获取（或计算）1:1 清晰度摘要 */
  async function getOrComputeSharpness(photoGroup) {
    const item = photoGroup.sharpItem;
    const fpItem = photoGroup.fpItem;
    const now = Date.now();

    // 清晰度摘要挂在 sharpItem（通常与 fpItem 相同）的缓存项里，避免重复创建 key
    const existing = cacheEntries.get(item.rel);
    if (
      existing &&
      existing.sh &&
      existing.sh.v === SHARP_SUMMARY_VER &&
      existing.sz === item.size &&
      Math.abs((existing.mt || 0) - Math.round(item.mt || 0)) <= 2
    ) {
      existing.at = now;
      return { sh: existing.sh, fromCache: true };
    }

    const abs = resolveRel(item.rel);
    if (!abs || !sharpnessSvc) return null;

    let res = null;
    try {
      res = await sharpnessSvc.analyzeFile(abs);
    } catch {
      res = null;
    }
    if (!res || typeof res.score !== 'number') return null;

    const summary = {
      v: SHARP_SUMMARY_VER,
      sc: res.score,
      gr: res.grade || '',
      md: res.mode || 'frame',
      bf: res.backFocus ? 1 : 0,
      mo: res.motionSuspected ? 1 : 0,
      dir: res.motionDir || '',
      w: typeof res.bestW === 'number' ? res.bestW : 0,
    };

    const target = cacheEntries.get(item.rel);
    if (target && target.sz === item.size) {
      target.sh = summary;
      target.at = now;
    } else if (item.rel === fpItem.rel) {
      // 通常已存在，兜底不丢
      cacheEntries.set(item.rel, {
        ...(target || {}),
        sz: item.size,
        mt: Math.round(item.mt || 0),
        v: (target && target.v) || FP_ALGO_VER,
        sh: summary,
        at: now,
      });
    } else {
      // 罕见情况：fpItem 与 sharpItem 不同
      cacheEntries.set(item.rel, {
        sz: item.size,
        mt: Math.round(item.mt || 0),
        v: FP_ALGO_VER,
        sh: summary,
        at: now,
      });
    }
    scheduleSave();
    return { sh: summary, fromCache: false };
  }

  /** 平移容错 ZNCC + 有界凝聚聚类（抗手持连拍 5%~16% 构图微移，同时防链式漂移） */
  function clusterFingerprints(fpList, level = 'normal') {
    const preset = SENSITIVITY_PRESETS[level] || SENSITIVITY_PRESETS.normal;
    // 预解析特征，加速 N² 比对
    const parsed = fpList.map((item) => ({
      ...item,
      ph64: parseHex64(item.entry.ph),
      dh64: parseHex64(item.entry.dh),
      ycc: parseColorYCbCr(item.entry.col),
      zn: parseZnFeature(item.entry.zn),
      ar: item.entry.ar || 1,
    }));

    const n = parsed.length;
    if (n < 2) return [];

    // 1) 构建所有满足 minSim 的相似边，并按相似度从高到低排序
    const edges = [];
    const simCache = new Map();
    const keyOf = (i, j) => (i < j ? i * n + j : j * n + i);
    const getSim = (i, j) => {
      if (i === j) return 1;
      const k = keyOf(i, j);
      const cached = simCache.get(k);
      if (cached !== undefined) return cached;
      const a = parsed[i];
      const b = parsed[j];
      let s = -1;
      if (Math.abs(a.ar - b.ar) <= preset.maxArDiff && colorDistance(a.ycc, b.ycc) <= preset.maxDc) {
        s = pairShiftSimilarity(a.zn, b.zn, preset.maxShift);
      }
      simCache.set(k, s);
      return s;
    };

    for (let i = 0; i < n; i++) {
      const a = parsed[i];
      if (!a.zn) continue;
      for (let j = i + 1; j < n; j++) {
        const b = parsed[j];
        if (!b.zn) continue;
        if (Math.abs(a.ar - b.ar) > preset.maxArDiff) continue;
        if (colorDistance(a.ycc, b.ycc) > preset.maxDc) continue;
        const s = pairShiftSimilarity(a.zn, b.zn, preset.maxShift);
        if (s >= preset.minSim) {
          simCache.set(i * n + j, s);
          edges.push({ i, j, s });
        }
      }
    }
    if (!edges.length) return [];

    edges.sort((a, b) => b.s - a.s || a.i - b.i || a.j - b.j);

    // 2) 有界平均链接凝聚：
    //    合并两簇时要求：
    //      a) 跨簇所有成员对相似度均 >= boundSim（彻底防单链滚雪球漂移）；
    //      b) 跨簇平均相似度 >= avgSim（确保整组紧凑）。
    const compOf = new Int32Array(n);
    const comps = new Array(n);
    for (let i = 0; i < n; i++) {
      compOf[i] = i;
      comps[i] = [i];
    }

    for (let e = 0; e < edges.length; e++) {
      const { i, j } = edges[e];
      let ci = compOf[i];
      let cj = compOf[j];
      if (ci === cj) continue;

      const mi = comps[ci];
      const mj = comps[cj];
      let sumS = 0;
      let ok = true;

      outer:
      for (let aIdx = 0; aIdx < mi.length; aIdx++) {
        const ia = mi[aIdx];
        for (let bIdx = 0; bIdx < mj.length; bIdx++) {
          const s = getSim(ia, mj[bIdx]);
          if (s < preset.boundSim) { ok = false; break outer; }
          sumS += s;
        }
      }

      const avgS = sumS / (mi.length * mj.length);
      if (!ok || avgS < preset.avgSim) continue;

      // 合并较小簇到较大簇
      if (mi.length < mj.length) {
        const tmp = ci; ci = cj; cj = tmp;
      }
      const dst = comps[ci];
      const src = comps[cj];
      for (let k = 0; k < src.length; k++) {
        const idx = src[k];
        compOf[idx] = ci;
        dst.push(idx);
      }
      comps[cj] = null;
    }

    // 3) 为每个 >=2 张的簇选出中心帧（Medoid：到组内其他成员平均相似度最高），
    //    并计算成员相对中心帧的相似度与整组相似等级
    const dupGroups = [];
    for (let c = 0; c < n; c++) {
      const idxs = comps[c];
      if (!idxs || idxs.length < 2) continue;
      // 按文件名排序保证稳定输出与前端顺序一致
      idxs.sort((a, b) => a - b);

      let medoidIdx = idxs[0];
      let bestSumSim = -Infinity;
      if (idxs.length > 2) {
        for (let aPos = 0; aPos < idxs.length; aPos++) {
          const ia = idxs[aPos];
          let sum = 0;
          for (let bPos = 0; bPos < idxs.length; bPos++) {
            if (aPos === bPos) continue;
            sum += getSim(ia, idxs[bPos]);
          }
          if (sum > bestSumSim) {
            bestSumSim = sum;
            medoidIdx = ia;
          }
        }
      }

      const center = parsed[medoidIdx];
      let minSim = 1;
      let maxDp = 0, maxDd = 0;
      const members = idxs.map((idx) => {
        const p = parsed[idx];
        const sim = idx === medoidIdx ? 1 : Math.max(0, getSim(idx, medoidIdx));
        const dp = idx === medoidIdx ? 0 : hamming64(p.ph64, center.ph64);
        const dd = idx === medoidIdx ? 0 : hamming64(p.dh64, center.dh64);
        const dc = idx === medoidIdx ? 0 : colorDistance(p.ycc, center.ycc);
        if (sim < minSim) minSim = sim;
        if (dp > maxDp) maxDp = dp;
        if (dd > maxDd) maxDd = dd;
        return {
          base: p.group.base,
          fpRel: p.group.fpItem.rel,
          sharpRel: p.group.sharpItem.rel,
          totalSize: p.group.totalSize,
          sim: Math.round(sim * 1000) / 1000,
          dp,
          dd,
          dc: Math.round(dc * 10) / 10,
          sharpness: null,
          _group: p.group,
        };
      });

      const tier = classifySimTier(minSim);
      dupGroups.push({
        id: parsed[idxs[0]].group.base,
        tier,
        maxDp,
        maxDd,
        members,
      });
    }

    // 各组按首张文件名（拍摄时间线）排序
    dupGroups.sort((a, b) => a.id.localeCompare(b.id));
    return dupGroups;
  }

  function sortGroupMembersBySharpness(group) {
    group.members.sort((a, b) => {
      const sa = a.sharpness;
      const sb = b.sharpness;
      const hasA = !!(sa && typeof sa.sc === 'number');
      const hasB = !!(sb && typeof sb.sc === 'number');
      if (hasA !== hasB) return hasB ? 1 : -1;
      if (hasA && hasB) {
        if (sb.sc !== sa.sc) return sb.sc - sa.sc;
        const penA = (sa.bf ? 1 : 0) + (sa.mo ? 1 : 0);
        const penB = (sb.bf ? 1 : 0) + (sb.mo ? 1 : 0);
        if (penA !== penB) return penA - penB;
        if (sa.w && sb.w && sa.w !== sb.w) return sa.w - sb.w;
      }
      return a.base.localeCompare(b.base);
    });
  }

  function serializeGroups(dupGroups) {
    return dupGroups.map((g) => ({
      id: g.id,
      tier: g.tier,
      count: g.members.length,
      totalBytes: g.members.reduce((a, m) => a + (m.totalSize || 0), 0),
      members: g.members.map((m, idx) => ({
        base: m.base,
        sharpRel: m.sharpRel,
        size: m.totalSize,
        dp: m.dp,
        dd: m.dd,
        isBest: idx === 0 && !!(m.sharpness && typeof m.sharpness.sc === 'number'),
        sharpness: m.sharpness
          ? {
            score: m.sharpness.sc,
            grade: m.sharpness.gr,
            mode: m.sharpness.md,
            backFocus: !!m.sharpness.bf,
            motionSuspected: !!m.sharpness.mo,
            motionDir: m.sharpness.dir || '',
            bestW: m.sharpness.w || 0,
          }
          : null,
      })),
    }));
  }

  function buildJobSnapshot(job) {
    const groups = job.groups ? serializeGroups(job.groups) : [];
    let dupPhotos = 0;
    let redundantPhotos = 0;
    let redundantBytes = 0;
    for (const g of groups) {
      dupPhotos += g.count;
      redundantPhotos += Math.max(0, g.count - 1);
      for (let i = 1; i < g.members.length; i++) redundantBytes += g.members[i].size || 0;
    }
    return {
      ok: true,
      jobId: job.id,
      folderRel: job.folderRel,
      level: job.level,
      status: job.status, // running | done | cancelled | error
      phase: job.phase,   // fingerprint | cluster | sharpness | done
      error: job.error || null,
      totalPhotos: job.totalPhotos,
      fpDone: job.fpDone,
      fpTotal: job.fpTotal,
      fpCacheHits: job.fpCacheHits,
      sharpDone: job.sharpDone,
      sharpTotal: job.sharpTotal,
      sharpCacheHits: job.sharpCacheHits,
      elapsedMs: job.finishedAt ? (job.finishedAt - job.startedAt) : (Date.now() - job.startedAt),
      groupCount: groups.length,
      dupPhotos,
      redundantPhotos,
      redundantBytes,
      groups,
    };
  }

  /** 启动或运行指定文件夹的重复照片分析任务 */
  function startFolderJob(folder, level = 'normal') {
    if (!sharpLib) {
      return { ok: false, error: '当前环境未安装 sharp，无法进行视觉指纹分析（请运行 npm i sharp）' };
    }
    if (!folder || !Array.isArray(folder.fileList)) {
      return { ok: false, error: '未找到目标文件夹' };
    }
    const presetKey = SENSITIVITY_PRESETS[level] ? level : 'normal';

    // 取消同一文件夹之前的在跑任务，避免重复占用 CPU
    for (const [id, old] of jobs.entries()) {
      if (old.status === 'running' && old.folderRel === folder.rel) {
        old.aborted = true;
        old.ac.abort();
        old.status = 'cancelled';
      }
      // 顺手清理超过 10 分钟的历史任务快照
      if (old.status !== 'running' && Date.now() - (old.finishedAt || old.startedAt) > 10 * 60 * 1000) {
        jobs.delete(id);
      }
    }

    const photoGroups = buildPhotoGroups(folder.fileList);
    const jobId = `dup_${++jobSeq}_${Date.now().toString(36)}`;
    const job = {
      id: jobId,
      folderRel: folder.rel,
      level: presetKey,
      status: 'running',
      phase: 'fingerprint',
      error: null,
      aborted: false,
      ac: new AbortController(),
      startedAt: Date.now(),
      finishedAt: 0,
      totalPhotos: photoGroups.length,
      fpDone: 0,
      fpTotal: photoGroups.length,
      fpCacheHits: 0,
      sharpDone: 0,
      sharpTotal: 0,
      sharpCacheHits: 0,
      groups: null,
    };
    jobs.set(jobId, job);

    // 异步后台跑两级漏斗（前端轮询 /api/duplicates/status 拿实时进度与增量结果）
    (async () => {
      try {
        if (!photoGroups.length) {
          job.groups = [];
          job.phase = 'done';
          job.status = 'done';
          job.finishedAt = Date.now();
          return;
        }

        // ---- 阶段 1：并发提取视觉指纹（优先复用缓存 & 已有缩略图）
        const fpList = new Array(photoGroups.length);
        const fpConc = Math.max(2, Math.min(4, LIGHT_N || 2));
        let cursor = 0;

        const runFpWorker = async () => {
          while (cursor < photoGroups.length) {
            if (job.aborted) return;
            while (isPreviewPaused && isPreviewPaused() && !job.aborted) {
              await new Promise((r) => setTimeout(r, 300));
            }
            if (job.aborted) return;
            const idx = cursor++;
            const g = photoGroups[idx];
            try {
              const r = await getOrComputeFingerprint(g, job.ac.signal);
              if (r && r.entry) {
                fpList[idx] = { group: g, entry: r.entry };
                if (r.fromCache) job.fpCacheHits++;
              }
            } catch {}
            job.fpDone++;
          }
        };
        await Promise.all(Array.from({ length: fpConc }, runFpWorker));
        if (job.aborted) { job.status = 'cancelled'; job.finishedAt = Date.now(); return; }

        // ---- 阶段 2：瞬时聚类（毫秒级）
        job.phase = 'cluster';
        const validFps = fpList.filter(Boolean);
        const dupGroups = clusterFingerprints(validFps, presetKey);
        job.groups = dupGroups;

        // 预先填充已有缓存的清晰度分数，首屏即可立显
        const toScore = [];
        for (const dg of dupGroups) {
          for (const m of dg.members) {
            const cached = cacheEntries.get(m.sharpRel);
            if (
              cached &&
              cached.sh &&
              cached.sh.v === SHARP_SUMMARY_VER &&
              cached.sz === m._group.sharpItem.size &&
              Math.abs((cached.mt || 0) - Math.round(m._group.sharpItem.mt || 0)) <= 2
            ) {
              m.sharpness = cached.sh;
              job.sharpCacheHits++;
              job.sharpDone++;
            } else {
              toScore.push({ dg, m });
            }
          }
          sortGroupMembersBySharpness(dg);
        }
        job.sharpTotal = job.sharpDone + toScore.length;

        // ---- 阶段 3：仅对命中相似组的照片计算 1:1 清晰度并重排
        if (toScore.length && sharpnessSvc) {
          job.phase = 'sharpness';
          const sharpConc = Math.max(1, Math.min(2, LIGHT_N || 2));
          let scIdx = 0;

          const runSharpWorker = async () => {
            while (scIdx < toScore.length) {
              if (job.aborted) return;
              while (isPreviewPaused && isPreviewPaused() && !job.aborted) {
                await new Promise((r) => setTimeout(r, 400));
              }
              if (job.aborted) return;
              const task = toScore[scIdx++];
              try {
                const r = await getOrComputeSharpness(task.m._group);
                if (r && r.sh) {
                  task.m.sharpness = r.sh;
                  if (r.fromCache) job.sharpCacheHits++;
                  sortGroupMembersBySharpness(task.dg);
                }
              } catch {}
              job.sharpDone++;
            }
          };
          await Promise.all(Array.from({ length: sharpConc }, runSharpWorker));
        }

        if (job.aborted) { job.status = 'cancelled'; job.finishedAt = Date.now(); return; }

        // 同步清理本文件夹中已删文件的残留缓存
        const folderRelSet = new Set((folder.fileList || []).map(([r]) => r));
        const prefix = folder.rel === '.' ? '' : (folder.rel + '/');
        let stalePruned = 0;
        for (const cachedRel of [...cacheEntries.keys()]) {
          const inThisFolder = prefix
            ? cachedRel.startsWith(prefix)
            : !cachedRel.includes('/');
          if (inThisFolder && !folderRelSet.has(cachedRel)) {
            cacheEntries.delete(cachedRel);
            stalePruned++;
          }
        }
        if (stalePruned > 0) scheduleSave(300);

        job.phase = 'done';
        job.status = 'done';
        job.finishedAt = Date.now();
        flushSave();

        if (logOp) {
          const ms = job.finishedAt - job.startedAt;
          logOp('重复筛选', `${folder.rel} [${presetKey}]: ${photoGroups.length} 张 → ${dupGroups.length} 组相似 (${job.sharpTotal} 张参与清晰度, 指纹缓存命中 ${job.fpCacheHits}/${photoGroups.length}, 耗时 ${(ms / 1000).toFixed(2)}s)`);
        }
      } catch (e) {
        if (job.aborted) {
          job.status = 'cancelled';
        } else {
          job.status = 'error';
          job.error = String((e && e.message) || e);
        }
        job.finishedAt = Date.now();
      }
    })();

    return buildJobSnapshot(job);
  }

  function getJobStatus(jobId) {
    const job = jobs.get(jobId);
    if (!job) return null;
    return buildJobSnapshot(job);
  }

  function cancelJob(jobId) {
    const job = jobs.get(jobId);
    if (!job) return false;
    job.aborted = true;
    try { job.ac.abort(); } catch {}
    if (job.status === 'running') {
      job.status = 'cancelled';
      job.finishedAt = Date.now();
    }
    return true;
  }

  return {
    loadCache,
    invalidateRels,
    pruneMissingFromFolders,
    clearAllCaches,
    getCacheStats,
    startFolderJob,
    getJobStatus,
    cancelJob,
  };
}

module.exports = {
  createDuplicatesService,
  computeFingerprintFromRgb32,
  hamming64,
  parseHex64,
  colorDistance,
  parseColorYCbCr,
  SENSITIVITY_PRESETS,
};
