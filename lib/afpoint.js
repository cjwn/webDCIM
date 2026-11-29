/**
 * 零依赖原生 MakerNote 机身对焦点解析模块
 *
 * 支持品牌（实测验证）：
 *   - SONY      : MakerNote 0x2027 (FocusLocation: [imgW, imgH, x, y])
 *   - Panasonic : MakerNote 0x004d (AFPointPosition: [xRat, yRat])
 *   - Canon     : MakerNote 0x0026 (AFInfo2: 兼容 EOS R 无反与 DSLR)
 *   - Nikon     : MakerNote 0x00b7 (AFInfo2: 兼容 Z 系列 ver 03xx / 04xx)
 *   - Fujifilm  : MakerNote 0x1023 (FocusPixel: [x, y])
 *   - Olympus   : MakerNote 0x2020 -> 0x0304 (AFAreas: [x1, y1, x2, y2] / 255)
 *
 * 返回值（均已按 EXIF Orientation 映射到旋转后的正向归一化坐标 0..1）：
 *   {
 *     x: number,       // 对焦点中心 X (0..1)
 *     y: number,       // 对焦点中心 Y (0..1)
 *     w: number,       // 对焦框归一化宽 (0..1，若机身仅给点坐标则按默认框 0.06)
 *     h: number,       // 对焦框归一化高 (0..1)
 *     brand: string,   // 品牌名
 *     model: string,   // 机身型号
 *     hasBox: boolean, // 机身是否直接提供了对焦框宽高
 *   } | null
 */
'use strict';

function mapOrientation(x, y, w, h, orient) {
  switch (orient) {
    case 2: return { x: 1 - x, y, w, h };
    case 3: return { x: 1 - x, y: 1 - y, w, h };
    case 4: return { x, y: 1 - y, w, h };
    case 5: return { x: y, y: x, w: h, h: w };
    case 6: return { x: 1 - y, y: x, w: h, h: w };
    case 7: return { x: 1 - y, y: 1 - x, w: h, h: w };
    case 8: return { x: y, y: 1 - x, w: h, h: w };
    default: return { x, y, w, h };
  }
}

function clamp01(v) {
  return v < 0 ? 0 : (v > 1 ? 1 : v);
}

function findTiffBase(buf) {
  const exifIdx = buf.indexOf('Exif\0\0', 0, 'latin1');
  if (exifIdx >= 0 && exifIdx + 14 < buf.length) {
    const b = exifIdx + 6;
    const m = buf.toString('ascii', b, b + 2);
    if ((m === 'II' && buf.readUInt16LE(b + 2) === 42) || (m === 'MM' && buf.readUInt16BE(b + 2) === 42)) {
      return b;
    }
  }
  // 兜底：直接从文件头（TIFF/ARW/NEF/DNG/RW2 等）或前 128KB 内找标准 TIFF 头
  const limit = Math.min(buf.length - 12, 131072);
  for (let i = 0; i < limit; i++) {
    const c0 = buf[i], c1 = buf[i + 1];
    if (c0 === 0x49 && c1 === 0x49 && buf[i + 2] === 0x2a && buf[i + 3] === 0x00) return i;
    if (c0 === 0x4d && c1 === 0x4d && buf[i + 2] === 0x00 && buf[i + 3] === 0x2a) return i;
  }
  return -1;
}

function makeReaders(buf, le) {
  const inRange = (o, n) => o >= 0 && o + n <= buf.length;
  return {
    u16: (o) => inRange(o, 2) ? (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o)) : 0,
    i16: (o) => inRange(o, 2) ? (le ? buf.readInt16LE(o) : buf.readInt16BE(o)) : 0,
    u32: (o) => inRange(o, 4) ? (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o)) : 0,
    i32: (o) => inRange(o, 4) ? (le ? buf.readInt32LE(o) : buf.readInt32BE(o)) : 0,
  };
}

function readIfd(buf, absOff, le) {
  if (absOff < 0 || absOff + 2 > buf.length) return {};
  const R = makeReaders(buf, le);
  const cnt = R.u16(absOff);
  if (cnt <= 0 || cnt > 512) return {};
  const out = {};
  for (let i = 0; i < cnt; i++) {
    const e = absOff + 2 + i * 12;
    if (e + 12 > buf.length) break;
    const tag = R.u16(e);
    out[tag] = {
      type: R.u16(e + 2),
      num: R.u32(e + 4),
      val: R.u32(e + 8),
      rawOff: e + 8,
    };
  }
  return out;
}

function readAscii(buf, base, ent) {
  if (!ent || !ent.num || ent.num > 256) return '';
  const o = ent.num <= 4 ? ent.rawOff : base + ent.val;
  if (o < 0 || o + ent.num > buf.length) return '';
  return buf.toString('ascii', o, o + ent.num).replace(/\0+$/, '').trim();
}

function readIntTag(buf, le, ent) {
  if (!ent) return 0;
  const R = makeReaders(buf, le);
  return ent.type === 3 ? R.u16(ent.rawOff) : ent.val;
}

/**
 * 从包含 EXIF/MakerNote 的图像 Buffer 中提取机身对焦点
 * @param {Buffer} buf 至少包含前 128KB~256KB 的图像字节（JPEG 或 RAW 均可）
 * @param {number} [imgW] 可选：未旋转原图宽（用于 Fujifilm FocusPixel 等需图像尺寸的机型）
 * @param {number} [imgH] 可选：未旋转原图高
 */
function extractAfPointFromBuffer(buf, imgW = 0, imgH = 0) {
  if (!buf || buf.length < 64) return null;
  const base = findTiffBase(buf);
  if (base < 0) return null;
  const le = buf[base] === 0x49; // 'II'
  const R = makeReaders(buf, le);

  const ifd0Off = R.u32(base + 4);
  const ifd0 = readIfd(buf, base + ifd0Off, le);
  const exifPtr = ifd0[0x8769];
  if (!exifPtr) return null;
  const exifIfd = readIfd(buf, base + exifPtr.val, le);
  const mn = exifIfd[0x927c];
  if (!mn || mn.num < 16) return null;

  const make = readAscii(buf, base, ifd0[0x010f]);
  const model = readAscii(buf, base, ifd0[0x0110]);
  const makeU = make.toUpperCase();
  const orient = readIntTag(buf, le, ifd0[0x0112]) || 1;
  const exW = readIntTag(buf, le, exifIfd[0xa002]) || imgW || 0;
  const exH = readIntTag(buf, le, exifIfd[0xa003]) || imgH || 0;
  const mnStart = base + mn.val;
  if (mnStart < 0 || mnStart + 16 >= buf.length) return null;

  let raw = null; // { x, y, w, h, hasBox, brand }

  // 1) SONY: Tag 0x2027 FocusLocation = [imgW, imgH, x, y]
  if (makeU.includes('SONY')) {
    const start = buf.toString('ascii', mnStart, mnStart + 9) === 'SONY DSC ' ? mnStart + 12 : mnStart;
    const mnIfd = readIfd(buf, start, le);
    const e = mnIfd[0x2027];
    if (e && e.num >= 4) {
      const o = base + e.val;
      const w0 = R.u16(o), h0 = R.u16(o + 2), px = R.u16(o + 4), py = R.u16(o + 6);
      if (w0 > 100 && h0 > 100 && px > 0 && px < w0 && py > 0 && py < h0) {
        raw = { x: px / w0, y: py / h0, w: 0.06, h: 0.06, hasBox: false, brand: 'Sony' };
      }
    }
  }

  // 2) Panasonic / Leica: Tag 0x004d AFPointPosition = 2 * RATIONAL [x, y]
  else if (makeU.includes('PANASONIC') || makeU.includes('LEICA')) {
    const hasHdr = buf.toString('ascii', mnStart, mnStart + 9) === 'Panasonic';
    const mnIfd = readIfd(buf, hasHdr ? mnStart + 12 : mnStart, le);
    const e = mnIfd[0x004d];
    if (e && e.num >= 2) {
      const o = base + e.val;
      const xn = R.u32(o), xd = R.u32(o + 4);
      const yn = R.u32(o + 8), yd = R.u32(o + 12);
      if (xd > 0 && yd > 0) {
        const fx = xn / xd, fy = yn / yd;
        // 过滤无效 sentinel（如 0xffffffff / 256）以及 (0,0)
        if (fx > 0.002 && fx < 0.998 && fy > 0.002 && fy < 0.998) {
          raw = { x: fx, y: fy, w: 0.06, h: 0.06, hasBox: false, brand: makeU.includes('LEICA') ? 'Leica' : 'Panasonic' };
        }
      }
    }
  }

  // 3) Canon: Tag 0x0026 AFInfo2
  else if (makeU.includes('CANON')) {
    const mnIfd = readIfd(buf, mnStart, le);
    const e = mnIfd[0x0026];
    if (e && e.num >= 16) {
      const o = base + e.val;
      const N = R.u16(o + 4);
      const valid = R.u16(o + 6);
      const afW = R.u16(o + 12) || R.u16(o + 8);
      const afH = R.u16(o + 14) || R.u16(o + 10);
      if (N > 0 && N <= 8192 && valid > 0 && afW > 100 && afH > 100 && e.num >= 8 + 4 * N) {
        const maskWords = Math.ceil(N / 16);
        const inFocusOff = 8 + 4 * N;
        const selOff = inFocusOff + maskWords;
        const primOff = selOff + maskWords;

        // 优先取 PrimaryAFPoint，其次取第一个 AFPointsInFocus / AFPointsSelected，最后取 index 0
        let pickIdx = -1;
        if (primOff < e.num) {
          const p = R.u16(o + primOff * 2);
          if (p < N) pickIdx = p;
        }
        const findFirstBit = (wordStart) => {
          if (wordStart + maskWords > e.num) return -1;
          for (let w = 0; w < maskWords; w++) {
            const bits = R.u16(o + (wordStart + w) * 2);
            if (!bits) continue;
            for (let b = 0; b < 16; b++) {
              if (bits & (1 << b)) {
                const idx = w * 16 + b;
                if (idx < N) return idx;
              }
            }
          }
          return -1;
        };
        if (pickIdx < 0) pickIdx = findFirstBit(inFocusOff);
        if (pickIdx < 0) pickIdx = findFirstBit(selOff);
        if (pickIdx < 0) pickIdx = 0;

        const aw = R.i16(o + (8 + pickIdx) * 2);
        const ah = R.i16(o + (8 + N + pickIdx) * 2);
        const ax = R.i16(o + (8 + 2 * N + pickIdx) * 2);
        const ay = R.i16(o + (8 + 3 * N + pickIdx) * 2);
        const fx = (afW * 0.5 + ax) / afW;
        const fy = (afH * 0.5 - ay) / afH;
        const fw = aw > 0 ? Math.min(0.35, Math.max(0.03, aw / afW)) : 0.06;
        const fh = ah > 0 ? Math.min(0.35, Math.max(0.03, ah / afH)) : 0.06;
        if (fx > 0.002 && fx < 0.998 && fy > 0.002 && fy < 0.998) {
          raw = { x: fx, y: fy, w: fw, h: fh, hasBox: aw > 0 && ah > 0, brand: 'Canon' };
        }
      }
    }
  }

  // 4) Nikon: Tag 0x00b7 AFInfo2 (Z 系列 ver 03xx / 04xx)
  else if (makeU.includes('NIKON')) {
    if (buf.toString('ascii', mnStart, mnStart + 5) === 'Nikon' && mnStart + 18 < buf.length) {
      const nBase = mnStart + 10;
      const nLe = buf[nBase] === 0x49;
      const NR = makeReaders(buf, nLe);
      const mnIfd = readIfd(buf, nBase + NR.u32(nBase + 4), nLe);
      const e = mnIfd[0x00b7];
      if (e && e.num >= 28) {
        const o = nBase + e.val;
        const ver = buf.toString('ascii', o, o + 4);
        let afW = 0, afH = 0, ax = 0, ay = 0, aw = 0, ah = 0;
        if (ver.startsWith('04') && e.num >= 74) {
          afW = NR.u16(o + 62); afH = NR.u16(o + 64);
          ax = NR.u16(o + 66);  ay = NR.u16(o + 68);
          aw = NR.u16(o + 70);  ah = NR.u16(o + 72);
        } else if (ver.startsWith('03') && e.num >= 28) {
          afW = NR.u16(o + 16); afH = NR.u16(o + 18);
          ax = NR.u16(o + 20);  ay = NR.u16(o + 22);
          aw = NR.u16(o + 24);  ah = NR.u16(o + 26);
        }
        if (afW > 100 && afH > 100 && ax > 0 && ax < afW && ay > 0 && ay < afH) {
          const fw = aw > 0 ? Math.min(0.35, Math.max(0.03, aw / afW)) : 0.06;
          const fh = ah > 0 ? Math.min(0.35, Math.max(0.03, ah / afH)) : 0.06;
          raw = { x: ax / afW, y: ay / afH, w: fw, h: fh, hasBox: aw > 0 && ah > 0, brand: 'Nikon' };
        }
      }
    }
  }

  // 5) Fujifilm: Tag 0x1023 FocusPixel = [x, y]
  else if (makeU.includes('FUJIFILM')) {
    if (buf.toString('ascii', mnStart, mnStart + 8) === 'FUJIFILM') {
      const fLe = true;
      const FR = makeReaders(buf, fLe);
      const mnIfd = readIfd(buf, mnStart + FR.u32(mnStart + 8), fLe);
      const e = mnIfd[0x1023];
      if (e && e.num >= 2 && exW > 100 && exH > 100) {
        const px = FR.u16(e.rawOff);
        const py = FR.u16(e.rawOff + 2);
        if (px > 0 && px < exW && py > 0 && py < exH) {
          raw = { x: px / exW, y: py / exH, w: 0.06, h: 0.06, hasBox: false, brand: 'Fujifilm' };
        }
      }
    }
  }

  // 6) Olympus / OM Digital: Tag 0x2020 (CameraSettings) -> 0x0304 (AFAreas)
  else if (makeU.includes('OLYMPUS') || makeU.includes('OM DIGITAL')) {
    let oBase = mnStart, oLe = le, ifdOff = mnStart;
    if (buf.toString('ascii', mnStart, mnStart + 8) === 'OLYMPUS\0') {
      oLe = buf.toString('ascii', mnStart + 8, mnStart + 10) === 'II';
      ifdOff = mnStart + 12;
      oBase = mnStart;
    } else if (buf.toString('ascii', mnStart, mnStart + 8) === 'OLYMP\0\x01\0') {
      ifdOff = mnStart + 8;
      oBase = base;
    }
    const OR = makeReaders(buf, oLe);
    const mnIfd = readIfd(buf, ifdOff, oLe);
    const cs = mnIfd[0x2020];
    if (cs) {
      const csIfd = readIfd(buf, oBase + cs.val, oLe);
      const e304 = csIfd[0x0304];
      if (e304 && e304.num >= 1) {
        const o = e304.num === 1 ? e304.rawOff : oBase + e304.val;
        const v0 = OR.u32(o);
        if (v0 > 0) {
          const x1 = (v0 >>> 24) & 255;
          const y1 = (v0 >>> 16) & 255;
          const x2 = (v0 >>> 8) & 255;
          const y2 = v0 & 255;
          if (x2 > x1 && y2 > y1 && x2 <= 255 && y2 <= 255) {
            const fx = ((x1 + x2) * 0.5) / 255;
            const fy = ((y1 + y2) * 0.5) / 255;
            const fw = Math.min(0.35, Math.max(0.03, (x2 - x1) / 255));
            const fh = Math.min(0.35, Math.max(0.03, (y2 - y1) / 255));
            raw = { x: fx, y: fy, w: fw, h: fh, hasBox: true, brand: 'Olympus' };
          }
        }
      }
    }
  }

  if (!raw) return null;
  const mapped = mapOrientation(raw.x, raw.y, raw.w, raw.h, orient);
  return {
    x: Math.round(clamp01(mapped.x) * 1000) / 1000,
    y: Math.round(clamp01(mapped.y) * 1000) / 1000,
    w: Math.round(clamp01(mapped.w) * 1000) / 1000,
    h: Math.round(clamp01(mapped.h) * 1000) / 1000,
    hasBox: raw.hasBox,
    brand: raw.brand,
    model,
  };
}

module.exports = { extractAfPointFromBuffer };
