#!/usr/bin/env node
/**
 * 照片库总览 —— 本地服务器（零依赖）
 *
 *  启动: node server.js   然后浏览器打开 http://localhost:7788
 *
 * 设计要点：
 *  - 用 Node 原生 fs 并行扫描（比 git-bash 的 du/find 快 30 倍左右）
 *  - 后台扫描，前端轮询 /api/state 边扫边显示，文件夹一个接一个蹦出来
 *  - RAW 缩略图 = 直接抽取文件内嵌的 JPEG 预览（毫秒级，无需解码 RAW）
 *  - 结果缓存到 cache/index.json，二次打开秒开
 */
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const os = require('os');
const { spawn } = require('child_process');
const { moveToTrash, restoreFromTrash, ensureWinTrashBin } = require('./lib/trash');
const { createRawDev } = require('./lib/rawdev');
const { createSharpnessService } = require('./lib/sharpness');
const { createDuplicatesService } = require('./lib/duplicates');

// ---------------------------------------------------------------- 配置
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const PORT = Number(process.env.PORT || 7788);
// 默认监听所有网卡：本机用 localhost，局域网用 192.168.x.x 都能访问
// （只想本机可用就启动前设置 HOST=127.0.0.1）
const HOST = process.env.HOST || '0.0.0.0';
const CACHE_DIR = path.join(__dirname, 'cache');
const PREV_DIR = path.join(CACHE_DIR, 'prev');
const CONFIG_FILE = path.join(CACHE_DIR, 'config.json');
const LEGACY_INDEX_FILE = path.join(CACHE_DIR, 'index.json');
const PLAY_DIR = path.join(CACHE_DIR, 'play');
const PLAY_CAP_BYTES = Number(process.env.PLAY_CAP_MB || 2048) * 1024 * 1024;
const CACHE_VERSION = 3;
const PREV_VERSION = 'v4';   // 缩略图算法版本，改了就重新生成
const THUMB_MAX = 640;       // 缩略图最长边（px）
const PREV_CAP_BYTES = Number(process.env.PREV_CAP_MB || 2048) * 1024 * 1024;  // 缩略图缓存上限，默认 2 GiB
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
// dcraw_emu（LibRaw 自带命令行）：macOS 可用 brew 装；Windows 可以直接把
// LibRaw 官方 Win64 包里的 dcraw_emu.exe + libraw.dll 放到 tools/libraw/ 下，会自动识别
const BUNDLED_DCRAW = path.join(__dirname, 'tools', 'libraw', IS_WIN ? 'dcraw_emu.exe' : 'dcraw_emu');
const DCRAW_EMU = process.env.DCRAW_EMU
  || (fs.existsSync(BUNDLED_DCRAW) ? BUNDLED_DCRAW
    : (IS_MAC && fs.existsSync('/opt/homebrew/bin/dcraw_emu') ? '/opt/homebrew/bin/dcraw_emu' : 'dcraw_emu'));
const RAWDEV_SRC = path.join(__dirname, 'tools', 'rawdev.swift');
const RAWDEV_BIN = path.join(CACHE_DIR, 'rawdev');
const RECENT_MAX = 15;

let ROOT = '';
let recentRoots = [];
let scanSeq = 0;

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.tif', '.tiff', '.avif']);
const RAW_EXT = new Set(['.rw2', '.cr3', '.cr2', '.arw', '.orf', '.nef', '.dng', '.raf', '.rwl', '.pef', '.srw', '.raw']);
const HEIF_EXT = new Set(['.hif', '.heic', '.heif', '.h265']);
const VIDEO_EXT = new Set(['.mov', '.mp4', '.avi', '.m4v', '.mkv', '.mts', '.m2ts', '.3gp', '.wmv']);
const IGNORE_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
const isIgnoredName = (name) => !name || IGNORE_FILES.has(name.toLowerCase()) || name.startsWith('._');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.avif': 'image/avif', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/mp4',
  '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.hif': 'image/heic', '.heic': 'image/heic', '.heif': 'image/heif',
};

const extOf = (p) => path.extname(p).toLowerCase();
const kindOf = (p) => {
  const e = extOf(p);
  if (RAW_EXT.has(e)) return 'raw';
  if (IMAGE_EXT.has(e)) return 'jpg';
  if (HEIF_EXT.has(e)) return 'heif';
  if (VIDEO_EXT.has(e)) return 'video';
  return 'other';
};
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');

function fmtLogBytes(b) {
  if (!b || b < 1024) return `${b || 0} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KiB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function logOp(tag, msg, isErr = false) {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  const line = `[${ts}] [${tag}] ${msg}`;
  if (isErr) console.error(line);
  else console.log(line);
}

/** 列出可供局域网访问的地址（排掉虚拟网卡与隧道网卡） */
function lanUrls() {
  const entries = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/vmware|virtualbox|vethernet|loopback|wsl|tap|tun|utun|awdl|llw|bridge|anpi|hamachi|zerotier|^ap\d|^lo\d/i.test(name)) continue;
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;
      // Mac 的 en0/en1 或 Windows 的 Wi-Fi/以太网排在前面
      const prio = /^(en0|en1|wlan|wi-fi|ethernet|以太网)/i.test(name) ? 0 : 1;
      entries.push({ prio, url: `http://${a.address}:${PORT}` });
    }
  }
  entries.sort((a, b) => a.prio - b.prio);
  return entries.map((e) => e.url);
}

// ---------------------------------------------------------------- 目录配置与持久化
const sameRoot = (a, b) => (IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
const indexFileFor = (root) => path.join(CACHE_DIR, `index-${sha1(root).slice(0, 12)}.json`);
const favFileFor = (root) => {
  const norm = IS_WIN ? path.resolve(root).toLowerCase() : path.resolve(root);
  return path.join(CACHE_DIR, `favorites-${sha1(norm).slice(0, 12)}.json`);
};
const albumNamesFileFor = (root) => {
  const norm = IS_WIN ? path.resolve(root).toLowerCase() : path.resolve(root);
  return path.join(CACHE_DIR, `albums-${sha1(norm).slice(0, 12)}.json`);
};
const albumCoversFileFor = (root) => {
  const norm = IS_WIN ? path.resolve(root).toLowerCase() : path.resolve(root);
  return path.join(CACHE_DIR, `covers-${sha1(norm).slice(0, 12)}.json`);
};
const deleteReqFileFor = (root) => {
  const norm = IS_WIN ? path.resolve(root).toLowerCase() : path.resolve(root);
  return path.join(CACHE_DIR, `delete-requests-${sha1(norm).slice(0, 12)}.json`);
};
const rawEditsFileFor = (root) => {
  const norm = IS_WIN ? path.resolve(root).toLowerCase() : path.resolve(root);
  return path.join(CACHE_DIR, `raw-edits-${sha1(norm).slice(0, 12)}.json`);
};
const ALBUM_ALIAS_MAX_LEN = 80;
const sanitizeAlbumAlias = (raw) => String(raw == null ? '' : raw).replace(/[\r\n\t]+/g, ' ').trim().slice(0, ALBUM_ALIAS_MAX_LEN);
function isValidFolderRel(rel) {
  if (!ROOT || typeof rel !== 'string') return false;
  if (rel === '__favorites__' || rel === '__delete_requests__') return false;
  if (rel === '.') return true;
  if (!rel || rel !== rel.trim() || rel.length > 1024 || rel.includes('\\') || rel.includes('\0') || rel.startsWith('/')) return false;
  if (rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return false;
  return !!resolveRel(rel);
}

let albumNamesMap = new Map(); // folder rel -> custom album alias
let albumNamesSaveChain = Promise.resolve();

async function loadAlbumNames(rootDir = ROOT) {
  albumNamesMap = new Map();
  if (!rootDir) return;
  try {
    const raw = await fsp.readFile(albumNamesFileFor(rootDir), 'utf8');
    const data = JSON.parse(raw);
    if (data.root && !sameRoot(path.resolve(data.root), path.resolve(rootDir))) return;
    const names = data && typeof data.names === 'object' && data.names && !Array.isArray(data.names) ? data.names : {};
    for (const [rel, val] of Object.entries(names)) {
      if (!rel || rel === '__favorites__' || rel.includes('\\') || rel.includes('\0') || rel.startsWith('/')) continue;
      const alias = sanitizeAlbumAlias(val);
      if (alias) albumNamesMap.set(rel, alias);
    }
  } catch {}
}

function saveAlbumNames(rootDir = ROOT) {
  if (!rootDir) return Promise.resolve();
  const target = albumNamesFileFor(rootDir);
  const names = {};
  for (const [rel, alias] of [...albumNamesMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    names[rel] = alias;
  }
  const payload = JSON.stringify({
    version: 1,
    root: rootDir,
    updatedAt: Date.now(),
    names,
  }, null, 2);
  const job = albumNamesSaveChain.then(async () => {
    try {
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      const tmp = target + '.tmp';
      await fsp.writeFile(tmp, payload, 'utf8');
      await fsp.rename(tmp, target);
    } catch (e) {
      console.error('相册名称写入失败:', e.message);
    }
  });
  albumNamesSaveChain = job.catch(() => {});
  return job;
}

let albumCoversMap = new Map(); // folder rel -> custom cover file rel (posix)
let albumCoversSaveChain = Promise.resolve();

function isCoverFileInFolder(folderRel, coverRel) {
  if (!ROOT || typeof coverRel !== 'string') return false;
  if (!coverRel || coverRel !== coverRel.trim() || coverRel.length > 1024 || coverRel.includes('\\') || coverRel.includes('\0') || coverRel.startsWith('/')) return false;
  if (coverRel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return false;
  const abs = resolveRel(coverRel);
  if (!abs || abs === ROOT) return false;
  if (folderRel === '.') return !coverRel.includes('/');
  return coverRel.startsWith(folderRel + '/');
}

async function loadAlbumCovers(rootDir = ROOT) {
  albumCoversMap = new Map();
  if (!rootDir) return;
  try {
    const raw = await fsp.readFile(albumCoversFileFor(rootDir), 'utf8');
    const data = JSON.parse(raw);
    if (data.root && !sameRoot(path.resolve(data.root), path.resolve(rootDir))) return;
    const covers = data && typeof data.covers === 'object' && data.covers && !Array.isArray(data.covers) ? data.covers : {};
    for (const [folderRel, coverRel] of Object.entries(covers)) {
      if (!folderRel || folderRel === '__favorites__' || folderRel === '__delete_requests__') continue;
      if (typeof coverRel !== 'string' || !coverRel || coverRel.includes('\\') || coverRel.includes('\0') || coverRel.startsWith('/')) continue;
      albumCoversMap.set(folderRel, coverRel);
    }
  } catch {}
}

function saveAlbumCovers(rootDir = ROOT) {
  if (!rootDir) return Promise.resolve();
  const target = albumCoversFileFor(rootDir);
  const covers = {};
  for (const [folderRel, coverRel] of [...albumCoversMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    covers[folderRel] = coverRel;
  }
  const payload = JSON.stringify({
    version: 1,
    root: rootDir,
    updatedAt: Date.now(),
    covers,
  }, null, 2);
  const job = albumCoversSaveChain.then(async () => {
    try {
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      const tmp = target + '.tmp';
      await fsp.writeFile(tmp, payload, 'utf8');
      await fsp.rename(tmp, target);
    } catch (e) {
      console.error('相册封面写入失败:', e.message);
    }
  });
  albumCoversSaveChain = job.catch(() => {});
  return job;
}

function resolveEffectiveCover(folder) {
  const fallback = { cover: (folder && folder.cover) || null, coverKind: (folder && folder.coverKind) || null, customCover: '' };
  if (!folder) return fallback;
  const saved = albumCoversMap.get(folder.rel);
  if (!saved) return fallback;
  const list = Array.isArray(folder.fileList) ? folder.fileList : [];
  const exact = list.find(([r]) => r === saved);
  if (exact) return { cover: exact[0], coverKind: kindOf(exact[0]), customCover: exact[0] };
  const base = baseOfRel(saved);
  const siblings = list.map(([r]) => r).filter((r) => baseOfRel(r) === base);
  const picked =
    siblings.find((r) => kindOf(r) === 'jpg') ||
    siblings.find((r) => kindOf(r) === 'heif') ||
    siblings.find((r) => kindOf(r) === 'raw') ||
    siblings.find((r) => kindOf(r) === 'video');
  if (picked) return { cover: picked, coverKind: kindOf(picked), customCover: picked };
  return fallback;
}

function pruneDeletedCovers(relSet) {
  if (!albumCoversMap.size || !relSet || !relSet.size) return Promise.resolve();
  let changed = false;
  for (const [folderRel, coverRel] of [...albumCoversMap.entries()]) {
    if (!relSet.has(coverRel)) continue;
    const folder = state.folders.find((f) => f.rel === folderRel);
    if (!folder) {
      albumCoversMap.delete(folderRel);
      changed = true;
      continue;
    }
    const base = baseOfRel(coverRel);
    const siblings = folder.fileList.map(([r]) => r).filter((r) => baseOfRel(r) === base);
    const picked =
      siblings.find((r) => kindOf(r) === 'jpg') ||
      siblings.find((r) => kindOf(r) === 'heif') ||
      siblings.find((r) => kindOf(r) === 'raw') ||
      siblings.find((r) => kindOf(r) === 'video');
    if (picked) albumCoversMap.set(folderRel, picked);
    else albumCoversMap.delete(folderRel);
    changed = true;
  }
  if (changed) return saveAlbumCovers(ROOT);
  return Promise.resolve();
}
const baseOfRel = (rel) => {
  const s = String(rel || '').replace(/\\/g, '/');
  const slash = s.lastIndexOf('/');
  const dot = s.lastIndexOf('.');
  return dot > slash ? s.slice(0, dot) : s;
};
function isValidFavBase(base) {
  if (!ROOT || typeof base !== 'string') return false;
  const s = base.trim();
  if (!s || s !== base || s.length > 1024 || s.includes('\\') || s.includes('\0') || s.startsWith('/')) return false;
  if (s.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return false;
  const abs = resolveRel(s);
  return !!(abs && abs !== ROOT);
}

let favoritesMap = new Map(); // base (相对根目录、去扩展名、posix 斜杠) -> addedAt (ms)
let favSaveChain = Promise.resolve();

async function loadFavorites(rootDir = ROOT) {
  favoritesMap = new Map();
  if (!rootDir) return;
  try {
    const raw = await fsp.readFile(favFileFor(rootDir), 'utf8');
    const data = JSON.parse(raw);
    if (data.root && !sameRoot(path.resolve(data.root), path.resolve(rootDir))) return;
    const list = Array.isArray(data.items) ? data.items : (Array.isArray(data) ? data : []);
    const now = Date.now();
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      const base = typeof it === 'string' ? it : (it && typeof it.base === 'string' ? it.base : '');
      if (!base || base.includes('\\') || base.includes('\0') || base.startsWith('/')) continue;
      const addedAt = (it && typeof it.addedAt === 'number' && Number.isFinite(it.addedAt)) ? it.addedAt : (now - i);
      favoritesMap.set(base, addedAt);
    }
  } catch {}
}

function saveFavorites(rootDir = ROOT) {
  if (!rootDir) return Promise.resolve();
  const target = favFileFor(rootDir);
  const items = [...favoritesMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([base, addedAt]) => ({ base, addedAt }));
  const payload = JSON.stringify({
    version: 1,
    root: rootDir,
    updatedAt: Date.now(),
    items,
  }, null, 2);
  const job = favSaveChain.then(async () => {
    try {
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      const tmp = target + '.tmp';
      await fsp.writeFile(tmp, payload, 'utf8');
      await fsp.rename(tmp, target);
    } catch (e) {
      console.error('收藏写入失败:', e.message);
    }
  });
  favSaveChain = job.catch(() => {});
  return job;
}

function buildFavoritesData(excludeSet = null) {
  const fileList = [];
  const exts = {};
  const kinds = {};
  const groupRels = new Map(); // base -> rel[]
  let bytes = 0;

  if (favoritesMap.size) {
    for (const folder of state.folders) {
      for (const entry of folder.fileList) {
        const [rel, size] = entry;
        if (excludeSet && excludeSet.has(rel)) continue;
        const base = baseOfRel(rel);
        if (!favoritesMap.has(base)) continue;
        fileList.push(entry);
        bytes += size;
        const ext = extOf(rel);
        const kind = kindOf(rel);
        const ex = (exts[ext] ||= { n: 0, b: 0 });
        ex.n++; ex.b += size;
        const kd = (kinds[kind] ||= { n: 0, b: 0 });
        kd.n++; kd.b += size;
        let arr = groupRels.get(base);
        if (!arr) { arr = []; groupRels.set(base, arr); }
        arr.push(rel);
      }
    }
  }

  // 封面：按最新收藏时间优先挑选一张有效照片/视频
  let cover = null;
  let coverKind = null;
  const matchedBases = [...groupRels.keys()].sort((a, b) => (favoritesMap.get(b) || 0) - (favoritesMap.get(a) || 0));
  for (const b of matchedBases) {
    const rels = groupRels.get(b);
    const picked =
      rels.find((r) => kindOf(r) === 'jpg') ||
      rels.find((r) => kindOf(r) === 'heif') ||
      rels.find((r) => kindOf(r) === 'raw') ||
      rels.find((r) => kindOf(r) === 'video');
    if (picked) {
      cover = picked;
      coverKind = kindOf(picked);
      break;
    }
  }

  const addedAt = {};
  for (const b of matchedBases) addedAt[b] = favoritesMap.get(b) || 0;
  const bases = excludeSet ? matchedBases : [...favoritesMap.keys()];

  return {
    count: groupRels.size,
    files: fileList.length,
    bytes,
    exts,
    kinds,
    cover,
    coverKind,
    fileList,
    bases,
    addedAt,
  };
}

function getFavoritesSummary(excludeSet = null) {
  const d = buildFavoritesData(excludeSet);
  return {
    count: d.count,
    files: d.files,
    bytes: d.bytes,
    cover: d.cover,
    coverKind: d.coverKind,
    bases: d.bases,
  };
}

// ---------------------------------------------------------------- RAW 单张调整值持久化（无损参数配方）
let rawEditsMap = new Map(); // base -> { rel, ev, sh, hl, temp, tint, updatedAt }
let rawEditsSaveChain = Promise.resolve();

function normalizeRawEditEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ev = Math.max(-4, Math.min(4, Math.round(Number(raw.ev) * 2) / 2 || 0));
  const sh = Math.max(0, Math.min(2, Math.round(Number(raw.sh) * 20) / 20 || 0));
  const hl = Math.max(0, Math.min(2, Math.round(Number(raw.hl) * 20) / 20 || 0));
  const temp = Math.max(-200, Math.min(200, Math.round(Number(raw.temp) || 0)));
  const tint = Math.max(-100, Math.min(100, Math.round(Number(raw.tint) || 0)));
  const skin = Math.max(0, Math.min(2, Math.round(Number(raw.skin) * 20) / 20 || 0));
  const whiten = Math.max(0, Math.min(2, Math.round(Number(raw.whiten) * 20) / 20 || 0));
  const rosy = Math.max(0, Math.min(2, Math.round(Number(raw.rosy) * 20) / 20 || 0));
  if (!ev && !sh && !hl && !temp && !tint && !skin && !whiten && !rosy) return null;
  const rel = typeof raw.rel === 'string' ? raw.rel.trim() : '';
  const updatedAt = (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) ? raw.updatedAt : Date.now();
  return { rel, ev, sh, hl, temp, tint, skin, whiten, rosy, updatedAt };
}

async function loadRawEdits(rootDir = ROOT) {
  rawEditsMap = new Map();
  if (!rootDir) return;
  try {
    const raw = await fsp.readFile(rawEditsFileFor(rootDir), 'utf8');
    const data = JSON.parse(raw);
    if (data.root && !sameRoot(path.resolve(data.root), path.resolve(rootDir))) return;
    const edits = data && typeof data.edits === 'object' && data.edits && !Array.isArray(data.edits) ? data.edits : {};
    for (const [base, val] of Object.entries(edits)) {
      if (!base || base.includes('\\') || base.includes('\0') || base.startsWith('/')) continue;
      const norm = normalizeRawEditEntry(val);
      if (norm) rawEditsMap.set(base, norm);
    }
  } catch {}
}

function saveRawEdits(rootDir = ROOT) {
  if (!rootDir) return Promise.resolve();
  const target = rawEditsFileFor(rootDir);
  const edits = {};
  for (const [base, val] of [...rawEditsMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    edits[base] = val;
  }
  const payload = JSON.stringify({
    version: 1,
    root: rootDir,
    updatedAt: Date.now(),
    edits,
  }, null, 2);
  const job = rawEditsSaveChain.then(async () => {
    try {
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      const tmp = target + '.tmp';
      await fsp.writeFile(tmp, payload, 'utf8');
      await fsp.rename(tmp, target);
    } catch (e) {
      console.error('RAW 参数写入失败:', e.message);
    }
  });
  rawEditsSaveChain = job.catch(() => {});
  return job;
}

function getRawEditsObject() {
  const out = {};
  for (const [base, val] of rawEditsMap.entries()) out[base] = val;
  return out;
}

// ---------------------------------------------------------------- 远程删除申请持久化与过滤
let deleteRequestsMap = new Map(); // rel (posix 相对路径) -> { requestedAt, by }
let delReqSaveChain = Promise.resolve();
let delReqVersion = 0;
let foldersVersion = 0;
let remoteFoldersCache = { fVer: -1, dVer: -1, folders: [] };

function isValidRequestRel(rel) {
  if (!ROOT || typeof rel !== 'string') return false;
  const s = rel.trim();
  if (!s || s !== rel || s.length > 1024 || s.includes('\\') || s.includes('\0') || s.startsWith('/')) return false;
  if (s.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return false;
  const abs = resolveRel(s);
  return !!(abs && abs !== ROOT);
}

function formatClientIp(req) {
  const ip = (req && req.socket && req.socket.remoteAddress) || '';
  return ip.replace(/^::ffff:/, '') || 'unknown';
}

async function loadDeleteRequests(rootDir = ROOT) {
  deleteRequestsMap = new Map();
  delReqVersion++;
  if (!rootDir) return;
  try {
    const raw = await fsp.readFile(deleteReqFileFor(rootDir), 'utf8');
    const data = JSON.parse(raw);
    if (data.root && !sameRoot(path.resolve(data.root), path.resolve(rootDir))) return;
    const list = Array.isArray(data.items) ? data.items : [];
    const now = Date.now();
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      const rel = typeof it === 'string' ? it : (it && typeof it.rel === 'string' ? it.rel : '');
      if (!rel || rel.includes('\\') || rel.includes('\0') || rel.startsWith('/')) continue;
      if (rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) continue;
      const requestedAt = (it && typeof it.requestedAt === 'number' && Number.isFinite(it.requestedAt)) ? it.requestedAt : (now - i);
      const by = (it && typeof it.by === 'string') ? it.by.slice(0, 64) : '';
      deleteRequestsMap.set(rel, { requestedAt, by });
    }
    delReqVersion++;
  } catch {}
}

function saveDeleteRequests(rootDir = ROOT) {
  if (!rootDir) return Promise.resolve();
  const target = deleteReqFileFor(rootDir);
  const items = [...deleteRequestsMap.entries()]
    .sort((a, b) => (b[1].requestedAt || 0) - (a[1].requestedAt || 0))
    .map(([rel, meta]) => ({ rel, requestedAt: meta.requestedAt || 0, by: meta.by || '' }));
  const payload = JSON.stringify({
    version: 1,
    root: rootDir,
    updatedAt: Date.now(),
    items,
  }, null, 2);
  const job = delReqSaveChain.then(async () => {
    try {
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      const tmp = target + '.tmp';
      await fsp.writeFile(tmp, payload, 'utf8');
      await fsp.rename(tmp, target);
    } catch (e) {
      console.error('删除申请写入失败:', e.message);
    }
  });
  delReqSaveChain = job.catch(() => {});
  return job;
}

function buildDeleteRequestsData() {
  const fileList = [];
  const exts = {};
  const kinds = {};
  const groupRels = new Map(); // base -> rel[]
  const requestedAt = {};      // base -> latest requestedAt
  const rels = [];
  let bytes = 0;

  if (deleteRequestsMap.size) {
    for (const folder of state.folders) {
      for (const entry of folder.fileList) {
        const [rel, size] = entry;
        const meta = deleteRequestsMap.get(rel);
        if (!meta) continue;
        fileList.push(entry);
        rels.push(rel);
        bytes += size;
        const ext = extOf(rel);
        const kind = kindOf(rel);
        const ex = (exts[ext] ||= { n: 0, b: 0 });
        ex.n++; ex.b += size;
        const kd = (kinds[kind] ||= { n: 0, b: 0 });
        kd.n++; kd.b += size;
        const base = baseOfRel(rel);
        let arr = groupRels.get(base);
        if (!arr) { arr = []; groupRels.set(base, arr); }
        arr.push(rel);
        const ts = meta.requestedAt || 0;
        if (!requestedAt[base] || ts > requestedAt[base]) requestedAt[base] = ts;
      }
    }
  }

  let cover = null;
  let coverKind = null;
  const matchedBases = [...groupRels.keys()].sort((a, b) => (requestedAt[b] || 0) - (requestedAt[a] || 0));
  for (const b of matchedBases) {
    const gRels = groupRels.get(b);
    const picked =
      gRels.find((r) => kindOf(r) === 'jpg') ||
      gRels.find((r) => kindOf(r) === 'heif') ||
      gRels.find((r) => kindOf(r) === 'raw') ||
      gRels.find((r) => kindOf(r) === 'video');
    if (picked) {
      cover = picked;
      coverKind = kindOf(picked);
      break;
    }
  }

  return {
    count: groupRels.size,
    files: fileList.length,
    bytes,
    exts,
    kinds,
    cover,
    coverKind,
    fileList,
    rels,
    requestedAt,
  };
}

function getDeleteRequestsSummary() {
  const d = buildDeleteRequestsData();
  return {
    count: d.count,
    files: d.files,
    bytes: d.bytes,
    cover: d.cover,
    coverKind: d.coverKind,
  };
}

function pruneDeletedRequests(relSet) {
  if (!deleteRequestsMap.size || !relSet || !relSet.size) return Promise.resolve();
  let removed = 0;
  for (const r of relSet) {
    if (deleteRequestsMap.delete(r)) removed++;
  }
  if (removed) {
    delReqVersion++;
    logOp('删除申请', `随实际删除同步清理 (${removed} 个文件)`);
    return saveDeleteRequests(ROOT);
  }
  return Promise.resolve();
}

/** 远端视图过滤掉已提交删除申请的文件，使远端不再显示这些照片 */
function filterFolderForRemote(folder) {
  if (!folder || !deleteRequestsMap.size) return folder;
  const nextList = folder.fileList.filter(([r]) => !deleteRequestsMap.has(r));
  if (nextList.length === folder.fileList.length) return folder;
  if (!nextList.length) return null;

  let files = 0;
  let bytes = 0;
  const exts = {};
  const kinds = {};
  let tMin = Infinity;
  let tMax = 0;
  const subMap = new Map();
  const isRootLoose = folder.rel === '.';
  for (const [r, size, mt] of nextList) {
    const ext = extOf(r);
    const kind = kindOf(r);
    files++;
    bytes += size;
    const ex = (exts[ext] ||= { n: 0, b: 0 });
    ex.n++; ex.b += size;
    const kd = (kinds[kind] ||= { n: 0, b: 0 });
    kd.n++; kd.b += size;
    if (mt < tMin) tMin = mt;
    if (mt > tMax) tMax = mt;
    if (!isRootLoose) {
      const dirRel = r.includes('/') ? r.slice(0, r.lastIndexOf('/')) : '';
      if (dirRel && dirRel !== folder.rel) {
        const sub = dirRel.slice(folder.rel.length + 1);
        const a = subMap.get(sub) || { rel: sub, name: path.posix.basename(sub) || sub, bytes: 0, files: 0, kinds: {} };
        a.bytes += size; a.files++;
        const kk = (a.kinds[kind] ||= { n: 0, b: 0 }); kk.n++; kk.b += size;
        subMap.set(sub, a);
      }
    }
  }
  if (tMin === Infinity) tMin = 0;
  const subdirs = [...subMap.values()].sort((a, b) => a.rel.localeCompare(b.rel));
  const firstOf = (pred) => nextList.find(([r]) => pred(r));
  const coverEntry =
    firstOf((r) => kindOf(r) === 'jpg' && !r.includes('/')) ||
    firstOf((r) => kindOf(r) === 'jpg') ||
    firstOf((r) => isImageKind(kindOf(r))) ||
    firstOf((r) => kindOf(r) === 'video');

  return {
    ...folder,
    files,
    bytes,
    exts,
    kinds,
    tMin,
    tMax,
    subdirs,
    fileList: nextList,
    cover: coverEntry ? coverEntry[0] : null,
    coverKind: coverEntry ? kindOf(coverEntry[0]) : null,
  };
}

function getVisibleFolders(isLocal) {
  if (isLocal || !deleteRequestsMap.size) return state.folders;
  if (remoteFoldersCache.fVer === foldersVersion && remoteFoldersCache.dVer === delReqVersion) {
    return remoteFoldersCache.folders;
  }
  const filtered = [];
  for (const f of state.folders) {
    const vf = filterFolderForRemote(f);
    if (vf) filtered.push(vf);
  }
  remoteFoldersCache = { fVer: foldersVersion, dVer: delReqVersion, folders: filtered };
  return filtered;
}

function pruneDeletedFavorites(relSet) {
  if (!favoritesMap.size || !relSet || !relSet.size) return;
  const affected = new Set();
  for (const r of relSet) {
    const b = baseOfRel(r);
    if (favoritesMap.has(b)) affected.add(b);
  }
  if (!affected.size) return;
  // 若同组仍有剩余文件（如 RAW+JPG 仅删其一），保留收藏；整组删空才清理
  const stillAlive = new Set();
  for (const folder of state.folders) {
    for (const [r] of folder.fileList) {
      const b = baseOfRel(r);
      if (affected.has(b)) stillAlive.add(b);
    }
  }
  const removed = [];
  for (const b of affected) {
    if (!stillAlive.has(b)) {
      favoritesMap.delete(b);
      removed.push(b);
    }
  }
  if (removed.length) {
    logOp('收藏', `随删除同步清理 (${removed.length} 项): ${removed.join(', ')}`);
    return saveFavorites(ROOT);
  }
  return Promise.resolve();
}

function rememberRoot(dir) {
  const abs = path.resolve(dir);
  recentRoots = [abs, ...recentRoots.filter((r) => !sameRoot(r, abs))].slice(0, RECENT_MAX);
}

function loadConfigSync() {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (Array.isArray(data.recent)) {
      recentRoots = data.recent
        .filter((x) => typeof x === 'string' && x.trim())
        .map((x) => path.resolve(x))
        .slice(0, RECENT_MAX);
    }
    return typeof data.root === 'string' && data.root.trim() ? path.resolve(data.root) : '';
  } catch {
    return '';
  }
}

async function saveConfig() {
  try {
    await fsp.mkdir(CACHE_DIR, { recursive: true });
    const tmp = CONFIG_FILE + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify({ root: ROOT, recent: recentRoots }, null, 2));
    await fsp.rename(tmp, CONFIG_FILE);
  } catch (e) {
    console.error('配置写入失败:', e.message);
  }
}

function initRoot() {
  const savedRoot = loadConfigSync();
  const cliRoot = process.argv.slice(2).find((a) => a && !a.startsWith('-'));
  const envRoot = process.env.OUTPUT_ROOT;
  const candidate = cliRoot || envRoot || savedRoot || (IS_WIN && fs.existsSync('E:/OUTPUT') ? 'E:/OUTPUT' : '');
  if (candidate) {
    ROOT = path.resolve(candidate);
    try {
      if (fs.statSync(ROOT).isDirectory()) rememberRoot(ROOT);
    } catch {}
  } else {
    ROOT = '';
  }
}
initRoot();

function isLocalRequest(req) {
  const ip = (req && req.socket && req.socket.remoteAddress) || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (d) => {
      total += d.length;
      if (total > 512 * 1024) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(d);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}

function pickNativeFolder() {
  return new Promise((resolve) => {
    let cmd, args;
    if (IS_MAC) {
      cmd = 'osascript';
      args = ['-e', 'POSIX path of (choose folder with prompt "选择照片库目录")'];
    } else if (IS_WIN) {
      cmd = 'powershell';
      args = [
        '-NoProfile', '-STA', '-Command',
        "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '选择照片库目录'; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }",
      ];
    } else {
      cmd = 'zenity';
      args = ['--file-selection', '--directory', '--title=选择照片库目录'];
    }
    const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => resolve({ ok: false, error: `无法调用系统选择框: ${e.message}` }));
    p.on('close', (code) => {
      const picked = out.trim().replace(/[\\/]+$/, (m, off, str) => (off === 0 || (IS_WIN && off === 2 && str[1] === ':') ? m : ''));
      if (code === 0 && picked) return resolve({ ok: true, path: picked });
      if (code === 0 || /-128|User canceled|cancelled/i.test(err) || code === 1) {
        return resolve({ ok: false, cancelled: true });
      }
      resolve({ ok: false, error: err.trim() || `选择器退出码 ${code}` });
    });
  });
}

function rebuildFolderStats(folder) {
  folder.files = 0;
  folder.bytes = 0;
  folder.exts = {};
  folder.kinds = {};
  folder.tMin = Infinity;
  folder.tMax = 0;
  const subMap = new Map();
  const isRootLoose = folder.rel === '.';
  for (const [r, size, mt] of folder.fileList) {
    const ext = extOf(r);
    const kind = kindOf(r);
    folder.files++;
    folder.bytes += size;
    const ex = (folder.exts[ext] ||= { n: 0, b: 0 });
    ex.n++; ex.b += size;
    const kd = (folder.kinds[kind] ||= { n: 0, b: 0 });
    kd.n++; kd.b += size;
    if (mt < folder.tMin) folder.tMin = mt;
    if (mt > folder.tMax) folder.tMax = mt;
    if (!isRootLoose) {
      const dirRel = r.includes('/') ? r.slice(0, r.lastIndexOf('/')) : '';
      if (dirRel && dirRel !== folder.rel) {
        const sub = dirRel.slice(folder.rel.length + 1);
        const a = subMap.get(sub) || { rel: sub, name: path.posix.basename(sub) || sub, bytes: 0, files: 0, kinds: {} };
        a.bytes += size; a.files++;
        const kk = (a.kinds[kind] ||= { n: 0, b: 0 }); kk.n++; kk.b += size;
        subMap.set(sub, a);
      }
    }
  }
  if (folder.tMin === Infinity) folder.tMin = 0;
  folder.subdirs = [...subMap.values()].sort((a, b) => a.rel.localeCompare(b.rel));
  const firstOf = (pred) => folder.fileList.find(([r]) => pred(r));
  const coverEntry =
    firstOf((r) => kindOf(r) === 'jpg' && !r.includes('/')) ||
    firstOf((r) => kindOf(r) === 'jpg') ||
    firstOf((r) => isImageKind(kindOf(r))) ||
    firstOf((r) => kindOf(r) === 'video');
  folder.cover = coverEntry ? coverEntry[0] : null;
  folder.coverKind = coverEntry ? kindOf(coverEntry[0]) : null;
}

function removeFilesFromState(relSet) {
  let changed = false;
  const keptFolders = [];
  for (const folder of state.folders) {
    const before = folder.fileList.length;
    const nextList = folder.fileList.filter(([r]) => !relSet.has(r));
    if (nextList.length === before) {
      keptFolders.push(folder);
      continue;
    }
    changed = true;
    if (!nextList.length) continue;
    folder.fileList = nextList;
    rebuildFolderStats(folder);
    keptFolders.push(folder);
  }
  if (changed) {
    state.folders = keptFolders;
    foldersVersion++;
    saveCache(ROOT, state.folders, state.elapsedMs);
  }
  return Promise.all([pruneDeletedFavorites(relSet), pruneDeletedRequests(relSet), pruneDeletedCovers(relSet)]);
}

async function restoreFilesToState(restoredItems, restoredFavs = []) {
  if (!Array.isArray(restoredItems) || !restoredItems.length) return;
  const byFolder = new Map();
  for (const it of restoredItems) {
    const folderRel = it.rel.includes('/') ? it.rel.slice(0, it.rel.indexOf('/')) : '.';
    if (!byFolder.has(folderRel)) byFolder.set(folderRel, []);
    byFolder.get(folderRel).push([it.rel, it.size || 0, Math.round(it.mt || Date.now())]);
  }
  let changed = false;
  for (const [folderRel, rows] of byFolder.entries()) {
    let folder = state.folders.find((f) => f.rel === folderRel);
    if (!folder) {
      folder = {
        rel: folderRel,
        name: folderRel === '.' ? path.basename(ROOT) : folderRel,
        fileList: [],
        files: 0,
        bytes: 0,
        exts: {},
        kinds: {},
        tMin: 0,
        tMax: 0,
        subdirs: [],
        cover: null,
        coverKind: null,
      };
      state.folders.push(folder);
    }
    const existing = new Set(folder.fileList.map(([r]) => r));
    let added = false;
    for (const row of rows) {
      if (!existing.has(row[0])) {
        folder.fileList.push(row);
        existing.add(row[0]);
        added = true;
      }
    }
    if (added) {
      folder.fileList.sort((a, b) => a[0].localeCompare(b[0]));
      rebuildFolderStats(folder);
      changed = true;
    }
  }
  if (changed) {
    state.folders.sort((a, b) => (b.tMax - a.tMax) || a.name.localeCompare(b.name));
    foldersVersion++;
    saveCache(ROOT, state.folders, state.elapsedMs);
  }
  if (restoredFavs && restoredFavs.length) {
    let favChanged = false;
    for (const f of restoredFavs) {
      if (f && f.base && !favoritesMap.has(f.base)) {
        favoritesMap.set(f.base, f.addedAt || Date.now());
        favChanged = true;
      }
    }
    if (favChanged) await saveFavorites(ROOT);
  }
}

// ---------------------------------------------------------------- 状态
const state = {
  root: ROOT,
  status: 'idle',        // idle | scanning | ready | error
  fromCache: false,
  startedAt: 0,
  finishedAt: 0,
  elapsedMs: 0,
  progress: { done: 0, total: 0, current: '', bytes: 0 },
  folders: [],           // 扫描结果（边扫边追加）
  errors: [],
  error: null,
};

function totals(foldersList = state.folders) {
  const t = { folders: foldersList.length, files: 0, bytes: 0, exts: {}, kinds: {} };
  for (const f of foldersList) {
    t.files += f.files;
    t.bytes += f.bytes;
    for (const [k, v] of Object.entries(f.exts)) {
      const e = (t.exts[k] ||= { n: 0, b: 0 });
      e.n += v.n; e.b += v.b;
    }
    for (const [k, v] of Object.entries(f.kinds)) {
      t.kinds[k] = (t.kinds[k] || 0) + v.n;
    }
  }
  return t;
}

// ---------------------------------------------------------------- EXIF（精简版）
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

function parseTiff(buf, base) {
  const bo = buf.toString('latin1', base, base + 2);
  if (bo !== 'II' && bo !== 'MM') return null;
  const le = bo === 'II';
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  // 标准 TIFF 是 42；ORF/RW2 等厂商变体另有 magic（如 'RO'），不强校验
  const magic = u16(base + 2);
  const ifd0Off = u32(base + 4);
  if (!(magic === 42 || magic === 0x4f52 || magic === 0x0052 || magic === 0x0055 || magic === 0x4e52)) return null;
  if (ifd0Off < 8 || base + ifd0Off >= buf.length) return null;

  const out = {};
  const readIfd = (off) => {
    if (!off || off + 2 > buf.length) return;
    const n = Math.min(u16(off), 400);
    for (let k = 0; k < n; k++) {
      const e = off + 2 + k * 12;
      if (e + 12 > buf.length) return;
      const tag = u16(e), type = u16(e + 2), cnt = u32(e + 4);
      const size = TYPE_SIZE[type];
      if (!size) continue;
      const total = size * cnt;
      let vo = total <= 4 ? e + 8 : base + u32(e + 8);
      if (vo + total > buf.length) continue;
      const val = () => {
        if (type === 2) {
          let s = buf.toString('latin1', vo, vo + total);
          return s.replace(/\0.*$/s, '').trim();
        }
        if (type === 3) return u16(vo);
        if (type === 4) return u32(vo);
        if (type === 5) { const d = u32(vo + 4); return d ? u32(vo) / d : 0; }
        if (type === 10) { const d = (le ? buf.readInt32LE(vo + 4) : buf.readInt32BE(vo + 4)); return d ? (le ? buf.readInt32LE(vo) : buf.readInt32BE(vo)) / d : 0; }
        return null;
      };
      switch (tag) {
        case 0x010F: out.make = val(); break;
        case 0x0110: out.model = val(); break;
        case 0x0112: out.orientation = val(); break;
        case 0x8769: {
          const p = u32(vo);
          if (p) readIfd(base + p);
          break;
        }
        case 0x9003: out.date = val(); break;
        case 0x829A: out.shutter = val(); break;
        case 0x829D: out.fnumber = val(); break;
        case 0x8827: out.iso = val(); break;
        case 0x920A: out.focal = val(); break;
        case 0xA434: out.lens = val(); break;
        case 0xA002: out.w = val(); break;
        case 0xA003: out.h = val(); break;
      }
    }
  };
  readIfd(base + ifd0Off);
  return out.make || out.model || out.date ? out : null;
}

const TIFF_II = Buffer.from([0x49, 0x49]);
const TIFF_MM = Buffer.from([0x4d, 0x4d]);

function exifFromBuffer(buf) {
  const found = [];
  // 常见情况：JPEG APP1 的 "Exif\0\0" 后面就是 TIFF 头，命中且含拍摄信息直接返回，避免扫完整个缓冲区
  const idx = buf.indexOf('Exif\0\0', 0, 'latin1');
  if (idx >= 0) {
    try {
      const e = parseTiff(buf, idx + 6);
      if (e) {
        if (e.date || e.fnumber || e.shutter || e.iso) return e;
        found.push(e);
      }
    } catch {}
  }
  // 兜底：用 Buffer.indexOf（SIMD）定位 TIFF 头（CR3 的 CMT1/CMT2、ORF 的 IIRO、HEIF 的 Exif item…）
  for (const sig of [TIFF_II, TIFF_MM]) {
    let from = 0;
    while (from < buf.length - 8 && found.length <= 8) {
      const i = buf.indexOf(sig, from);
      if (i < 0 || i >= buf.length - 8) break;
      try { const e = parseTiff(buf, i); if (e) found.push(e); } catch {}
      from = i + 2;
    }
  }
  if (!found.length) return null;
  // 字段多的优先，补全缺失字段
  const merged = {};
  for (const e of found.sort((a, b) => Object.keys(b).length - Object.keys(a).length)) {
    for (const [k, v] of Object.entries(e)) {
      if (merged[k] === undefined && v !== undefined && v !== '') merged[k] = v;
    }
  }
  return merged;
}

const exifCache = new Map();
const EXIF_CACHE_MAX = 2000;

async function readExifForFile(abs) {
  const kind = kindOf(abs);
  if (kind === 'video' || kind === 'other') return null;
  let st;
  try { st = await fsp.stat(abs); } catch { return null; }
  const key = `${abs}|${st.size}|${Math.round(st.mtimeMs)}`;
  if (exifCache.has(key)) {
    const hit = exifCache.get(key);
    exifCache.delete(key);
    exifCache.set(key, hit);
    return hit;
  }
  // 分级异步读取：JPG 绝大多数在前 64KB 内就有完整 EXIF；RAW/HEIF 先读 256KB，找不到再扩大
  const sizes = kind === 'jpg' ? [64 * 1024, 512 * 1024] : [256 * 1024, 2 * 1024 * 1024];
  let parsed = null;
  for (const sz of sizes) {
    const head = await readHead(abs, sz);
    if (!head) break;
    parsed = exifFromBuffer(head);
    if (parsed || st.size <= sz) break;
  }
  const result = prettyExif(parsed);
  exifCache.set(key, result);
  if (exifCache.size > EXIF_CACHE_MAX) exifCache.delete(exifCache.keys().next().value);
  return result;
}

function prettyExif(e) {
  if (!e) return null;
  const o = {};
  const model = [e.make, e.model].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  if (model) o.camera = model;
  if (e.lens) o.lens = e.lens;
  if (e.date) {
    const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(e.date);
    o.date = m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` : e.date;
  }
  if (e.fnumber) o.f = `f/${(+e.fnumber).toFixed(1).replace(/\.0$/, '')}`;
  if (e.shutter) o.shutter = e.shutter >= 1 ? `${(+e.shutter).toFixed(1)}s` : `1/${Math.round(1 / e.shutter)}s`;
  if (e.iso) o.iso = `ISO ${e.iso}`;
  if (e.focal) o.focal = `${(+e.focal).toFixed(0)}mm`;
  if (e.w && e.h) o.dims = `${e.w}×${e.h}`;
  return Object.keys(o).length ? o : null;
}

// ---------------------------------------------------------------- 内嵌 JPEG 预览抽取
const JPEG_SOI = Buffer.from([0xFF, 0xD8, 0xFF]);
const JPEG_EOI = Buffer.from([0xFF, 0xD9]);

function isValidJpegStartMarker(m) {
  return (m >= 0xE0 && m <= 0xEF) || (m >= 0xC0 && m <= 0xC4) || m === 0xDB || m === 0xDD || m === 0xFE;
}

/** 校验 buf[start..] 是否为合法 JPEG（逐段检查头标记与 SOF 宽高，跳过 APP1 内嵌小图，再找 SOS 之后的 EOI） */
function findValidJpegEnd(buf, start) {
  if (start + 16 >= buf.length) return -1;
  if (!isValidJpegStartMarker(buf[start + 3])) return -1;
  let pos = start + 2;
  let hasSof = false;
  let segCount = 0;
  while (pos + 4 <= buf.length && segCount < 128) {
    if (buf[pos] !== 0xFF) return -1;
    while (pos < buf.length && buf[pos] === 0xFF) pos++;
    if (pos >= buf.length) return -1;
    const m = buf[pos++];
    if (m === 0xDA) { // SOS：进入扫描数据，之后才找真正的 EOI
      if (!hasSof) return -1;
      if (pos + 2 > buf.length) return -1;
      const sosLen = buf.readUInt16BE(pos);
      if (sosLen < 6 || pos + sosLen >= buf.length) return -1;
      const end = buf.indexOf(JPEG_EOI, pos + sosLen);
      return end >= 0 ? end + 2 : -1;
    }
    if (m === 0xD9 || m === 0x00) return -1;
    if (m === 0x01 || (m >= 0xD0 && m <= 0xD7)) continue; // 无长度段（RSTn / TEM）
    const validSeg = (m >= 0xC0 && m <= 0xCF) || (m >= 0xDB && m <= 0xDF) || (m >= 0xE0 && m <= 0xEF) || m === 0xFE;
    if (!validSeg || pos + 2 > buf.length) return -1;
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.length) return -1;
    if ((m === 0xC0 || m === 0xC1 || m === 0xC2) && segLen >= 8) {
      const h = buf.readUInt16BE(pos + 3);
      const w = buf.readUInt16BE(pos + 5);
      if (w >= 64 && h >= 64 && w <= 24000 && h <= 24000) hasSof = true;
    }
    pos += segLen;
    segCount++;
  }
  return -1;
}

async function isValidCachedJpegHead(file) {
  let fh;
  try {
    fh = await fsp.open(file, 'r');
    const h = Buffer.allocUnsafe(4);
    const { bytesRead } = await fh.read(h, 0, 4, 0);
    return bytesRead === 4 && h[0] === 0xFF && h[1] === 0xD8 && h[2] === 0xFF && isValidJpegStartMarker(h[3]);
  } catch {
    return false;
  } finally {
    if (fh) try { await fh.close(); } catch {}
  }
}

async function extractEmbeddedJpeg(file, headBytes = 3 * 1024 * 1024) {
  const buf = await readHead(file, headBytes);
  if (!buf) return null;
  // 用 Buffer.indexOf（V8 的 SIMD memchr）定位候选 SOI，再做严格 JPEG 段头校验，
  // 避免把佳能 HDR PQ CR3 等无 JPEG 预览文件里偶发的 FF D8 FF 字节流误当成坏图返回
  let best = null, from = 0;
  for (;;) {
    const start = buf.indexOf(JPEG_SOI, from);
    if (start < 0) break;
    const end = findValidJpegEnd(buf, start);
    if (end > start) {
      const size = end - start;
      if (size > 3000 && (!best || size > best.size)) best = { start, size };
      from = end;
    } else {
      from = start + 3;
    }
  }
  return best ? Buffer.from(buf.subarray(best.start, best.start + best.size)) : null;
}

// 简单并发闸门（支持 AbortSignal：客户端走开后排队中的任务直接丢弃）
function limiter(max) {
  let active = 0; const q = [];
  const next = () => {
    while (active < max && q.length) {
      const job = q.shift();
      if (job.signal && job.signal.aborted) { job.rej(new Error('aborted')); continue; }
      active++;
      job.fn().then(job.res, job.rej).finally(() => { active--; next(); });
    }
  };
  return (fn, signal) => new Promise((res, rej) => {
    const job = { fn, res, rej, signal };
    if (signal) {
      signal.addEventListener('abort', () => {
        const i = q.indexOf(job);
        if (i >= 0) { q.splice(i, 1); rej(new Error('aborted')); }   // 还在排队→直接丢掉
      }, { once: true });
    }
    q.push(job);
    next();
  });
}
const CORES = Math.max(1, (os.cpus() || []).length);
// 并发按核数自适应：8 线程 → 小图 4 / 大图 2；2 线程(N4000 之类) → 2 / 1
const LIGHT_N = Math.max(2, Math.min(4, Math.round(CORES / 2)));
const HEAVY_N = Math.max(1, Math.min(2, Math.round(CORES / 4)));
const ffmpegGate = limiter(3);
const gateLight = limiter(LIGHT_N);
const gateHeavy = limiter(HEAVY_N);
const gateVideo = limiter(1);   // 视频抽帧最贵，一次只跑一个
const gateRawDev = limiter(1);  // RAW 显影提亮按需触发，一次只跑一个
const gateFor = (size) => (size > 20 * 1024 * 1024 ? gateHeavy : gateLight);

// sharp(libvips) 可选：装了就用它缩图（不起子进程、快 3~5 倍、内存低），没装回退 ffmpeg
let sharpLib = null;
try {
  sharpLib = require('sharp');
  sharpLib.concurrency(Math.max(1, Math.round(CORES / 2)));
  // Windows 下必须设 files: 0，避免 libvips 缓存文件句柄导致删除原图时报占用（0x80270027）
  sharpLib.cache({ memory: 64, files: IS_WIN ? 0 : 20 });
} catch { sharpLib = null; }

async function sharpThumb(input, maxPx) {
  // Windows 下若传文件路径，先读进 Buffer 再交给 sharp，彻底杜绝任何 OS 文件句柄残留
  const src = (IS_WIN && typeof input === 'string') ? await fsp.readFile(input) : input;
  return sharpLib(src)
    .rotate()                                   // 按 EXIF 方向摆正（ffmpeg 对 JPEG 不做这个）
    .resize({ width: maxPx, height: maxPx, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toBuffer();
}

// 追踪 serveFile 打开的活跃文件读取流，删除文件前立刻释放，防止 Windows 报文件占用
const activeReadStreams = new Map();
const streamKeyOf = (p) => (IS_WIN ? path.resolve(p).toLowerCase() : path.resolve(p));
function trackReadStream(abs, stream) {
  const k = streamKeyOf(abs);
  let set = activeReadStreams.get(k);
  if (!set) { set = new Set(); activeReadStreams.set(k, set); }
  set.add(stream);
  const cleanup = () => {
    const s = activeReadStreams.get(k);
    if (s) { s.delete(stream); if (!s.size) activeReadStreams.delete(k); }
  };
  stream.once('close', cleanup);
  stream.once('error', cleanup);
  return stream;
}
function releaseFileHandles(absList) {
  for (const abs of absList) {
    const k = streamKeyOf(abs);
    const set = activeReadStreams.get(k);
    if (set) {
      for (const s of [...set]) { try { s.destroy(); } catch {} }
      activeReadStreams.delete(k);
    }
  }
  if (IS_WIN && sharpLib) {
    try { sharpLib.cache(false); sharpLib.cache({ memory: 64, files: 0 }); } catch {}
  }
}

// ---- 缩略图生成“暂停”开关：播放视频时前端会调，避免抢 CPU/GPU 导致卡顿
// TTL 很短（30s）：即使前端没发 resume（关标签页/刷新/崩溃），最多 30 秒自动恢复。
// 前端在播视频时每 10s 发一次心跳续期。
let previewPaused = false;
let pauseTimer = null;
const activeChildren = new Set();

function pausePreviews(seconds = 12) {
  previewPaused = true;
  for (const p of activeChildren) { try { p.kill('SIGKILL'); } catch {} }
  clearTimeout(pauseTimer);
  pauseTimer = setTimeout(resumePreviews, Math.max(5, Math.min(seconds, 600)) * 1000);
}
function resumePreviews() {
  previewPaused = false;
  clearTimeout(pauseTimer);
  pauseTimer = null;
}

// RAW 显影模块（macOS 原生 CIRAWFilter + Windows/兜底 LibRaw 16-bit 线性显影与机内 Tone Curve）
const {
  makeRawDevPreview,
  makeRawEditThumb,
  hasRawEditThumb,
  estimateRawWb,
  clearRawLinearCache,
  invalidateRawLinearFile,
} = createRawDev({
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
});

// 原生 1:1 像素级清晰度与空间合焦图服务
const sharpnessSvc = createSharpnessService({
  sharpLib,
  kindOf,
  extractEmbeddedJpeg,
});

// 重复 / 相似照片筛选服务（两级漏斗：轻指纹聚类 + 按需 1:1 清晰度排序）
const duplicatesSvc = createDuplicatesService({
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
  isPreviewPaused: () => previewPaused,
  logOp,
});

function runSipsToJpeg(absFile, outFile, maxPx, timeoutMs = 30000, signal = null) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    const args = ['-s', 'format', 'jpeg', '-s', 'formatOptions', '82', '-Z', String(maxPx), absFile, '--out', outFile];
    const p = spawn('/usr/bin/sips', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    activeChildren.add(p);
    const onAbort = () => { try { p.kill('SIGKILL'); } catch {} reject(new Error('aborted')); };
    if (signal) {
      if (signal.aborted) { try { p.kill('SIGKILL'); } catch {} return reject(new Error('aborted')); }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const t = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('sips timeout')); }, timeoutMs);
    const done = () => { clearTimeout(t); activeChildren.delete(p); if (signal) signal.removeEventListener('abort', onAbort); };
    p.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 4000) stderr = stderr.slice(-2000); });
    p.on('error', (e) => { done(); reject(e); });
    p.on('close', (code) => {
      done();
      code === 0 ? resolve() : reject(new Error(`sips exit ${code}: ${stderr.slice(-200)}`));
    });
  });
}

function runFfmpeg(args, timeoutMs = 30000, signal = null, { pauseWithPreviews = true } = {}) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    // stdin/stdout 必须隔离：ffmpeg 若继承控制台会把终端切到鼠标输入模式（鼠标一动就吐乱码）
    const p = spawn(FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    if (pauseWithPreviews) activeChildren.add(p);
    const onAbort = () => { try { p.kill('SIGKILL'); } catch {} reject(new Error('aborted')); };
    if (signal) {
      if (signal.aborted) { try { p.kill('SIGKILL'); } catch {} return reject(new Error('aborted')); }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const t = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('ffmpeg timeout')); }, timeoutMs);
    const done = () => { clearTimeout(t); activeChildren.delete(p); if (signal) signal.removeEventListener('abort', onAbort); };
    p.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 8000) stderr = stderr.slice(-4000); });
    p.on('error', (e) => { done(); reject(e); });
    p.on('close', (code) => {
      done();
      code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-300)}`));
    });
  });
}

/** 把内存里的图片（或文件）缩到 maxPx 以内，返回 JPEG buffer */
function ffmpegScaleBuffer(input, maxPx, signal = null) {
  return new Promise((resolve, reject) => {
    const isPath = typeof input === 'string';
    const args = ['-hide_banner', '-loglevel', 'error'];
    if (isPath) args.push('-i', input);
    else args.push('-f', 'image2pipe', '-i', 'pipe:0');
    args.push('-map', '0:v:0', '-frames:v', '1',
      '-vf', `scale=${maxPx}:${maxPx}:force_original_aspect_ratio=decrease`,
      '-q:v', '5', '-f', 'image2', 'pipe:1');
    const p = spawn(FFMPEG, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    activeChildren.add(p);
    const chunks = []; let err = '';
    const onAbort = () => { try { p.kill('SIGKILL'); } catch {} reject(new Error('aborted')); };
    if (signal) {
      if (signal.aborted) { try { p.kill('SIGKILL'); } catch {} return reject(new Error('aborted')); }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const t = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('ffmpeg timeout')); }, 30000);
    p.stdout.on('data', (d) => chunks.push(d));
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => { clearTimeout(t); activeChildren.delete(p); reject(e); });
    p.on('close', (code) => {
      clearTimeout(t);
      activeChildren.delete(p);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (code === 0 && chunks.length) resolve(Buffer.concat(chunks));
      else reject(new Error(`ffmpeg exit ${code}: ${err.slice(-200)}`));
    });
    p.stdin.on('error', () => {});   // 别让 EPIPE 崩掉进程
    if (isPath) p.stdin.end(); else p.stdin.end(input);
  });
}

// ---------------------------------------------------------------- 缩略图 / 封面
const prevJobs = new Map();

/**
 * 解码 HEIF/HIF（含索尼/佳能 10-bit 分块 Tile Grid）并缩放到 maxPx 以内：
 * FFmpeg 7/8 默认会自动拼合 Tile Grid 为完整画面（但不能叠加 -map 0:v:0 与 -vf），
 * 先不带 -map/-vf 输出完整拼合 JPEG，再交由 sharp（或二次 ffmpeg）缩放到目标尺寸。
 */
async function ffmpegDecodeHeif(absFile, maxPx, signal = null) {
  const fullBuf = await new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-i', absFile, '-frames:v', '1', '-q:v', '3', '-f', 'image2', 'pipe:1'];
    const p = spawn(FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    activeChildren.add(p);
    const chunks = []; let err = '';
    const onAbort = () => { try { p.kill('SIGKILL'); } catch {} reject(new Error('aborted')); };
    if (signal) {
      if (signal.aborted) { try { p.kill('SIGKILL'); } catch {} return reject(new Error('aborted')); }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const t = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('ffmpeg heif timeout')); }, 30000);
    p.stdout.on('data', (d) => chunks.push(d));
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => { clearTimeout(t); activeChildren.delete(p); if (signal) signal.removeEventListener('abort', onAbort); reject(e); });
    p.on('close', (code) => {
      clearTimeout(t);
      activeChildren.delete(p);
      if (signal) signal.removeEventListener('abort', onAbort);
      const out = Buffer.concat(chunks);
      if (code === 0 && out.length > 500) resolve(out);
      else reject(new Error(err.trim() || `ffmpeg heif exit ${code}`));
    });
  });
  if (signal && signal.aborted) throw new Error('aborted');
  if (!maxPx || jpegWidth(fullBuf) <= maxPx) return fullBuf;
  if (sharpLib) {
    try { return await sharpThumb(fullBuf, maxPx); } catch {}
  }
  return ffmpegScaleBuffer(fullBuf, maxPx, signal);
}

/** 读 JPEG 尺寸（宽度） */
function jpegWidth(buf) {
  try {
    let i = 2;
    while (i < buf.length - 9) {
      if (buf[i] !== 0xFF) { i++; continue; }
      const m = buf[i + 1];
      if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) return buf.readUInt16BE(i + 7);
      i += 2 + buf.readUInt16BE(i + 2);
    }
  } catch {}
  return 0;
}

/**
 * 生成（或复用）一张缩略图，最长边 <= THUMB_MAX，返回 {file, mime}
 * - JPG/PNG 等：ffmpeg 缩到 640px（原图十几 MB，缩完几十 KB，浏览器解码也轻）
 * - RAW：内外嵌 JPEG 预览，再统一缩到 640px（否则光是预览就能吃掉 14 GiB 缓存）
 * - HEIF / 视频：ffmpeg 直接抽帧缩小
 */
async function makePreview(absFile, rel, signal = null, force = false) {
  const ext = extOf(absFile);
  const kind = kindOf(absFile);
  let st;
  try { st = await fsp.stat(absFile); } catch { return null; }
  const verTag = kind === 'heif' ? `${PREV_VERSION}_hif2` : PREV_VERSION;
  const key = sha1(`${rel}|${st.size}|${Math.round(st.mtimeMs)}|${verTag}`);
  const out = path.join(PREV_DIR, key + '.jpg');

  // 已有缓存（RAW 缓存顺手验前 4 字节，自动淘汰旧版误存的坏 JPEG 头）
  try {
    await fsp.access(out);
    if (kind !== 'raw' || await isValidCachedJpegHead(out)) {
      return { file: out, mime: 'image/jpeg' };
    }
    try { await fsp.unlink(out); } catch {}
  } catch {}
  // 缓存命中在上面已经返回了；走到这里说明需要现场生成
  if (previewPaused && !force) return null;   // 正在播放视频：不生成新的，避免抢 CPU/GPU
  if (prevJobs.has(key)) return prevJobs.get(key);

  const job = (async () => {
    await fsp.mkdir(PREV_DIR, { recursive: true });
    // 先写临时文件再改名：中途被杀掉（播放视频时会 kill）不会留下半张损坏的缓存
    const tmp = out.replace(/\.jpg$/, '.part.jpg');

    if (kind === 'raw') {
      const buf = await extractEmbeddedJpeg(absFile);
      if (!buf) {
        // 佳能 HDR PQ 模式下拍摄的 CR3 内嵌的是 HEVC 预览而非 JPEG：macOS 优先用 sips，Windows/兜底用内置 dcraw_emu 显影
        if (IS_MAC) {
          try {
            await gateFor(st.size)(() => runSipsToJpeg(absFile, tmp, THUMB_MAX, 30000, signal), signal);
            try { await fsp.unlink(out); } catch {}
            await fsp.rename(tmp, out);
            return { file: out, mime: 'image/jpeg' };
          } catch (e) {
            try { await fsp.unlink(tmp); } catch {}
            if (signal && signal.aborted) throw e;
          }
        }
        try {
          const r = await makeRawEditThumb(absFile, rel, 0, 0, 0, 0, 0, THUMB_MAX, signal, 0, 0, 0);
          if (r && r.file) {
            await fsp.copyFile(r.file, tmp);
            try { await fsp.unlink(out); } catch {}
            await fsp.rename(tmp, out);
            return { file: out, mime: 'image/jpeg' };
          }
        } catch (e) {
          try { await fsp.unlink(tmp); } catch {}
          if (signal && signal.aborted) throw e;
        }
        return null;
      }
      const gate = gateFor(buf.length);
      let data = buf;
      if (jpegWidth(buf) > THUMB_MAX) {
        data = sharpLib
          ? await gate(() => sharpThumb(buf, THUMB_MAX), signal).catch(() => gate(() => ffmpegScaleBuffer(buf, THUMB_MAX, signal), signal))
          : await gate(() => ffmpegScaleBuffer(buf, THUMB_MAX, signal), signal);
      }
      await fsp.writeFile(tmp, data);
      await fsp.rename(tmp, out);
      return { file: out, mime: 'image/jpeg' };
    }

    const scaled = `scale=${THUMB_MAX}:${THUMB_MAX}:force_original_aspect_ratio=decrease`;

    // 视频：优先硬件解码抽帧（Mac 用 VideoToolbox，Windows 用 Intel QSV，失败回退软件解码）
    if (kind === 'video') {
      // 硬件解码优先（Mac → VideoToolbox，Windows → Intel QSV，其它 → 软件）；
      // 先试 1 秒处（避开开头黑场），取不到再试第 0 帧（短片 / 开头就是正片）
      const hwAttempts = IS_MAC
        ? [
            { hw: ['-hwaccel', 'videotoolbox'], vf: scaled },
            { hw: [], vf: scaled },
          ]
        : IS_WIN
          ? [
              { hw: ['-hwaccel', 'qsv'], vf: `hwdownload,format=p010le,${scaled},format=yuvj420p` },
              { hw: ['-hwaccel', 'qsv'], vf: `hwdownload,format=nv12,${scaled},format=yuvj420p` },
              { hw: [], vf: scaled },
            ]
          : [{ hw: [], vf: scaled }];
      const attempts = [
        ...hwAttempts.map((a) => ({ ...a, ss: '1' })),
        { hw: [], ss: '0', vf: scaled },
      ];
      for (const at of attempts) {
        const args = ['-hide_banner', '-loglevel', 'error', '-y', ...at.hw, '-ss', at.ss, '-i', absFile,
          '-frames:v', '1', '-vf', at.vf, '-q:v', '5', tmp];
        try {
          await gateVideo(() => runFfmpeg(args, 30000, signal), signal);
          await fsp.rename(tmp, out);
          return { file: out, mime: 'image/jpeg' };
        } catch {
          try { await fsp.unlink(tmp); } catch {}
        }
      }
      return null;
    }

    // macOS 上 HEIF/HIF 优先用系统自带 sips（原生 ImageIO 支持 10-bit / tiled HIF 与 HDR 色彩映射）
    if (IS_MAC && kind === 'heif') {
      try {
        await gateFor(st.size)(() => runSipsToJpeg(absFile, tmp, THUMB_MAX, 30000, signal), signal);
        try { await fsp.unlink(out); } catch {}
        await fsp.rename(tmp, out);
        return { file: out, mime: 'image/jpeg' };
      } catch (e) {
        try { await fsp.unlink(tmp); } catch {}
        if (signal && signal.aborted) throw e;
      }
    }

    // Windows / Linux（及 macOS sips 失败兜底）HEIF/HIF：走 Tile Grid 完整拼合解码
    if (kind === 'heif') {
      try {
        const data = await gateFor(st.size)(() => ffmpegDecodeHeif(absFile, THUMB_MAX, signal), signal);
        await fsp.writeFile(tmp, data);
        try { await fsp.unlink(out); } catch {}
        await fsp.rename(tmp, out);
        return { file: out, mime: 'image/jpeg' };
      } catch (e) {
        try { await fsp.unlink(tmp); } catch {}
        if (signal && signal.aborted) throw e;
      }
    }

    // JPG：优先 sharp（快得多、不起进程）
    if (sharpLib && kind === 'jpg') {
      try {
        const data = await gateFor(st.size)(() => sharpThumb(absFile, THUMB_MAX), signal);
        await fsp.writeFile(tmp, data);
        await fsp.rename(tmp, out);
        return { file: out, mime: 'image/jpeg' };
      } catch (e) {
        if (signal && signal.aborted) throw e;
        // sharp 失败就继续走下面的 ffmpeg
      }
    }

    // JPG / HEIF（ffmpeg 兜底）
    try {
      const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', absFile, '-map', '0:v:0', '-frames:v', '1',
        '-vf', scaled, '-q:v', '5', tmp];
      await gateFor(st.size)(() => runFfmpeg(args, 30000, signal), signal);
      try { await fsp.unlink(out); } catch {}
      await fsp.rename(tmp, out);
      return { file: out, mime: 'image/jpeg' };
    } catch {
      try { await fsp.unlink(tmp); } catch {}
      if (kind === 'jpg') return { file: absFile, mime: MIME[ext] || 'image/jpeg' };   // 缩不了就发原图
      const buf = await extractEmbeddedJpeg(absFile, 1024 * 1024);
      if (buf) { await fsp.writeFile(tmp, buf); await fsp.rename(tmp, out); return { file: out, mime: 'image/jpeg' }; }
      return null;
    }
  })().finally(() => prevJobs.delete(key));

  prevJobs.set(key, job);
  return job;
}

// RAW 大图内嵌预览的小容量内存 LRU（前后翻页秒切，不反复读盘 12MB）
const rawBigCache = new Map();
const RAW_BIG_MAX_ITEMS = 8;
const RAW_BIG_MAX_BYTES = 48 * 1024 * 1024;
let rawBigCacheBytes = 0;

function getRawBigCache(key) {
  if (!rawBigCache.has(key)) return null;
  const buf = rawBigCache.get(key);
  rawBigCache.delete(key);
  rawBigCache.set(key, buf);
  return buf;
}
function setRawBigCache(key, buf) {
  if (!buf || buf.length > RAW_BIG_MAX_BYTES / 2) return;
  if (rawBigCache.has(key)) {
    rawBigCacheBytes -= rawBigCache.get(key).length;
    rawBigCache.delete(key);
  }
  rawBigCache.set(key, buf);
  rawBigCacheBytes += buf.length;
  while (rawBigCache.size > RAW_BIG_MAX_ITEMS || rawBigCacheBytes > RAW_BIG_MAX_BYTES) {
    const oldestKey = rawBigCache.keys().next().value;
    rawBigCacheBytes -= rawBigCache.get(oldestKey).length;
    rawBigCache.delete(oldestKey);
  }
}

/** 大图预览（看大图用）
 *  - RAW：异步抽内嵌全尺寸 JPEG，内存 LRU 缓存，不落盘
 *  - 超大 JPG/PNG：降采样到 2048px 并缓存（局域网/弱 WiFi 下关键，否则一张原图 52MB）
 *  - 其它：原图（想强制原图加 ?full=1）
 */
async function makeBigPreview(absFile, rel, signal = null) {
  const kind = kindOf(absFile);
  let st;
  try { st = await fsp.stat(absFile); } catch { return null; }

  if (kind === 'raw') {
    const key = `${absFile}|${st.size}|${Math.round(st.mtimeMs)}`;
    const cached = getRawBigCache(key);
    if (cached) return { buffer: cached, mime: 'image/jpeg' };
    const buf = await extractEmbeddedJpeg(absFile, 12 * 1024 * 1024);
    if (buf) {
      setRawBigCache(key, buf);
      return { buffer: buf, mime: 'image/jpeg' };
    }
    // 抽不到内嵌 JPEG（如佳能 HDR PQ CR3）：macOS 优先用 sips，Windows/兜底走 dcraw_emu 2048px 显影
    if (IS_MAC) {
      const BIG_MAX = 2048;
      const fkey = sha1(`${rel}|${st.size}|${Math.round(st.mtimeMs)}|big${BIG_MAX}`);
      const out = path.join(PREV_DIR, fkey + '-big.jpg');
      try {
        await fsp.access(out);
        return { file: out, mime: 'image/jpeg' };
      } catch {
        await fsp.mkdir(PREV_DIR, { recursive: true });
        const tmp = out.replace(/\.jpg$/, '.part.jpg');
        try {
          await gateFor(st.size)(() => runSipsToJpeg(absFile, tmp, BIG_MAX, 30000, signal), signal);
          await fsp.rename(tmp, out);
          return { file: out, mime: 'image/jpeg' };
        } catch {
          try { await fsp.unlink(tmp); } catch {}
        }
      }
    }
    try {
      const r = await makeRawDevPreview(absFile, rel, 0, 0, 0, false, 2048, signal);
      if (r && r.file) return { file: r.file, mime: 'image/jpeg' };
    } catch (e) {
      if (signal && signal.aborted) throw e;
    }
    return null;
  }

  const BIG_MAX = 2048;
  // HEIF 必须转（浏览器根本不能解 HEIC）；JPG 只有超大时才缩
  if (kind === 'heif' || (kind === 'jpg' && st.size > 3 * 1024 * 1024)) {
    const bigTag = kind === 'heif' ? `big${BIG_MAX}_hif2` : `big${BIG_MAX}`;
    const key = sha1(`${rel}|${st.size}|${Math.round(st.mtimeMs)}|${bigTag}`);
    const out = path.join(PREV_DIR, key + '-big.jpg');
    try {
      await fsp.access(out);
    } catch {
      await fsp.mkdir(PREV_DIR, { recursive: true });
      const tmp = out.replace(/\.jpg$/, '.part.jpg');
      try {
        if (IS_MAC && kind === 'heif') {
          await gateFor(st.size)(() => runSipsToJpeg(absFile, tmp, BIG_MAX, 30000, signal), signal);
          await fsp.rename(tmp, out);
          return { file: out, mime: 'image/jpeg' };
        }
        const buf = kind === 'heif'
          ? await gateFor(st.size)(() => ffmpegDecodeHeif(absFile, BIG_MAX, signal), signal).catch(() => null)
          : (sharpLib && kind === 'jpg'
            ? await gateFor(st.size)(() => sharpThumb(absFile, BIG_MAX), signal).catch(() => null)
            : null);
        const data = buf || await gateFor(st.size)(() => ffmpegScaleBuffer(absFile, BIG_MAX, signal), signal);
        await fsp.writeFile(tmp, data);
        await fsp.rename(tmp, out);
      } catch {
        try { await fsp.unlink(tmp); } catch {}
        return { file: absFile, mime: MIME[extOf(absFile)] || 'image/jpeg' };
      }
    }
    return { file: out, mime: 'image/jpeg' };
  }

  return { file: absFile, mime: MIME[extOf(absFile)] || 'image/jpeg' };
}

/** 判断 MP4 是否 faststart（moov 在 mdat 之前）；不 faststart 的浏览器必须整份下载才能播 */
async function isFaststart(abs) {
  let fd;
  try {
    fd = fs.openSync(abs, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, 4096, 0);
    let off = 0;
    while (off + 8 <= n) {
      let size = buf.readUInt32BE(off);
      const type = buf.toString('latin1', off + 4, off + 8);
      if (type === 'moov') return true;
      if (type === 'mdat') return false;
      if (size === 1) {                       // 64 位长度
        if (off + 16 > n) break;
        size = Number(buf.readBigUInt64BE(off + 8));
      }
      if (!size || size < 8) break;
      off += size;
    }
    return true;                              // 判断不了就按原文件处理
  } catch { return true; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

const playJobs = new Map();
const gateCompatibleVideo = limiter(1);
/** 缓存无损重封装或 H.264 兼容版。 */
async function ensurePlaybackFile(abs, rel, compatible = false) {
  const st = await fsp.stat(abs);
  const key = sha1(compatible
    ? `${abs}|${st.size}|${st.mtimeMs}|h264-v1`
    : `${rel}|${st.size}|${Math.round(st.mtimeMs)}|fs`);
  const out = path.join(PLAY_DIR, key + '.mp4');
  try { await fsp.access(out); return out; } catch {}
  if (playJobs.has(out)) return playJobs.get(out);

  const job = (async () => {
    await fsp.mkdir(PLAY_DIR, { recursive: true });
    const tmp = out.replace(/.mp4$/, '.part.mp4');
    try {
      const encode = () => runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y',
        ...(compatible ? ['-threads', '4'] : []), '-i', abs,
        ...(compatible ? [
          '-map', '0:V:0', '-map', '0:a:0?',
          '-vf', "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
          '-fpsmax', '30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
          '-threads', '4', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-ac', '2',
        ] : ['-c', 'copy']), '-movflags', '+faststart', tmp],
      20 * 60 * 1000, null, { pauseWithPreviews: false });
      if (compatible) await gateCompatibleVideo(encode);
      else await encode();
      await fsp.rename(tmp, out);
      trimPlayCache();
      return out;
    } catch (e) {
      try { await fsp.unlink(tmp); } catch {}
      console.error('  视频播放缓存生成失败:', rel, e.message.slice(0, 160));
      return null;
    }
  })().finally(() => playJobs.delete(out));

  playJobs.set(out, job);
  return job;
}

/** 播放缓存超限时删最旧的 */
async function trimPlayCache() {
  try {
    const names = await fsp.readdir(PLAY_DIR);
    let total = 0;
    const entries = [];
    for (const n of names) {
      if (n.endsWith('.part.mp4')) continue;
      try {
        const st = await fsp.stat(path.join(PLAY_DIR, n));
        total += st.size;
        entries.push({ p: path.join(PLAY_DIR, n), size: st.size, m: st.mtimeMs });
      } catch {}
    }
    if (total <= PLAY_CAP_BYTES) return;
    entries.sort((a, b) => a.m - b.m);
    let over = total - PLAY_CAP_BYTES * 0.9;
    for (const e of entries) {
      if (over <= 0) break;
      try { await fsp.unlink(e.p); over -= e.size; } catch {}
    }
  } catch {}
}

/** 缩略图缓存超限时，删最旧的（优先保护体积很小的已调色缩略图 -rt.jpg，避免进网格重解 RAW） */
async function trimPrevCache() {
  try {
    const names = await fsp.readdir(PREV_DIR);
    let total = 0;
    const entries = [];
    for (const n of names) {
      const full = path.join(PREV_DIR, n);
      if (n.endsWith('.part.jpg')) { try { await fsp.unlink(full); } catch {} continue; }   // 被中断的临时文件
      try {
        const s = await fsp.stat(full);
        total += s.size;
        entries.push({ p: full, size: s.size, m: s.mtimeMs, pin: n.endsWith('-rt.jpg') });
      } catch {}
    }
    if (total <= PREV_CAP_BYTES) return;
    // 普通预览与大图缓存先按最旧清理，已调色缩略图（~30KB/张）排到最后保护
    entries.sort((a, b) => (a.pin - b.pin) || (a.m - b.m));
    let over = total - PREV_CAP_BYTES * 0.9;
    let removed = 0;
    for (const e of entries) {
      if (over <= 0) break;
      try { await fsp.unlink(e.p); over -= e.size; removed++; } catch {}
    }
    console.log(`  缩略图缓存超限，已清理最旧的 ${removed} 个文件`);
  } catch {}
}

// 启动/切换目录后低优先级后台静默补齐缺失的已调色缩略图（如算法升级后老版本失效）
let warmRawThumbSeq = 0;
async function warmMissingRawEditThumbs() {
  if (!ROOT || !rawEditsMap.size) return;
  const seq = ++warmRawThumbSeq;
  const list = [...rawEditsMap.values()].filter((e) => e && e.rel);
  let built = 0;
  for (const e of list) {
    if (seq !== warmRawThumbSeq) return;
    // 视频播放或前台有实时解码任务时主动让路，绝不抢占交互响应
    while (previewPaused || activeChildren.size > 0) {
      await new Promise((r) => setTimeout(r, 800));
      if (seq !== warmRawThumbSeq) return;
    }
    const abs = resolveRel(e.rel);
    if (!abs || kindOf(abs) !== 'raw') continue;
    try {
      if (await hasRawEditThumb(abs, e.rel, e, THUMB_MAX)) continue;
      const res = await makeRawEditThumb(abs, e.rel, e.ev, e.sh, e.hl, e.temp, e.tint, THUMB_MAX, null, e.skin, e.whiten, e.rosy);
      if (res && res.file) built++;
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  if (built > 0) console.log(`  后台已静默预热 ${built} 张已调色 RAW 网格缩略图`);
}

// ---------------------------------------------------------------- 扫描
const isImageKind = (k) => k === 'jpg' || k === 'raw' || k === 'heif';

async function readHead(file, bytes) {
  let fh;
  try {
    fh = await fsp.open(file, 'r');
    const st = await fh.stat();
    const len = Math.min(st.size, bytes);
    if (len <= 0) return Buffer.alloc(0);
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    return bytesRead === len ? buf : buf.subarray(0, bytesRead);
  } catch { return null; } finally { if (fh) try { await fh.close(); } catch {} }
}

async function scanFolder(name, rootDir = ROOT) {
  const isRootLoose = name === '.';
  const absRoot = isRootLoose ? rootDir : path.join(rootDir, name);
  const displayName = isRootLoose ? (path.basename(rootDir) || rootDir) : name;
  const folder = {
    name: displayName, rel: name, bytes: 0, files: 0,
    exts: {}, kinds: {}, subdirs: [], fileList: [],
    tMin: Infinity, tMax: 0, cover: null, exif: null,
  };
  const subMap = new Map();
  const imageCandidates = [];

  async function walk(dir, recurse = true) {
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    await Promise.all(ents.map(async (e) => {
      if (e.name.startsWith('.')) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return recurse ? walk(p, true) : undefined;
      if (!e.isFile()) return;
      if (isIgnoredName(e.name)) return;
      let st;
      try { st = await fsp.stat(p); } catch { return; }
      const rel = path.relative(rootDir, p).split(path.sep).join('/');
      const ext = extOf(p);
      const kind = kindOf(p);

      folder.files++;
      folder.bytes += st.size;
      const ex = (folder.exts[ext] ||= { n: 0, b: 0 });
      ex.n++; ex.b += st.size;
      const kd = (folder.kinds[kind] ||= { n: 0, b: 0 });
      kd.n++; kd.b += st.size;
      if (st.mtimeMs < folder.tMin) folder.tMin = st.mtimeMs;
      if (st.mtimeMs > folder.tMax) folder.tMax = st.mtimeMs;
      folder.fileList.push([rel, st.size, Math.round(st.mtimeMs)]);

      if (!isRootLoose) {
        const dirRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
        if (dirRel && dirRel !== name) {
          // 真正的子文件夹（相对该文件夹的路径）
          const sub = dirRel.slice(name.length + 1);
          const a = subMap.get(sub) || { rel: sub, name: path.posix.basename(sub) || sub, bytes: 0, files: 0, kinds: {} };
          a.bytes += st.size; a.files++;
          const kk = (a.kinds[kind] ||= { n: 0, b: 0 }); kk.n++; kk.b += st.size;
          subMap.set(sub, a);
        }
      }
      if (isImageKind(kind) && imageCandidates.length < 12) imageCandidates.push(p);
    }));
  }

  await walk(absRoot, !isRootLoose);

  folder.fileList.sort((a, b) => a[0].localeCompare(b[0]));
  folder.subdirs = [...subMap.values()].sort((a, b) => a.rel.localeCompare(b.rel));
  if (folder.tMin === Infinity) folder.tMin = 0;

  // 封面：优先 JPG，其次 RAW/HEIF；**纯视频文件夹就用第一个视频的封面**
  const firstOf = (pred) => folder.fileList.find(([rel]) => pred(rel));
  const coverEntry =
    firstOf((rel) => kindOf(rel) === 'jpg' && !rel.includes('/')) ||
    firstOf((rel) => kindOf(rel) === 'jpg') ||
    firstOf((rel) => isImageKind(kindOf(rel))) ||
    firstOf((rel) => kindOf(rel) === 'video');
  folder.cover = coverEntry ? coverEntry[0] : null;
  folder.coverKind = coverEntry ? kindOf(coverEntry[0]) : null;

  // 抽样 EXIF（最多 3 张，只读文件头，很便宜）
  const samples = [];
  const imgs = imageCandidates.filter((p) => isImageKind(kindOf(p)));
  if (imgs.length) {
    const pick = [imgs[0], imgs[Math.floor(imgs.length / 2)], imgs[imgs.length - 1]];
    for (const p of pick) {
      if (!p) continue;
      const e = await readExifForFile(p);
      if (e) samples.push(e);
    }
  }
  const cams = {};
  for (const s of samples) if (s && s.camera) cams[s.camera] = (cams[s.camera] || 0) + 1;
  folder.exif = {
    cameras: Object.entries(cams).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ name: k, n: v })),
    sample: samples.find(Boolean) || null,
  };

  return folder;
}

async function scanAll() {
  if (!ROOT) {
    state.root = '';
    state.status = 'idle';
    state.folders = [];
    state.error = null;
    return;
  }
  if (state.status === 'scanning') return;
  const seq = ++scanSeq;
  const scanRoot = ROOT;
  // 有旧数据（缓存）时保留展示，逐个大文件夹原地替换；全新扫描则从空开始
  const displayMap = new Map(state.folders.map((f) => [f.rel, f]));
  const hadData = state.folders.length > 0;

  state.root = scanRoot;
  state.status = 'scanning';
  state.error = null;
  state.errors = [];
  state.startedAt = Date.now();
  state.finishedAt = 0;
  state.elapsedMs = 0;
  state.progress = { done: 0, total: 0, current: '', bytes: state.folders.reduce((a, f) => a + f.bytes, 0) };
  state.rescanOfCache = hadData;

  let ents;
  try { ents = await fsp.readdir(scanRoot, { withFileTypes: true }); }
  catch (e) {
    if (seq !== scanSeq) return;
    state.status = 'error';
    state.error = `无法读取 ${scanRoot}: ${e.message}`;
    return;
  }
  if (seq !== scanSeq) return;

  const dirs = ents.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort();
  const hasLooseFiles = ents.some((e) => e.isFile() && !e.name.startsWith('.') && !isIgnoredName(e.name));
  if (hasLooseFiles) dirs.unshift('.');
  state.progress.total = dirs.length;

  const queue = [...dirs];
  const fresh = new Map();
  const concurrency = 4;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (queue.length) {
      if (seq !== scanSeq) return;
      const name = queue.shift();
      state.progress.current = name === '.' ? (path.basename(scanRoot) || scanRoot) : name;
      try {
        const f = await scanFolder(name, scanRoot);
        if (seq !== scanSeq) return;
        fresh.set(f.rel, f);
        displayMap.set(f.rel, f);
        state.folders = [...displayMap.values()].sort((a, b) => a.name.localeCompare(b.name));
        foldersVersion++;
        state.progress.bytes = state.folders.reduce((a, x) => a + x.bytes, 0);
      } catch (e) {
        if (seq !== scanSeq) return;
        state.errors.push({ name, error: String((e && e.message) || e) });
      }
      state.progress.done++;
    }
  }));

  if (seq !== scanSeq) return;
  // 扫完了：只保留磁盘上确实存在的
  state.folders = [...fresh.values()].sort((a, b) => a.name.localeCompare(b.name));
  foldersVersion++;
  state.status = 'ready';
  state.fromCache = false;
  state.finishedAt = Date.now();
  state.elapsedMs = state.finishedAt - state.startedAt;
  const totalFiles = state.folders.reduce((a, f) => a + f.files, 0);
  const totalBytes = state.folders.reduce((a, f) => a + f.bytes, 0);
  logOp('扫描', `完成: ${state.folders.length} 个文件夹 / ${totalFiles} 个文件 (${fmtLogBytes(totalBytes)}, ${(state.elapsedMs / 1000).toFixed(2)}s)${state.errors.length ? ` · 异常 ${state.errors.length} 项` : ''}`);
  saveCache(scanRoot, state.folders, state.elapsedMs);
  duplicatesSvc.pruneMissingFromFolders(state.folders);
  trimPrevCache();
}

let saveTimer = null;
function saveCache(rootDir, folders, elapsedMs) {
  if (!rootDir) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      const target = indexFileFor(rootDir);
      const payload = {
        version: CACHE_VERSION, root: rootDir, builtAt: Date.now(),
        elapsedMs, folders,
      };
      const tmp = target + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify(payload));
      await fsp.rename(tmp, target);
    } catch (e) { console.error('缓存写入失败:', e.message); }
  }, 500);
}

async function loadCache(rootDir = ROOT) {
  if (!rootDir) return false;
  for (const file of [indexFileFor(rootDir), LEGACY_INDEX_FILE]) {
    try {
      const raw = await fsp.readFile(file, 'utf8');
      const data = JSON.parse(raw);
      if (data.version !== CACHE_VERSION || !sameRoot(path.resolve(data.root), rootDir)) continue;
      state.root = rootDir;
      state.folders = data.folders || [];
      foldersVersion++;
      state.elapsedMs = data.elapsedMs || 0;
      state.status = 'ready';
      state.fromCache = true;
      state.finishedAt = data.builtAt;
      return true;
    } catch {}
  }
  return false;
}

async function switchRoot(newPath) {
  const abs = path.resolve(String(newPath || '').trim());
  let st;
  try { st = await fsp.stat(abs); }
  catch { throw new Error(`路径不存在或无法访问：${abs}`); }
  if (!st.isDirectory()) throw new Error(`不是文件夹：${abs}`);

  scanSeq++;
  clearTimeout(saveTimer);
  ROOT = abs;
  rememberRoot(abs);
  await saveConfig();
  logOp('目录', `切换照片库 → ${ROOT}`);

  state.root = ROOT;
  state.status = 'idle';
  state.fromCache = false;
  state.startedAt = 0;
  state.finishedAt = 0;
  state.elapsedMs = 0;
  state.progress = { done: 0, total: 0, current: '', bytes: 0 };
  state.folders = [];
  foldersVersion++;
  state.errors = [];
  state.error = null;

  await loadFavorites(ROOT);
  await loadAlbumNames(ROOT);
  await loadAlbumCovers(ROOT);
  await loadDeleteRequests(ROOT);
  await loadRawEdits(ROOT);
  await duplicatesSvc.loadCache(ROOT);
  const loaded = await loadCache(ROOT);
  setTimeout(scanAll, loaded ? 200 : 0);
  setTimeout(() => { warmMissingRawEditThumbs().catch(() => {}); }, 4000);
  return { ok: true, root: ROOT, loaded };
}

// ---------------------------------------------------------------- HTTP 工具
function send(res, code, body, headers = {}) {
  res.writeHead(code, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
function sendJson(res, obj, req, cacheControl = 'no-store') {
  const buf = Buffer.from(JSON.stringify(obj));
  const accept = req?.headers['accept-encoding'] || '';
  if (accept.includes('gzip') && buf.length > 2048) {
    const gz = zlib.gzipSync(buf, { level: 6 });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', 'Content-Length': gz.length, 'Cache-Control': cacheControl });
    return res.end(gz);
  }
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': cacheControl });
  res.end(buf);
}

function resolveRel(rel) {
  if (!ROOT || typeof rel !== 'string' || !rel) return null;
  if (rel === '.') return ROOT;
  const abs = path.resolve(ROOT, rel);
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return null;
  return abs;
}

async function serveFile(req, res, abs, { immutable = false, download = false } = {}) {
  let st;
  try { st = await fsp.stat(abs); } catch { return send(res, 404, 'not found'); }
  if (!st.isFile()) return send(res, 404, 'not a file');

  const etag = `W/"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': MIME[extOf(abs)] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
    ETag: etag,
    'Last-Modified': new Date(st.mtimeMs).toUTCString(),
  };
  if (download) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(abs))}`;

  if (req.headers['if-none-match'] === etag) return send(res, 304, '', headers);

  const pipeStream = (stream) => {
    res.on('close', () => { if (!stream.destroyed) stream.destroy(); });
    stream.on('error', () => { try { res.end(); } catch {} });
    stream.pipe(res);
  };

  const range = req.headers.range;
  if (range && /^bytes=/.test(range)) {
    // 只处理第一段（多段请求极少见）；关键是支持 **后缀范围 bytes=-N**（取文件最后 N 字节）
    // 浏览器播放 moov 在末尾的 MP4 时，就是用 bytes=-N 去读索引的 —— 当成 0-N 会直接黑屏
    const spec = range.replace('bytes=', '').split(',')[0].trim();
    const m = /^(\d*)-(\d*)$/.exec(spec);
    let start, end;
    if (!m || (m[1] === '' && m[2] === '')) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    if (m[1] === '') {                        // 后缀：最后 N 字节
      const n = parseInt(m[2], 10);
      start = Math.max(0, st.size - n);
      end = st.size - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] === '' ? st.size - 1 : parseInt(m[2], 10);
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= st.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    end = Math.min(end, st.size - 1);
    headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    headers['Content-Length'] = end - start + 1;
    res.writeHead(206, headers);
    return pipeStream(trackReadStream(abs, fs.createReadStream(abs, { start, end })));
  }

  headers['Content-Length'] = st.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  pipeStream(trackReadStream(abs, fs.createReadStream(abs)));
}

const PLACEHOLDER = (label) => Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320"><rect width="320" height="320" fill="#1b1f27"/>` +
  `<text x="160" y="168" font-size="20" fill="#5b6473" text-anchor="middle" font-family="sans-serif">${label}</text></svg>`
);

// 最近 5 分钟内的删除撤销栈（按本机实际移入回收站/废纸篓记录，支持 Ctrl+Z / Cmd+Z 连续恢复）
const TRASH_UNDO_TTL_MS = 5 * 60 * 1000;
const TRASH_UNDO_MAX = 50;
const trashUndoStack = [];
let trashUndoExpiredFlag = false;

function pruneTrashUndoStack(now = Date.now()) {
  let prunedCurRoot = false;
  for (let i = trashUndoStack.length - 1; i >= 0; i--) {
    if (now - trashUndoStack[i].deletedAt > TRASH_UNDO_TTL_MS) {
      if (ROOT && sameRoot(trashUndoStack[i].root, ROOT)) prunedCurRoot = true;
      trashUndoStack.splice(i, 1);
    }
  }
  if (prunedCurRoot) trashUndoExpiredFlag = true;
  return prunedCurRoot;
}

async function deleteRelFiles(rawRels) {
  const rels = [...new Set((rawRels || []).filter((x) => typeof x === 'string' && x.trim()))];
  if (!rels.length) return { ok: false, error: '未指定要删除的文件', deleted: [], missing: [] };
  const targets = [];
  const missing = [];
  for (const r of rels) {
    const abs = resolveRel(r);
    if (!abs || abs === ROOT) return { ok: false, error: `非法路径：${r}`, deleted: [], missing: [] };
    let st;
    try { st = await fsp.stat(abs); } catch { missing.push(r); continue; }
    if (!st.isFile()) return { ok: false, error: `只能删除文件：${r}`, deleted: [], missing: [] };
    targets.push({ rel: r, abs, size: st.size, mt: Math.round(st.mtimeMs) });
  }
  if (!targets.length) return { ok: false, error: '文件已不存在', deleted: [], missing };

  // 记录删除前收藏状态，撤销删除时一并还原
  const preFavs = new Map();
  for (const t of targets) {
    const b = baseOfRel(t.rel);
    if (favoritesMap.has(b) && !preFavs.has(b)) preFavs.set(b, favoritesMap.get(b));
  }

  releaseFileHandles(targets.map((t) => t.abs));
  let trashErr = null;
  let trashMap = null;
  try {
    trashMap = await moveToTrash(targets.map((t) => t.abs));
  } catch (e) {
    trashErr = e;
  }
  // 核实磁盘上哪些文件确实已移入回收站（即使批量删除部分失败，也要把已删项同步清理出状态）
  const gone = [];
  const stillThere = [];
  for (const t of targets) {
    let exists = true;
    try { await fsp.access(t.abs); } catch { exists = false; }
    if (exists) stillThere.push(t);
    else gone.push(t);
  }
  if (gone.length) {
    const deletedBytes = gone.reduce((a, t) => a + (t.size || 0), 0);
    logOp('删除', `已移入回收站 (${gone.length} 个, ${fmtLogBytes(deletedBytes)}): ${gone.map((t) => t.rel).join(', ')}`);
    await removeFilesFromState(new Set(gone.map((t) => t.rel)));
    const prunedFavs = [];
    for (const [b, addedAt] of preFavs.entries()) {
      if (!favoritesMap.has(b)) prunedFavs.push({ base: b, addedAt });
    }
    const now = Date.now();
    pruneTrashUndoStack(now);
    trashUndoExpiredFlag = false;
    trashUndoStack.push({
      root: ROOT,
      deletedAt: now,
      items: gone.map((t) => ({
        rel: t.rel,
        abs: t.abs,
        size: t.size || 0,
        mt: t.mt || now,
        trashPath: (trashMap && trashMap.get(t.abs)) || '',
      })),
      favs: prunedFavs,
    });
    if (trashUndoStack.length > TRASH_UNDO_MAX) trashUndoStack.shift();

    for (const t of gone) {
      for (const k of exifCache.keys()) if (k.startsWith(t.abs + '|')) exifCache.delete(k);
      for (const k of rawBigCache.keys()) if (k.startsWith(t.abs + '|')) {
        rawBigCacheBytes -= rawBigCache.get(k).length;
        rawBigCache.delete(k);
      }
      invalidateRawLinearFile(t.abs);
      sharpnessSvc.invalidateFile(t.abs);
    }
    duplicatesSvc.invalidateRels(new Set(gone.map((t) => t.rel)));
  }
  if (stillThere.length || trashErr) {
    const errMsg = String((trashErr && trashErr.message) || trashErr || '部分文件未能移入回收站');
    logOp('删除失败', `${(stillThere.length ? stillThere : targets).map((t) => t.rel).join(', ')} -> ${errMsg}`, true);
    return { ok: false, error: errMsg, deleted: gone.map((t) => t.rel), failed: stillThere.map((t) => t.rel), missing };
  }
  return { ok: true, deleted: gone.map((t) => t.rel), failed: [], missing };
}

async function undoLastDelete() {
  const now = Date.now();
  pruneTrashUndoStack(now);
  let idx = -1;
  for (let i = trashUndoStack.length - 1; i >= 0; i--) {
    if (ROOT && sameRoot(trashUndoStack[i].root, ROOT)) { idx = i; break; }
  }
  if (idx < 0) {
    const expired = trashUndoExpiredFlag;
    trashUndoExpiredFlag = false;
    return {
      ok: false,
      expired,
      empty: !expired,
      error: expired
        ? `已超过 5 分钟撤销时限，请到系统${IS_WIN ? '回收站' : '废纸篓'}中手动恢复`
        : '暂无可恢复的删除记录',
    };
  }
  const entry = trashUndoStack.splice(idx, 1)[0];
  const { restored, failed } = await restoreFromTrash(
    entry.items.map((it) => ({ ...it, deletedAt: entry.deletedAt }))
  );
  const restoredMeta = [];
  for (const it of restored) {
    let size = it.size || 0;
    let mt = it.mt || Date.now();
    try {
      const st = await fsp.stat(it.abs);
      size = st.size;
      mt = Math.round(st.mtimeMs);
    } catch {}
    restoredMeta.push({ rel: it.rel, size, mt });
  }
  const restoredBases = new Set(restoredMeta.map((x) => baseOfRel(x.rel)));
  const restoredFavs = (entry.favs || []).filter((f) => restoredBases.has(f.base));
  if (restoredMeta.length) {
    await restoreFilesToState(restoredMeta, restoredFavs);
    const bytes = restoredMeta.reduce((a, x) => a + (x.size || 0), 0);
    logOp('恢复', `已从${IS_WIN ? '回收站' : '废纸篓'}恢复 (${restoredMeta.length} 个, ${fmtLogBytes(bytes)}): ${restoredMeta.map((x) => x.rel).join(', ')}`);
  }
  const firstRel = restoredMeta[0] ? restoredMeta[0].rel : '';
  const folderRel = firstRel ? (firstRel.includes('/') ? firstRel.slice(0, firstRel.indexOf('/')) : '.') : '';
  const base = firstRel ? baseOfRel(firstRel) : '';
  const remaining = trashUndoStack.filter((e) => ROOT && sameRoot(e.root, ROOT) && now - e.deletedAt <= TRASH_UNDO_TTL_MS).length;
  if (!restoredMeta.length) {
    const errMsg = (failed[0] && failed[0].error) || '恢复失败';
    logOp('恢复失败', `${entry.items.map((x) => x.rel).join(', ')} -> ${errMsg}`, true);
    return { ok: false, error: errMsg, restored: [], failed: failed.map((f) => ({ rel: f.item.rel, error: f.error })), remaining };
  }
  return {
    ok: true,
    restored: restoredMeta,
    failed: failed.map((f) => ({ rel: f.item.rel, error: f.error })),
    folderRel,
    base,
    favBases: restoredFavs.map((f) => f.base),
    remaining,
  };
}

// ---------------------------------------------------------------- 路由
async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  const rel = url.searchParams.get('rel') || '';

  if (p === '/' || p === '/index.html') {
    // 入口页不做长缓存，改了代码刷新就能看到
    const file = path.join(__dirname, 'public', 'index.html');
    let html;
    try { html = fs.readFileSync(file); } catch { return send(res, 500, 'index.html 不存在'); }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': html.length,
      'Cache-Control': 'no-cache, must-revalidate',
    });
    return res.end(html);
  }
  if (p === '/styles.css' || p.startsWith('/js/')) {
    const pubDir = path.join(__dirname, 'public');
    const baseDir = p === '/styles.css' ? pubDir : path.join(pubDir, 'js');
    const abs = path.resolve(pubDir, p.slice(1));
    if (!abs.startsWith(baseDir + path.sep)) return send(res, 403, 'forbidden');
    let buf;
    try { buf = fs.readFileSync(abs); } catch { return send(res, 404, 'not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[extOf(abs)] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-cache, must-revalidate',
    });
    return res.end(buf);
  }
  if (p === '/favicon.ico') return send(res, 204, '');

  // 扫描状态（前端轮询）
  if (p === '/api/state') {
    const isLocal = isLocalRequest(req);
    const visFolders = getVisibleFolders(isLocal);
    const t = totals(visFolders);
    const favExclude = (!isLocal && deleteRequestsMap.size) ? deleteRequestsMap : null;
    return sendJson(res, {
      root: ROOT, status: state.status, fromCache: state.fromCache,
      error: state.error,
      platform: process.platform,
      isLocal,
      recent: recentRoots,
      paused: previewPaused,
      urls: lanUrls(),
      startedAt: state.startedAt, finishedAt: state.finishedAt, elapsedMs: state.elapsedMs,
      progress: state.progress, totals: t, errors: state.errors,
      favorites: getFavoritesSummary(favExclude),
      rawEdits: getRawEditsObject(),
      deleteRequests: isLocal ? getDeleteRequestsSummary() : { count: 0, files: 0, bytes: 0 },
      folders: visFolders.map((f) => {
        const cov = resolveEffectiveCover(f);
        return {
          name: f.name, alias: albumNamesMap.get(f.rel) || '', rel: f.rel, bytes: f.bytes, files: f.files,
          exts: f.exts, kinds: f.kinds, subdirs: f.subdirs,
          tMin: f.tMin, tMax: f.tMax, cover: cov.cover, coverKind: cov.coverKind, customCover: cov.customCover, exif: f.exif,
        };
      }),
    }, req);
  }

  // 切换根目录（本机可任意指定；局域网设备仅允许在已有常用目录间切换）
  if (p === '/api/root' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const target = String(body.path || url.searchParams.get('path') || '').trim();
      if (!target) return sendJson(res, { ok: false, error: '路径不能为空' }, req);
      const abs = path.resolve(target);
      if (!isLocalRequest(req)) {
        const allowed = recentRoots.some((r) => sameRoot(r, abs)) || (ROOT && sameRoot(ROOT, abs));
        if (!allowed) return sendJson(res, { ok: false, error: '局域网访问仅支持切换已保存的常用目录' }, req);
      }
      const r = await switchRoot(abs);
      return sendJson(res, r, req);
    } catch (e) {
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  // 调用本机系统文件夹选择框（仅允许本机访问）
  if (p === '/api/root/pick' && req.method === 'POST') {
    if (!isLocalRequest(req)) {
      return sendJson(res, { ok: false, error: '系统文件夹选择器仅支持本机访问' }, req);
    }
    const picked = await pickNativeFolder();
    if (!picked.ok) return sendJson(res, picked, req);
    try {
      const r = await switchRoot(picked.path);
      return sendJson(res, r, req);
    } catch (e) {
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  // 从最近目录列表移除（仅允许本机访问）
  if (p === '/api/root/remove' && req.method === 'POST') {
    if (!isLocalRequest(req)) return sendJson(res, { ok: false, error: '仅本机可编辑常用目录' }, req);
    try {
      const body = await readJsonBody(req);
      const target = String(body.path || '').trim();
      if (target) {
        const abs = path.resolve(target);
        recentRoots = recentRoots.filter((r) => !sameRoot(r, abs));
        await saveConfig();
      }
      return sendJson(res, { ok: true, recent: recentRoots }, req);
    } catch (e) {
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  if (p === '/api/folder') {
    const isLocal = isLocalRequest(req);
    const rawFolder = state.folders.find((x) => x.rel === rel);
    const f = rawFolder ? (isLocal ? rawFolder : filterFolderForRemote(rawFolder)) : null;
    if (!f) return sendJson(res, { error: 'not found' }, req);
    const cov = resolveEffectiveCover(f);
    return sendJson(res, {
      name: f.name, alias: albumNamesMap.get(f.rel) || '', rel: f.rel, bytes: f.bytes, files: f.files, exts: f.exts,
      kinds: f.kinds, subdirs: f.subdirs, cover: cov.cover, coverKind: cov.coverKind, customCover: cov.customCover,
      exif: f.exif, fileList: f.fileList,
    }, req);
  }

  // 设置 / 清除相册自定义封面（持久化到 cache/covers-<hash>.json）
  if (p === '/api/folder/cover' && req.method === 'POST') {
    if (!ROOT) return sendJson(res, { ok: false, error: '未设置照片库目录' }, req);
    try {
      const body = await readJsonBody(req);
      const targetRel = typeof body.rel === 'string' ? body.rel : '';
      if (!isValidFolderRel(targetRel)) return sendJson(res, { ok: false, error: '非法文件夹标识' }, req);
      const coverRel = typeof body.cover === 'string' ? body.cover.trim() : '';
      const rawFolder = state.folders.find((x) => x.rel === targetRel);
      if (!coverRel) {
        albumCoversMap.delete(targetRel);
        await saveAlbumCovers(ROOT);
        const isLocal = isLocalRequest(req);
        const effFolder = rawFolder ? (isLocal ? rawFolder : filterFolderForRemote(rawFolder)) : null;
        const cov = resolveEffectiveCover(effFolder);
        logOp('封面', `${targetRel} -> (恢复默认)`);
        return sendJson(res, { ok: true, rel: targetRel, cover: cov.cover, coverKind: cov.coverKind, customCover: '' }, req);
      }
      if (!isCoverFileInFolder(targetRel, coverRel)) return sendJson(res, { ok: false, error: '非法封面文件路径' }, req);
      const kind = kindOf(coverRel);
      if (!isImageKind(kind) && kind !== 'video') return sendJson(res, { ok: false, error: '该文件类型不可设为封面' }, req);
      const inFolder = rawFolder && Array.isArray(rawFolder.fileList) && rawFolder.fileList.some(([r]) => r === coverRel);
      if (!inFolder) {
        const abs = resolveRel(coverRel);
        let isFile = false;
        try { isFile = !!(abs && (await fsp.stat(abs)).isFile()); } catch {}
        if (!isFile) return sendJson(res, { ok: false, error: '封面文件不存在' }, req);
      }
      albumCoversMap.set(targetRel, coverRel);
      await saveAlbumCovers(ROOT);
      logOp('封面', `${targetRel} -> ${coverRel}`);
      return sendJson(res, { ok: true, rel: targetRel, cover: coverRel, coverKind: kind, customCover: coverRel }, req);
    } catch (e) {
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  // 设置 / 清除相册自定义名称（不影响磁盘上的文件夹原名，持久化到 cache/albums-<hash>.json）
  if (p === '/api/folder/alias' && req.method === 'POST') {
    if (!ROOT) return sendJson(res, { ok: false, error: '未设置照片库目录' }, req);
    try {
      const body = await readJsonBody(req);
      const targetRel = typeof body.rel === 'string' ? body.rel : '';
      if (!isValidFolderRel(targetRel)) return sendJson(res, { ok: false, error: '非法文件夹标识' }, req);
      const existsInState = state.folders.some((x) => x.rel === targetRel);
      if (!existsInState) {
        const abs = resolveRel(targetRel);
        let isDir = false;
        try { isDir = !!(abs && (await fsp.stat(abs)).isDirectory()); } catch {}
        if (!isDir) return sendJson(res, { ok: false, error: '文件夹不存在' }, req);
      }
      const alias = sanitizeAlbumAlias(body.alias);
      if (alias) albumNamesMap.set(targetRel, alias);
      else albumNamesMap.delete(targetRel);
      await saveAlbumNames(ROOT);
      logOp('相册名', `${targetRel} -> ${alias || '(已清除)'}`);
      return sendJson(res, { ok: true, rel: targetRel, alias }, req);
    } catch (e) {
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  // 收藏相册虚拟文件夹
  if (p === '/api/favorites' && req.method === 'GET') {
    const isLocal = isLocalRequest(req);
    const favExclude = (!isLocal && deleteRequestsMap.size) ? deleteRequestsMap : null;
    const d = buildFavoritesData(favExclude);
    return sendJson(res, {
      name: '收藏相册',
      rel: '__favorites__',
      isFavorites: true,
      count: d.count,
      files: d.files,
      bytes: d.bytes,
      exts: d.exts,
      kinds: d.kinds,
      subdirs: [],
      cover: d.cover,
      coverKind: d.coverKind,
      fileList: d.fileList,
      addedAt: d.addedAt,
    }, req);
  }

  // 切换 / 设置单张照片收藏状态（按照片组 base 持久化到 cache/favorites-<hash>.json）
  if (p === '/api/favorites/toggle' && req.method === 'POST') {
    if (!ROOT) return sendJson(res, { ok: false, error: '未设置照片库目录' }, req);
    try {
      const body = await readJsonBody(req);
      const rawBase = typeof body.base === 'string' ? body.base : (typeof body.rel === 'string' ? baseOfRel(body.rel) : '');
      const base = rawBase.trim();
      if (!isValidFavBase(base)) return sendJson(res, { ok: false, error: '非法照片标识' }, req);
      const next = typeof body.favorite === 'boolean' ? body.favorite : !favoritesMap.has(base);
      if (next) favoritesMap.set(base, Date.now());
      else favoritesMap.delete(base);
      await saveFavorites(ROOT);
      logOp('收藏', `${next ? '+ ' : '- '}${base}`);
      return sendJson(res, { ok: true, base, favorited: next, favorites: getFavoritesSummary() }, req);
    } catch (e) {
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  if (p === '/api/media') {
    const abs = resolveRel(rel);
    if (!abs) return send(res, 400, 'bad path');
    return serveFile(req, res, abs);
  }

  // 原片支持 Range。按需使用 H.264 兼容版或无损重封装。
  if (p === '/api/play') {
    const abs = resolveRel(rel);
    if (!abs) return send(res, 400, 'bad path');
    if (!VIDEO_EXT.has(extOf(abs))) return serveFile(req, res, abs);
    if (url.searchParams.get('compatible') === '1') {
      const out = await ensurePlaybackFile(abs, rel, true);
      if (!out) return send(res, 503, 'video conversion failed');
      return serveFile(req, res, out);
    }
    // 默认直接给原文件：Range（含后缀范围）修好后，浏览器自己就能读末尾的 moov 播放
    if (url.searchParams.get('remux') !== '1') return serveFile(req, res, abs);
    try {
      const st2 = await fsp.stat(abs);
      if (st2.size > PLAY_CAP_BYTES) return serveFile(req, res, abs);   // 太大，别缓存
      if (await isFaststart(abs)) return serveFile(req, res, abs);
      const out = await ensurePlaybackFile(abs, rel);
      return serveFile(req, res, out || abs);
    } catch {
      return serveFile(req, res, abs);
    }
  }

  // 下载原文件：带正确的 Content-Disposition，否则浏览器会把文件名当 “media”、没有扩展名
  if (p === '/api/download') {
    const abs = resolveRel(rel);
    if (!abs) return send(res, 400, 'bad path');
    return serveFile(req, res, abs, { download: true });
  }

  if (p === '/api/exif') {
    const abs = resolveRel(rel);
    if (!abs) return send(res, 400, 'bad path');
    const exif = await readExifForFile(abs);
    return sendJson(res, { exif }, req, 'public, max-age=86400');
  }

  // 原生 1:1 像素级清晰度与 8×6 空间合焦图（高清预览模式下避免缩图抹平模糊）
  if (p === '/api/sharpness') {
    const abs = resolveRel(rel);
    if (!abs) return send(res, 400, 'bad path');
    try {
      const sharpRes = await sharpnessSvc.analyzeFile(abs);
      return sendJson(res, { ok: !!sharpRes, sharpness: sharpRes }, req, 'public, max-age=86400');
    } catch {
      return sendJson(res, { ok: false, sharpness: null }, req);
    }
  }

  // 缩略图（最长边 640px，统一缓存）
  if (p === '/api/prev') {
    const abs = resolveRel(rel);
    if (!abs) return send(res, 400, 'bad path');
    // 注意：暂停时也要能返回“已经生成好的”缩略图，否则整个相册全变占位图（曾经踩过）
    // 客户端走开（删掉 img.src / 关详情页 / 切文件夹）时，浏览器会取消请求，
    // 这里立刻 abort：排队中的任务丢弃、正在跑的 ffmpeg 直接 kill
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    try {
      const force = url.searchParams.get('force') === '1';
      const r = await makePreview(abs, rel, ac.signal, force);
      if (ac.signal.aborted) return;
      if (!r) {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=60' });
        return res.end(PLACEHOLDER(kindOf(abs).toUpperCase()));
      }
      return serveFile(req, res, r.file, { immutable: r.file !== abs });
    } catch (e) {
      if (ac.signal.aborted) return;
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      return res.end(PLACEHOLDER('ERR'));
    }
  }

  // RAW 曝光/暗部/高光/色温色调预览（按需解码，macOS 优先 CIRAWFilter，兜底 dcraw_emu）
  if (p === '/api/rawdev') {
    const abs = resolveRel(rel);
    if (!abs) return send(res, 400, 'bad path');
    if (kindOf(abs) !== 'raw') return send(res, 400, 'not a raw file');
    const ev = Number(url.searchParams.get('ev') || 0);
    const sh = Number(url.searchParams.get('sh') || 0);
    const hl = Number(url.searchParams.get('hl') || 0);
    const wbTemp = Number(url.searchParams.get('wt') || 0);
    const wbTint = Number(url.searchParams.get('wn') || 0);
    const skin = Number(url.searchParams.get('sk') || 0);
    const whiten = Number(url.searchParams.get('sw') || 0);
    const rosy = Number(url.searchParams.get('sr') || 0);
    const clip = url.searchParams.get('clip') === '1';
    const noisePct = url.searchParams.has('np') ? Number(url.searchParams.get('np')) : 0.3;
    const maxParam = url.searchParams.get('max');
    const maxPx = maxParam === '0' ? 0 : Number(maxParam || 2048);
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    try {
      const r = await makeRawDevPreview(abs, rel, ev, sh, hl, clip, maxPx, ac.signal, noisePct, wbTemp, wbTint, skin, whiten, rosy);
      if (ac.signal.aborted) return;
      if (!r) return send(res, 422, 'raw develop failed');
      return serveFile(req, res, r.file, { immutable: false });
    } catch {
      if (ac.signal.aborted) return;
      return send(res, 422, 'raw develop failed');
    }
  }

  // RAW 自动白平衡 / 吸管灰点校准（支持 ?rel=... 或 ?rel=...&fx=0..1&fy=0..1）
  if (p === '/api/rawwb') {
    const abs = resolveRel(rel);
    if (!abs) return send(res, 400, 'bad path');
    if (kindOf(abs) !== 'raw') return send(res, 400, 'not a raw file');
    const fx = url.searchParams.has('fx') ? Number(url.searchParams.get('fx')) : null;
    const fy = url.searchParams.has('fy') ? Number(url.searchParams.get('fy')) : null;
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    try {
      const wb = await estimateRawWb(abs, fx, fy, ac.signal);
      if (ac.signal.aborted) return;
      if (!wb) return sendJson(res, { ok: false, error: '白平衡估算失败' }, req);
      return sendJson(res, { ok: true, ...wb }, req);
    } catch {
      if (ac.signal.aborted) return;
      return sendJson(res, { ok: false, error: '白平衡估算失败' }, req);
    }
  }

  // 保存 / 清除单张照片的 RAW 调整参数，并零开销从已渲染缓存同步生成 640px 网格缩略图
  if (p === '/api/rawedits/set' && req.method === 'POST') {
    if (!ROOT) return sendJson(res, { ok: false, error: '未设置照片库目录' }, req);
    try {
      const body = await readJsonBody(req);
      const rawRel = typeof body.rel === 'string' ? body.rel.trim() : '';
      const rawBase = typeof body.base === 'string' ? body.base.trim() : (rawRel ? baseOfRel(rawRel) : '');
      if (!isValidFavBase(rawBase)) return sendJson(res, { ok: false, error: '非法照片标识' }, req);
      const norm = normalizeRawEditEntry({
        rel: rawRel,
        ev: body.ev,
        sh: body.sh,
        hl: body.hl,
        temp: body.temp,
        tint: body.tint,
        skin: body.skin,
        whiten: body.whiten,
        rosy: body.rosy,
        updatedAt: Date.now(),
      });
      if (!norm) {
        rawEditsMap.delete(rawBase);
        await saveRawEdits(ROOT);
        return sendJson(res, { ok: true, base: rawBase, edit: null }, req);
      }
      if (norm.rel && !isValidRequestRel(norm.rel)) norm.rel = '';
      rawEditsMap.set(rawBase, norm);
      await saveRawEdits(ROOT);
      let thumbReady = false;
      if (norm.rel) {
        const abs = resolveRel(norm.rel);
        if (abs && kindOf(abs) === 'raw') {
          try {
            const tr = await makeRawEditThumb(abs, norm.rel, norm.ev, norm.sh, norm.hl, norm.temp, norm.tint, THUMB_MAX, null, norm.skin, norm.whiten, norm.rosy);
            thumbReady = !!(tr && tr.file);
          } catch {}
        }
      }
      return sendJson(res, { ok: true, base: rawBase, edit: norm, thumbReady }, req);
    } catch (e) {
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  // 已调色 RAW 的网格缩略图（640px，优先从已落盘的 rawdev_v24 直接缩放，内容寻址永久缓存）
  if (p === '/api/rawthumb') {
    const abs = resolveRel(rel);
    if (!abs) return send(res, 400, 'bad path');
    if (kindOf(abs) !== 'raw') return send(res, 400, 'not a raw file');
    const ev = Number(url.searchParams.get('ev') || 0);
    const sh = Number(url.searchParams.get('sh') || 0);
    const hl = Number(url.searchParams.get('hl') || 0);
    const wbTemp = Number(url.searchParams.get('wt') || 0);
    const wbTint = Number(url.searchParams.get('wn') || 0);
    const skin = Number(url.searchParams.get('sk') || 0);
    const whiten = Number(url.searchParams.get('sw') || 0);
    const rosy = Number(url.searchParams.get('sr') || 0);
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    try {
      const r = await makeRawEditThumb(abs, rel, ev, sh, hl, wbTemp, wbTint, THUMB_MAX, ac.signal, skin, whiten, rosy);
      if (ac.signal.aborted) return;
      if (!r) return send(res, 422, 'raw thumb failed');
      return serveFile(req, res, r.file, { immutable: true });
    } catch {
      if (ac.signal.aborted) return;
      return send(res, 422, 'raw thumb failed');
    }
  }

  // 大图预览（点开看大图时用；RAW 直接抽内嵌全尺寸 JPEG，不落盘）
  if (p === '/api/bigprev') {
    const abs = resolveRel(rel);
    if (!abs) return send(res, 400, 'bad path');
    if (url.searchParams.get('full')) return serveFile(req, res, abs);
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    try {
      const r = await makeBigPreview(abs, rel, ac.signal);
      if (ac.signal.aborted) return;
      if (!r) return send(res, 404, 'no preview');
      if (r.buffer) {
        res.writeHead(200, { 'Content-Type': r.mime, 'Content-Length': r.buffer.length, 'Cache-Control': 'public, max-age=86400' });
        return res.end(r.buffer);
      }
      return serveFile(req, res, r.file, { immutable: r.file !== abs });
    } catch {
      return send(res, 404, 'no preview');
    }
  }

  if (p === '/api/reveal') {
    const abs = resolveRel(rel);
    if (!abs) return send(res, 400, 'bad path');
    try {
      let st = null;
      try { st = fs.statSync(abs); } catch {}
      const isDir = !!(st && st.isDirectory());
      if (IS_MAC) {
        spawn('open', isDir ? [abs] : ['-R', abs], { detached: true, stdio: 'ignore' }).unref();
      } else if (IS_WIN) {
        if (isDir) spawn('explorer.exe', [abs], { detached: true, windowsHide: false }).unref();
        else spawn('explorer.exe', ['/select,', abs], { detached: true, windowsHide: false }).unref();
      } else {
        spawn('xdg-open', [isDir ? abs : path.dirname(abs)], { detached: true, stdio: 'ignore' }).unref();
      }
      return sendJson(res, { ok: true }, req);
    } catch (e) { return sendJson(res, { ok: false, error: String(e.message) }, req); }
  }

  // 移入系统废纸篓 / 回收站（仅允许本机访问，不永久删除）
  if (p === '/api/delete' && req.method === 'POST') {
    if (!isLocalRequest(req)) {
      return sendJson(res, { ok: false, error: '仅允许本机执行删除操作' }, req);
    }
    try {
      const body = await readJsonBody(req);
      const rawRels = Array.isArray(body.rels) ? body.rels : (body.rel ? [body.rel] : []);
      const result = await deleteRelFiles(rawRels);
      return sendJson(res, { ...result, deleteRequests: getDeleteRequestsSummary() }, req);
    } catch (e) {
      logOp('删除失败', String((e && e.message) || e), true);
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  if (p === '/api/delete/undo' && req.method === 'POST') {
    if (!isLocalRequest(req)) {
      return sendJson(res, { ok: false, error: '仅允许本机撤销删除' }, req);
    }
    try {
      const result = await undoLastDelete();
      return sendJson(res, result, req);
    } catch (e) {
      logOp('恢复失败', String((e && e.message) || e), true);
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  // 远程删除申请摘要（轻量轮询，供本机实时显示“删除申请”按钮）
  if (p === '/api/delete-requests/summary' && req.method === 'GET') {
    const isLocal = isLocalRequest(req);
    return sendJson(res, {
      ok: true,
      deleteRequests: isLocal ? getDeleteRequestsSummary() : { count: 0, files: 0, bytes: 0 },
    }, req);
  }

  // 删除申请虚拟相册（仅本机查看待审核的远程删除申请）
  if (p === '/api/delete-requests' && req.method === 'GET') {
    if (!isLocalRequest(req)) {
      return sendJson(res, { ok: false, error: '仅本机可查看删除申请' }, req);
    }
    const d = buildDeleteRequestsData();
    return sendJson(res, {
      name: '删除申请',
      rel: '__delete_requests__',
      isDeleteRequests: true,
      count: d.count,
      files: d.files,
      bytes: d.bytes,
      exts: d.exts,
      kinds: d.kinds,
      subdirs: [],
      cover: d.cover,
      coverKind: d.coverKind,
      fileList: d.fileList,
      requestedAt: d.requestedAt,
    }, req);
  }

  // 提交删除申请（局域网远端浏览时调用；提交后远端不再显示这些文件）
  if (p === '/api/delete-requests/add' && req.method === 'POST') {
    if (!ROOT) return sendJson(res, { ok: false, error: '未设置照片库目录' }, req);
    try {
      const body = await readJsonBody(req);
      const rawRels = Array.isArray(body.rels) ? body.rels : (body.rel ? [body.rel] : []);
      const rels = [...new Set(rawRels.filter((x) => typeof x === 'string' && x.trim()))];
      if (!rels.length) return sendJson(res, { ok: false, error: '未指定要申请删除的文件' }, req);
      const now = Date.now();
      const by = formatClientIp(req);
      const added = [];
      for (const r of rels) {
        if (!isValidRequestRel(r)) return sendJson(res, { ok: false, error: `非法路径：${r}` }, req);
        const abs = resolveRel(r);
        let st;
        try { st = await fsp.stat(abs); } catch { continue; }
        if (!st.isFile()) return sendJson(res, { ok: false, error: `只能申请删除文件：${r}` }, req);
        deleteRequestsMap.set(r, { requestedAt: now, by });
        added.push(r);
      }
      if (!added.length) return sendJson(res, { ok: false, error: '文件已不存在' }, req);
      delReqVersion++;
      await saveDeleteRequests(ROOT);
      logOp('删除申请', `来自 ${by} (+${added.length} 个): ${added.join(', ')}`);
      return sendJson(res, {
        ok: true,
        added,
        deleteRequests: isLocalRequest(req) ? getDeleteRequestsSummary() : { count: 0, files: 0, bytes: 0 },
      }, req);
    } catch (e) {
      logOp('删除申请失败', String((e && e.message) || e), true);
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  // 本机一键批准删除申请（将全部或指定申请文件移入回收站）
  if (p === '/api/delete-requests/approve' && req.method === 'POST') {
    if (!isLocalRequest(req)) {
      return sendJson(res, { ok: false, error: '仅本机可执行删除申请' }, req);
    }
    try {
      const body = await readJsonBody(req);
      const isAll = !!body.all;
      const targetRels = isAll
        ? buildDeleteRequestsData().rels
        : [...new Set((Array.isArray(body.rels) ? body.rels : (body.rel ? [body.rel] : [])).filter((x) => typeof x === 'string' && x.trim()))];
      if (!targetRels.length) {
        if (isAll && deleteRequestsMap.size) {
          deleteRequestsMap.clear();
          delReqVersion++;
          await saveDeleteRequests(ROOT);
        }
        return sendJson(res, { ok: true, deleted: [], failed: [], deleteRequests: getDeleteRequestsSummary() }, req);
      }
      const result = await deleteRelFiles(targetRels);
      // 同步清理磁盘上已不存在的残留申请记录
      let staleCleaned = 0;
      if (result.missing && result.missing.length) {
        for (const r of result.missing) {
          if (deleteRequestsMap.delete(r)) staleCleaned++;
        }
      }
      if (isAll && result.ok && deleteRequestsMap.size) {
        // 全部删除成功时顺便清理掉已经不在索引里的历史幽灵项
        const aliveInIndex = new Set(buildDeleteRequestsData().rels);
        for (const r of [...deleteRequestsMap.keys()]) {
          if (!aliveInIndex.has(r)) {
            deleteRequestsMap.delete(r);
            staleCleaned++;
          }
        }
      }
      if (staleCleaned) {
        delReqVersion++;
        await saveDeleteRequests(ROOT);
      }
      return sendJson(res, { ...result, deleteRequests: getDeleteRequestsSummary() }, req);
    } catch (e) {
      logOp('批准删除申请失败', String((e && e.message) || e), true);
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  // 本机驳回 / 撤回删除申请（保留照片，远程将重新可见）
  if (p === '/api/delete-requests/reject' && req.method === 'POST') {
    if (!isLocalRequest(req)) {
      return sendJson(res, { ok: false, error: '仅本机可处理删除申请' }, req);
    }
    try {
      const body = await readJsonBody(req);
      const isAll = !!body.all;
      const removed = [];
      if (isAll) {
        for (const r of deleteRequestsMap.keys()) removed.push(r);
        deleteRequestsMap.clear();
      } else {
        const rawRels = Array.isArray(body.rels) ? body.rels : (body.rel ? [body.rel] : []);
        for (const r of rawRels) {
          if (typeof r === 'string' && deleteRequestsMap.delete(r)) removed.push(r);
        }
      }
      if (removed.length) {
        delReqVersion++;
        await saveDeleteRequests(ROOT);
        logOp('驳回删除申请', `已保留 (${removed.length} 个): ${removed.slice(0, 10).join(', ')}${removed.length > 10 ? ' …' : ''}`);
      }
      return sendJson(res, { ok: true, removed, deleteRequests: getDeleteRequestsSummary() }, req);
    } catch (e) {
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  if (p === '/api/rescan') {
    if (state.status !== 'scanning') {
      logOp('扫描', `手动触发重新扫描: ${ROOT}`);
      setTimeout(scanAll, 50);
    }
    return sendJson(res, { ok: true }, req);
  }

  if (p === '/api/preview/pause') {
    pausePreviews(Number(url.searchParams.get('t')) || 12);
    return sendJson(res, { ok: true, paused: true }, req);
  }
  if (p === '/api/preview/resume') {
    resumePreviews();
    return sendJson(res, { ok: true, paused: false }, req);
  }

  // 重复 / 相似照片筛选（按文件夹启动任务、轮询进度、取消任务）
  if (p === '/api/duplicates/start' && req.method === 'POST') {
    if (!ROOT) return sendJson(res, { ok: false, error: '未设置照片库目录' }, req);
    try {
      const body = await readJsonBody(req);
      const targetRel = typeof body.rel === 'string' ? body.rel : '';
      const level = typeof body.level === 'string' ? body.level : 'normal';
      if (!isValidFolderRel(targetRel)) return sendJson(res, { ok: false, error: '非法文件夹标识' }, req);
      const isLocal = isLocalRequest(req);
      const rawFolder = state.folders.find((x) => x.rel === targetRel);
      const f = rawFolder ? (isLocal ? rawFolder : filterFolderForRemote(rawFolder)) : null;
      if (!f) return sendJson(res, { ok: false, error: '文件夹不存在或尚未扫描完成' }, req);
      const snap = duplicatesSvc.startFolderJob(f, level);
      return sendJson(res, snap, req);
    } catch (e) {
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  if (p === '/api/duplicates/status' && req.method === 'GET') {
    const jobId = url.searchParams.get('jobId') || '';
    const snap = duplicatesSvc.getJobStatus(jobId);
    if (!snap) return sendJson(res, { ok: false, error: '任务不存在或已过期' }, req);
    return sendJson(res, snap, req);
  }

  if (p === '/api/duplicates/cancel' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const jobId = typeof body.jobId === 'string' ? body.jobId : '';
      duplicatesSvc.cancelJob(jobId);
      return sendJson(res, { ok: true }, req);
    } catch (e) {
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, req);
    }
  }

  if (p === '/api/cache/clear') {
    try { await fsp.rm(PREV_DIR, { recursive: true, force: true }); } catch {}
    clearRawLinearCache();
    rawBigCache.clear(); rawBigCacheBytes = 0;
    await duplicatesSvc.clearAllCaches();
    logOp('缓存', '已清空缩略图、RAW 显影与重复筛选缓存');
    return sendJson(res, { ok: true }, req);
  }

  if (p === '/api/cache/stats') {
    let files = 0, bytes = 0;
    try {
      for (const n of await fsp.readdir(PREV_DIR)) {
        try { const s = await fsp.stat(path.join(PREV_DIR, n)); files++; bytes += s.size; } catch {}
      }
    } catch {}
    let idx = 0;
    try {
      for (const n of await fsp.readdir(CACHE_DIR)) {
        if (/^index.*\.json$/.test(n)) {
          try { idx += (await fsp.stat(path.join(CACHE_DIR, n))).size; } catch {}
        }
      }
    } catch {}
    const dup = await duplicatesSvc.getCacheStats();
    return sendJson(res, { files, bytes, index: idx, cap: PREV_CAP_BYTES, dup }, req);
  }

  send(res, 404, 'not found');
}

// ---------------------------------------------------------------- 启动
(async () => {
  try { await fsp.mkdir(CACHE_DIR, { recursive: true }); } catch {}
  await loadFavorites(ROOT);
  await loadAlbumNames(ROOT);
  await loadAlbumCovers(ROOT);
  await loadDeleteRequests(ROOT);
  await loadRawEdits(ROOT);
  await duplicatesSvc.loadCache(ROOT);
  const loaded = await loadCache(ROOT);

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error('请求出错', req.url, e);
      try { send(res, 500, 'server error: ' + e.message); } catch {}
    });
  });
  const pidFile = path.join(CACHE_DIR, 'server.pid');
  const cleanupPid = () => {
    try {
      if (fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) fs.unlinkSync(pidFile);
    } catch {}
  };
  server.listen(PORT, HOST, () => {
    // 监听成功后再写入 server.pid，避免重复启动遇 EADDRINUSE 时覆盖掉正在运行的老进程 PID
    try { fs.writeFileSync(pidFile, String(process.pid)); } catch {}
    try { fs.writeFileSync(path.join(CACHE_DIR, 'port.txt'), String(PORT)); } catch {}
    process.once('exit', cleanupPid);
    process.once('SIGINT', () => { cleanupPid(); process.exit(0); });
    process.once('SIGTERM', () => { cleanupPid(); process.exit(0); });

    console.log(`\n  照片库总览  →  http://localhost:${PORT}`);
    const lan = lanUrls();
    if (HOST === '0.0.0.0' && lan.length) {
      console.log('  局域网访问  →  ' + lan.join('\n                 '));
      if (IS_WIN) console.log('  （手机/别的电脑用上面的地址；被防火墙拦就用管理员运行「开放局域网.bat」）');
      else console.log('  （手机/别的电脑连同一 WiFi 后用上面的地址即可访问）');
    }
    console.log(`  目录: ${ROOT || '（未选择，请在网页顶栏点击选择文件夹）'}  (PID ${process.pid})`);
    console.log(`  缩略图引擎: ${sharpLib ? 'sharp/libvips ' + sharpLib.versions.vips : 'ffmpeg（装 sharp 能快 3~5 倍：npm i sharp）'}`);
    console.log(`  CPU: ${CORES} 线程 → 并发 小图${LIGHT_N} / 大图${HEAVY_N}`);
    if (loaded) console.log(`  已加载缓存（${state.folders.length} 个文件夹），后台重新扫描中…`);
    console.log('  按 Ctrl+C 停止\n');
    if (ROOT) setTimeout(scanAll, loaded ? 400 : 0);
    setTimeout(trimPrevCache, 3000);
    if (ROOT) setTimeout(() => { warmMissingRawEditThumbs().catch(() => {}); }, 4500);
    // 预热 ffmpeg 与 Windows 原生回收站二进制：避免第一次用时卡顿
    try { spawn(FFMPEG, ['-version'], { stdio: 'ignore', windowsHide: true }).unref(); } catch {}
    if (IS_WIN) ensureWinTrashBin().catch(() => {});
  });
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`端口 ${PORT} 已被占用，可设置 PORT=其他端口 再启动`);
    else console.error(e);
    process.exit(1);
  });
})();
