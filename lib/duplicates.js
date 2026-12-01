/**
 * 重复 / 相似照片筛选服务（低开销两级漏斗 + 选择性 1:1 清晰度排序 + 自清理轻缓存）
 *
 * 设计要点：
 *   1) 按照片组（base）去重：同名 RAW + JPG 属于同一张照片，不会被误判为重复。
 *   2) 第一级（极低开销指纹）：优先复用已有 640px 缩略图缓存；未命中时直接用 sharp
 *      以 shrink-on-load 解码为 32×32（RAW 仅抽文件头内嵌 JPEG 预览），一次解码同时算出：
 *      - 64-bit pHash（32×32 -> 8×8 2D-DCT 低频结构，抗微移/轻裁切）
 *      - 64-bit dHash（9×8 水平梯度，抗曝光亮度变化）
 *      - 2×2 分区颜色特征（12 字节 RGB，比对色度为主 + 轻量亮度，防止不同场景撞哈希）
 *      - 旋转修正后的宽高比 ar（横竖图直接跳过）
 *   3) 防链式漂移聚类（Anchor/Leader Clustering）：按拍摄顺序以组内锚点比对，
 *      确保每张入选照片都与组锚点真相似，避免单链 Union-Find 滚雪球合并几十张不同照片。
 *   4) 第二级（按需 1:1 清晰度评分）：仅对命中相似组的照片调用 sharpnessSvc.analyzeFile，
 *      独一无二的照片零开销跳过；每组内自动将最清晰的排在第一位。
 *   5) 轻缓存与自动清理：每照片约 160~220 字节纯 JSON，支持删除同步清理、重扫清理失效项、
 *      mtime/size 变更自动失效、容量上限 LRU 淘汰与 90 天过期回收，并接入全局「清空缓存」。
 */
'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const FP_ALGO_VER = 'v1';
const SHARP_SUMMARY_VER = 'v6';
const DUP_CACHE_MAX_ENTRIES = 30000;          // 单库上限约 3 万条（~5-6 MiB）
const DUP_CACHE_TTL_MS = 90 * 24 * 3600 * 1000; // 90 天未访问自动回收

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

  return {
    ph: formatHex64(pHi, pLo),
    dh: formatHex64(dHi, dLo),
    col: Buffer.from(col).toString('hex'),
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

const SENSITIVITY_PRESETS = {
  strict: {
    label: '严格',
    maxArDiff: 0.08,
    match: (dp, dd, dc) => (dp <= 6 && dd <= 10 && dc <= 10) || (dp + dd <= 12 && dc <= 12),
  },
  normal: {
    label: '标准',
    maxArDiff: 0.12,
    match: (dp, dd, dc) =>
      (dp <= 10 && dd <= 14 && dc <= 16) ||
      (dp <= 8 && dd <= 18 && dc <= 14) ||
      (dp + dd <= 20 && dc <= 14),
  },
  loose: {
    label: '宽松',
    maxArDiff: 0.18,
    match: (dp, dd, dc) =>
      (dp <= 14 && dd <= 18 && dc <= 22) ||
      (dp <= 11 && dd <= 22 && dc <= 20) ||
      (dp + dd <= 28 && dc <= 18),
  },
};

function classifyPairTier(dp, dd, dc) {
  if (dp <= 2 && dd <= 4 && dc <= 4) return 'exact';
  if (dp <= 7 && dd <= 11 && dc <= 11) return 'high';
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
        if (ent.v !== FP_ALGO_VER) continue;
        if (ent.at && now - ent.at > DUP_CACHE_TTL_MS) continue;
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
      cached.ph && cached.dh && cached.col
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

  /** 防链式漂移的锚点聚类（Anchor Clustering） */
  function clusterFingerprints(fpList, level = 'normal') {
    const preset = SENSITIVITY_PRESETS[level] || SENSITIVITY_PRESETS.normal;
    // 预解析二进制特征，加速 N² 比对
    const parsed = fpList.map((item) => ({
      ...item,
      ph64: parseHex64(item.entry.ph),
      dh64: parseHex64(item.entry.dh),
      ycc: parseColorYCbCr(item.entry.col),
      ar: item.entry.ar || 1,
    }));

    const clusters = []; // { anchor, members: [{ item, dp, dd, dc, dist, tier }] }
    for (const p of parsed) {
      let bestCluster = null;
      let bestDist = Infinity;
      let bestMetrics = null;

      for (let c = 0; c < clusters.length; c++) {
        const a = clusters[c].anchor;
        if (Math.abs(p.ar - a.ar) > preset.maxArDiff) continue;
        const dp = hamming64(p.ph64, a.ph64);
        if (dp > 16) continue; // 快速剪枝
        const dd = hamming64(p.dh64, a.dh64);
        if (dd > 24) continue;
        const dc = colorDistance(p.ycc, a.ycc);
        if (!preset.match(dp, dd, dc)) continue;
        const dist = dp * 1.35 + dd + dc * 0.55;
        if (dist < bestDist) {
          bestDist = dist;
          bestCluster = clusters[c];
          bestMetrics = { dp, dd, dc, dist, tier: classifyPairTier(dp, dd, dc) };
        }
      }

      if (bestCluster) {
        bestCluster.members.push({ item: p, ...bestMetrics });
      } else {
        clusters.push({
          anchor: p,
          members: [{ item: p, dp: 0, dd: 0, dc: 0, dist: 0, tier: 'exact' }],
        });
      }
    }

    const dupGroups = [];
    for (const cl of clusters) {
      if (cl.members.length < 2) continue;
      // 评估组整体相似等级
      let maxDp = 0, maxDd = 0, maxDc = 0;
      for (let i = 1; i < cl.members.length; i++) {
        const m = cl.members[i];
        if (m.dp > maxDp) maxDp = m.dp;
        if (m.dd > maxDd) maxDd = m.dd;
        if (m.dc > maxDc) maxDc = m.dc;
      }
      const tier = classifyPairTier(maxDp, maxDd, maxDc);
      dupGroups.push({
        id: cl.anchor.group.base,
        tier,
        maxDp,
        maxDd,
        members: cl.members.map((m) => ({
          base: m.item.group.base,
          fpRel: m.item.group.fpItem.rel,
          sharpRel: m.item.group.sharpItem.rel,
          totalSize: m.item.group.totalSize,
          dp: m.dp,
          dd: m.dd,
          dc: Math.round(m.dc * 10) / 10,
          sharpness: null,
          _group: m.item.group,
        })),
      });
    }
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
