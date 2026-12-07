/**
 * RAW 实时显影预览：曝光 / 暗部 / 高光 / 色温 / 色调 / 肤色提亮 / 肤色美白去黄 / 肤色粉嫩 / 自动与吸管白平衡 / 自动记住与对比重置 / 两级物理溢出检查
 */
'use strict';

// RAW 曝光（-4 ~ +4 EV，步进 0.5）、暗部提亮（0~200%）、高光压暗（0~200%）、
// 色温（-200~+200，冷蓝↔暖黄）、色调（-100~+100，绿↔品红）、
// 肤色提亮（0~200%）、肤色美白去黄（0~200%）、肤色粉嫩（0~200%）、两级线性溢出检查（G）
let rawEv = 0, rawSh = 0, rawHl = 0, rawTemp = 0, rawTint = 0, rawSkin = 0, rawWhite = 0, rawRosy = 0, rawClip = 0, rawDevTimer = null;
let rawCompareOrig = false;
let rawWbPickMode = false;
let rawWbBusy = false;
let rawWbToken = 0;
let pendingRawEditSave = null; // { base, rel, ev, sh, hl, temp, tint, skin, whiten, rosy }
const RAW_UNDO_MAX = 50;
let rawUndoStack = [];
let rawCommittedParams = { ev: 0, sh: 0, hl: 0, temp: 0, tint: 0, skin: 0, whiten: 0, rosy: 0 };
let copiedRawParams = null;

function currentRawParams() {
  return {
    ev: rawEv,
    sh: rawSh,
    hl: rawHl,
    temp: rawTemp,
    tint: rawTint,
    skin: rawSkin,
    whiten: rawWhite,
    rosy: rawRosy,
  };
}
function applyRawParamsToVars(p) {
  const src = p || {};
  rawEv = Number(src.ev) || 0;
  rawSh = Number(src.sh) || 0;
  rawHl = Number(src.hl) || 0;
  rawTemp = Math.round(Number(src.temp) || 0);
  rawTint = Math.round(Number(src.tint) || 0);
  rawSkin = Number(src.skin) || 0;
  rawWhite = Number(src.whiten) || 0;
  rawRosy = Number(src.rosy) || 0;
}

let rawNoisePct = (() => {
  try {
    const v = localStorage.getItem('rawNoisePct');
    if (v !== null) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0 && n <= 5) return Math.round(n * 1000) / 1000;
    }
  } catch {}
  return 0.1;
})();
let lastRawPreset = (() => {
  try {
    const p = JSON.parse(localStorage.getItem('rawPreset') || 'null');
    if (p && (Number(p.ev) || Number(p.sh) || Number(p.hl) || Number(p.temp) || Number(p.tint) || Number(p.skin) || Number(p.whiten) || Number(p.rosy))) {
      return {
        ev: Number(p.ev) || 0,
        sh: Number(p.sh) || 0,
        hl: Number(p.hl) || 0,
        temp: Number(p.temp) || 0,
        tint: Number(p.tint) || 0,
        skin: Number(p.skin) || 0,
        whiten: Number(p.whiten) || 0,
        rosy: Number(p.rosy) || 0,
      };
    }
  } catch {}
  return null;
})();

function fmtSignedInt(n) {
  const v = Math.round(Number(n) || 0);
  return v > 0 ? `+${v}` : String(v);
}

function formatRawPreset(ev, sh, hl, temp = 0, tint = 0, skin = 0, whiten = 0, rosy = 0) {
  const parts = [];
  if (ev) parts.push(`${ev > 0 ? '+' : ''}${ev} EV`);
  if (sh) parts.push(`暗部 ${Math.round(sh * 100)}%`);
  if (hl) parts.push(`高光 -${Math.round(hl * 100)}%`);
  if (temp) parts.push(`色温 ${fmtSignedInt(temp)}`);
  if (tint) parts.push(`色调 ${fmtSignedInt(tint)}`);
  if (skin) parts.push(`肤色 ${Math.round(skin * 100)}%`);
  if (whiten) parts.push(`美白 ${Math.round(whiten * 100)}%`);
  if (rosy) parts.push(`粉嫩 ${Math.round(rosy * 100)}%`);
  return parts.join(' · ');
}

function rawDevUrlFor(rawRel, params, clip = 0) {
  const ev = Number(params && params.ev) || 0;
  const sh = Number(params && params.sh) || 0;
  const hl = Number(params && params.hl) || 0;
  const temp = Math.round(Number(params && params.temp) || 0);
  const tint = Math.round(Number(params && params.tint) || 0);
  const skin = Number(params && params.skin) || 0;
  const whiten = Number(params && params.whiten) || 0;
  const rosy = Number(params && params.rosy) || 0;
  const maxPx = bigQuality === 'full' ? 0 : 2048;
  return `/api/rawdev?rel=${enc(rawRel)}&ev=${enc(ev)}&sh=${enc(sh)}&hl=${enc(hl)}&wt=${enc(temp)}&wn=${enc(tint)}&sk=${enc(skin)}&sw=${enc(whiten)}&sr=${enc(rosy)}&clip=${clip ? 1 : 0}&np=${enc(rawNoisePct)}&max=${maxPx}&v=30`;
}

function sameRawParams(a, b) {
  const pa = a || { ev: 0, sh: 0, hl: 0, temp: 0, tint: 0, skin: 0, whiten: 0, rosy: 0 };
  const pb = b || { ev: 0, sh: 0, hl: 0, temp: 0, tint: 0, skin: 0, whiten: 0, rosy: 0 };
  return Math.abs((pa.ev || 0) - (pb.ev || 0)) < 1e-4 &&
    Math.abs((pa.sh || 0) - (pb.sh || 0)) < 1e-4 &&
    Math.abs((pa.hl || 0) - (pb.hl || 0)) < 1e-4 &&
    Math.abs((pa.temp || 0) - (pb.temp || 0)) < 1e-4 &&
    Math.abs((pa.tint || 0) - (pb.tint || 0)) < 1e-4 &&
    Math.abs((pa.skin || 0) - (pb.skin || 0)) < 1e-4 &&
    Math.abs((pa.whiten || 0) - (pb.whiten || 0)) < 1e-4 &&
    Math.abs((pa.rosy || 0) - (pb.rosy || 0)) < 1e-4;
}

async function persistRawEdit(base, rawRel, params) {
  if (!base) return;
  const isZero = !params.ev && !params.sh && !params.hl && !params.temp && !params.tint && !params.skin && !params.whiten && !params.rosy;
  const existing = getSavedRawEdit(base);
  if (isZero && !existing) return;
  if (!isZero && existing && sameRawParams(existing, params)) return;

  const seq = ++rawEditIntentSeq;
  const optimistic = isZero
    ? null
    : {
      rel: rawRel || '',
      ev: params.ev || 0,
      sh: params.sh || 0,
      hl: params.hl || 0,
      temp: params.temp || 0,
      tint: params.tint || 0,
      skin: params.skin || 0,
      whiten: params.whiten || 0,
      rosy: params.rosy || 0,
      updatedAt: Date.now(),
    };
  rawEditPendingIntent.set(base, { edit: optimistic, seq });
  if (optimistic) rawEditsMap[base] = optimistic;
  else delete rawEditsMap[base];

  if (!optimistic) syncGridEditCard(base, null);

  try {
    const r = await fetch('/api/rawedits/set', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        base,
        rel: rawRel || '',
        ev: params.ev || 0,
        sh: params.sh || 0,
        hl: params.hl || 0,
        temp: params.temp || 0,
        tint: params.tint || 0,
        skin: params.skin || 0,
        whiten: params.whiten || 0,
        rosy: params.rosy || 0,
      }),
    });
    const d = await r.json();
    const curIntent = rawEditPendingIntent.get(base);
    if (curIntent && curIntent.seq === seq) rawEditPendingIntent.delete(base);
    if (!d || !d.ok) return;
    if (d.edit) rawEditsMap[base] = d.edit;
    else delete rawEditsMap[base];
    syncGridEditCard(base, d.edit || null);
  } catch {
    const curIntent = rawEditPendingIntent.get(base);
    if (curIntent && curIntent.seq === seq) rawEditPendingIntent.delete(base);
  }
}

function flushPendingRawEdit() {
  if (!pendingRawEditSave) return;
  const p = pendingRawEditSave;
  pendingRawEditSave = null;
  persistRawEdit(p.base, p.rel, p);
}

function setWbPickMode(on) {
  rawWbPickMode = !!on;
  const stage = $('#lbStage');
  if (stage) stage.classList.toggle('wb-picking', rawWbPickMode);
  const pickBtn = $('#btnWbPick');
  if (pickBtn) pickBtn.classList.toggle('active', rawWbPickMode);
}

function syncRawDevUI() {
  const evTxt = (rawEv > 0 ? '+' : '') + rawEv + ' EV';
  const evEl = $('#rawEvVal');
  if (evEl) evEl.textContent = rawEv >= 0 ? evTxt : '0 EV';
  const evDarkEl = $('#rawEvDarkVal');
  if (evDarkEl) evDarkEl.textContent = rawEv <= 0 ? evTxt : '0 EV';
  const shEl = $('#rawShVal');
  if (shEl) shEl.textContent = Math.round(rawSh * 100) + '%';
  const hlEl = $('#rawHlVal');
  if (hlEl) hlEl.textContent = rawHl ? `-${Math.round(rawHl * 100)}%` : '0%';
  const tempEl = $('#rawTempVal');
  if (tempEl) tempEl.textContent = fmtSignedInt(rawTemp);
  const tintEl = $('#rawTintVal');
  if (tintEl) tintEl.textContent = fmtSignedInt(rawTint);
  const skinEl = $('#rawSkinVal');
  if (skinEl) skinEl.textContent = Math.round(rawSkin * 100) + '%';
  const whiteEl = $('#rawWhiteVal');
  if (whiteEl) whiteEl.textContent = Math.round(rawWhite * 100) + '%';
  const rosyEl = $('#rawRosyVal');
  if (rosyEl) rosyEl.textContent = Math.round(rawRosy * 100) + '%';

  [...$('#rawDevSeg').children].forEach((b) => b.classList.toggle('active', Math.abs(Number(b.dataset.ev) - rawEv) < 1e-4));
  [...$('#rawDevDarkSeg').children].forEach((b) => b.classList.toggle('active', Math.abs(Number(b.dataset.ev) - rawEv) < 1e-4));
  [...$('#rawShadowSeg').children].forEach((b) => b.classList.toggle('active', Math.abs(Number(b.dataset.sh) - rawSh) < 1e-4));
  [...$('#rawHighlightSeg').children].forEach((b) => b.classList.toggle('active', Math.abs(Number(b.dataset.hl) - rawHl) < 1e-4));
  const tempSeg = $('#rawTempSeg');
  if (tempSeg) [...tempSeg.children].forEach((b) => b.classList.toggle('active', Math.abs(Number(b.dataset.wt) - rawTemp) < 1e-4));
  const tintSeg = $('#rawTintSeg');
  if (tintSeg) [...tintSeg.children].forEach((b) => b.classList.toggle('active', Math.abs(Number(b.dataset.wn) - rawTint) < 1e-4));
  const skinSeg = $('#rawSkinSeg');
  if (skinSeg) [...skinSeg.children].forEach((b) => b.classList.toggle('active', Math.abs(Number(b.dataset.sk) - rawSkin) < 1e-4));
  const whiteSeg = $('#rawWhiteSeg');
  if (whiteSeg) [...whiteSeg.children].forEach((b) => b.classList.toggle('active', Math.abs(Number(b.dataset.sw) - rawWhite) < 1e-4));
  const rosySeg = $('#rawRosySeg');
  if (rosySeg) [...rosySeg.children].forEach((b) => b.classList.toggle('active', Math.abs(Number(b.dataset.sr) - rawRosy) < 1e-4));

  const autoBtn = $('#btnWbAuto');
  if (autoBtn) {
    autoBtn.disabled = rawWbBusy;
    autoBtn.textContent = rawWbBusy ? '计算中…' : '自动';
  }
  const pickBtn = $('#btnWbPick');
  if (pickBtn) {
    pickBtn.disabled = rawWbBusy;
    pickBtn.classList.toggle('active', rawWbPickMode);
  }
  const stage = $('#lbStage');
  if (stage) stage.classList.toggle('wb-picking', rawWbPickMode);

  const clipBtn = $('#btnRawClip');
  if (clipBtn) clipBtn.classList.toggle('active', !!rawClip);
  const noiseBox = $('#rawNoiseBox');
  const noiseInp = $('#inpRawNoise');
  if (noiseBox) noiseBox.classList.toggle('on', !!rawClip && rawNoisePct > 0);
  if (noiseInp && document.activeElement !== noiseInp) noiseInp.value = String(rawNoisePct);

  const hasEdit = !!(rawEv || rawSh || rawHl || rawTemp || rawTint || rawSkin || rawWhite || rawRosy);
  const canUndo = rawUndoStack.length > 0 || !!(rawDevTimer && !sameRawParams(rawCommittedParams, currentRawParams()));
  const editBar = $('#rawEditBar');
  if (editBar) editBar.style.display = (hasEdit || rawCompareOrig || canUndo) ? '' : 'none';
  const cmpBtn = $('#btnRawCompare');
  if (cmpBtn) {
    cmpBtn.disabled = !hasEdit && !rawCompareOrig;
    cmpBtn.classList.toggle('active', rawCompareOrig);
    cmpBtn.textContent = rawCompareOrig ? '👁 对比中' : '👁 对比原图';
  }
  const undoBtn = $('#btnRawUndo');
  if (undoBtn) {
    undoBtn.disabled = !canUndo;
    if (canUndo) {
      const targetPrev = (rawDevTimer && !sameRawParams(rawCommittedParams, currentRawParams()))
        ? rawCommittedParams
        : rawUndoStack[rawUndoStack.length - 1];
      const prevTxt = formatRawPreset(targetPrev.ev, targetPrev.sh, targetPrev.hl, targetPrev.temp, targetPrev.tint, targetPrev.skin, targetPrev.whiten, targetPrev.rosy) || '原图';
      const steps = rawUndoStack.length + ((rawDevTimer && !sameRawParams(rawCommittedParams, currentRawParams())) ? 1 : 0);
      undoBtn.title = `回到上一步：${prevTxt}（共可撤销 ${steps} 步）`;
    } else {
      undoBtn.title = '暂无可撤销的修改';
    }
  }
  const resetBtn = $('#btnRawReset');
  if (resetBtn) resetBtn.disabled = !hasEdit && !rawCompareOrig;

  const applyBtn = $('#btnApplyLastRaw');
  if (applyBtn) {
    const same = lastRawPreset && sameRawParams(lastRawPreset, { ev: rawEv, sh: rawSh, hl: rawHl, temp: rawTemp, tint: rawTint, skin: rawSkin, whiten: rawWhite, rosy: rawRosy });
    if (lastRawPreset && !same) {
      applyBtn.textContent = `⚡ 套用上次 (${formatRawPreset(lastRawPreset.ev, lastRawPreset.sh, lastRawPreset.hl || 0, lastRawPreset.temp || 0, lastRawPreset.tint || 0, lastRawPreset.skin || 0, lastRawPreset.whiten || 0, lastRawPreset.rosy || 0)}) [空格]`;
      applyBtn.style.display = '';
    } else {
      applyBtn.style.display = 'none';
    }
  }
}

function resetRawDevState() {
  clearTimeout(rawDevTimer); rawDevTimer = null;
  pendingRawEditSave = null;
  rawWbToken++;
  rawWbBusy = false;
  rawCompareOrig = false;
  setWbPickMode(false);
  rawEv = 0; rawSh = 0; rawHl = 0; rawTemp = 0; rawTint = 0; rawSkin = 0; rawWhite = 0; rawRosy = 0; rawClip = 0;
  rawUndoStack = [];
  rawCommittedParams = currentRawParams();
  syncRawDevUI();
}

function loadSavedRawDevState(edit) {
  clearTimeout(rawDevTimer); rawDevTimer = null;
  pendingRawEditSave = null;
  rawWbToken++;
  rawWbBusy = false;
  rawCompareOrig = false;
  setWbPickMode(false);
  rawEv = Number(edit && edit.ev) || 0;
  rawSh = Number(edit && edit.sh) || 0;
  rawHl = Number(edit && edit.hl) || 0;
  rawTemp = Math.round(Number(edit && edit.temp) || 0);
  rawTint = Math.round(Number(edit && edit.tint) || 0);
  rawSkin = Number(edit && edit.skin) || 0;
  rawWhite = Number(edit && edit.whiten) || 0;
  rawRosy = Number(edit && edit.rosy) || 0;
  rawClip = 0;
  rawUndoStack = [];
  rawCommittedParams = currentRawParams();
  syncRawDevUI();
}

function applyRawDevPreview(opts = {}) {
  clearTimeout(rawDevTimer); rawDevTimer = null;
  const g = (window._shownGroups || [])[lbIndex];
  const raw = g && g.items.find((x) => x.kind === 'raw');
  const canvasEl = $('#lbCanvas');
  if (!g || !raw || !canvasEl) return;

  const isCompare = !!opts.compare || rawCompareOrig;
  const shouldPersist = opts.persist !== false && !isCompare;
  const recordHistory = opts.recordHistory !== false && !isCompare;
  const nextParams = currentRawParams();
  if (recordHistory && !sameRawParams(rawCommittedParams, nextParams)) {
    rawUndoStack.push({ ...rawCommittedParams });
    if (rawUndoStack.length > RAW_UNDO_MAX) rawUndoStack.shift();
    rawCommittedParams = { ...nextParams };
  }
  const ev = rawEv;
  const sh = rawSh;
  const hl = rawHl;
  const temp = rawTemp;
  const tint = rawTint;
  const skin = rawSkin;
  const whiten = rawWhite;
  const rosy = rawRosy;
  const clip = rawClip ? 1 : 0;

  if (!isCompare && (ev || sh || hl || temp || tint || skin || whiten || rosy)) {
    lastRawPreset = { ev, sh, hl, temp, tint, skin, whiten, rosy };
    try { localStorage.setItem('rawPreset', JSON.stringify(lastRawPreset)); } catch {}
  }
  syncRawDevUI();

  const presetTxt = formatRawPreset(ev, sh, hl, temp, tint, skin, whiten, rosy);
  const labelParts = [];
  if (isCompare) {
    labelParts.push(presetTxt ? `对比原图（已记住：${presetTxt}）` : '原预览');
  } else {
    if (presetTxt) labelParts.push(presetTxt);
    if (clip) labelParts.push(rawNoisePct > 0 ? `溢出(红高光/蓝死黑/浅蓝≤${rawNoisePct}%)` : '溢出(红高光/蓝死黑)');
  }
  const label = isCompare
    ? labelParts[0]
    : (labelParts.length ? `RAW ${labelParts.join(' · ')}` : '原预览');

  const nt = $('#qualityNote');
  const showOrig = isCompare || (!ev && !sh && !hl && !temp && !tint && !skin && !whiten && !rosy && !clip);
  const origDisp = (typeof resolveBigDisplay === 'function')
    ? resolveBigDisplay(g, { ignoreSavedEdit: true })
    : { src: bigSrcFor(g), kind: '' };
  const targetSrc = showOrig
    ? origDisp.src
    : rawDevUrlFor(raw.rel, { ev, sh, hl, temp, tint, skin, whiten, rosy }, clip);
  if (typeof syncFormatSegActive === 'function') {
    syncFormatSegActive(showOrig ? origDisp.kind : 'raw');
  }

  if (shouldPersist) {
    const isZero = !ev && !sh && !hl && !temp && !tint && !skin && !whiten && !rosy;
    if (isZero) {
      pendingRawEditSave = null;
      persistRawEdit(g.base, raw.rel, { ev: 0, sh: 0, hl: 0, temp: 0, tint: 0, skin: 0, whiten: 0, rosy: 0 });
    } else {
      pendingRawEditSave = { base: g.base, rel: raw.rel, ev, sh, hl, temp, tint, skin, whiten, rosy };
    }
  }

  const prevImg = (lbView && lbView.img && canvasEl.contains(lbView.img)) ? lbView.img : null;
  lbDropPending();
  if (prevImg) prevImg.classList.add('lb-stale');
  lbLoading = true;
  lbSpinner(true);
  if (nt) nt.textContent = showOrig ? (isCompare ? '切换原图对比…' : '恢复原预览…') : `${label} 解码中…`;

  const myIdx = lbIndex;
  const img = document.createElement('img');
  img.dataset.pending = '1';
  img.style.visibility = 'hidden';
  canvasEl.appendChild(img);

  const finish = async () => {
    if (!img.naturalWidth || !canvasEl.contains(img) || lbIndex !== myIdx) return;
    try { if (img.decode) await img.decode(); } catch {}
    if (!canvasEl.contains(img) || lbIndex !== myIdx) return;
    img.removeAttribute('data-pending');
    const keepZoom = typeof lbCaptureZoomState === 'function' ? lbCaptureZoomState() : null;
    lbReset(img, keepZoom);
    lbSpinner(false);
    lbLoading = false;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (canvasEl.contains(img)) lbKeepOnly(img);
    }));
    if (nt) nt.textContent = `${label} · ${img.naturalWidth}×${img.naturalHeight}`;
    scheduleLbSharpness(img, g, !isCompare && !!clip);
    if (shouldPersist && pendingRawEditSave && pendingRawEditSave.base === g.base) {
      flushPendingRawEdit();
    }
  };
  img.addEventListener('load', finish, { once: true });
  img.addEventListener('error', () => {
    if (!canvasEl.contains(img)) return;
    img.remove();
    if (prevImg) prevImg.classList.remove('lb-stale');
    lbSpinner(false);
    lbLoading = false;
    if (nt) nt.textContent = 'RAW 显影预览失败';
    toast('RAW 显影预览失败');
  }, { once: true });
  img.src = targetSrc;
  if (img.complete && img.naturalWidth) finish();
}

function scheduleRawDev() {
  rawCompareOrig = false;
  syncRawDevUI();
  clearTimeout(rawDevTimer);
  rawDevTimer = setTimeout(applyRawDevPreview, 180);
}

async function runAutoWb() {
  const g = (window._shownGroups || [])[lbIndex];
  const raw = g && !isVideoGroup(g) && g.items.find((x) => x.kind === 'raw');
  if (!raw || rawWbBusy) return;
  rawCompareOrig = false;
  setWbPickMode(false);
  const myTok = ++rawWbToken;
  const myIdx = lbIndex;
  rawWbBusy = true;
  syncRawDevUI();
  try {
    const r = await fetch(`/api/rawwb?rel=${enc(raw.rel)}`);
    const d = await r.json();
    if (myTok !== rawWbToken || lbIndex !== myIdx) return;
    if (!d || !d.ok) throw new Error((d && d.error) || '自动白平衡估算失败');
    rawTemp = Math.max(-200, Math.min(200, Math.round(Number(d.temp) || 0)));
    rawTint = Math.max(-100, Math.min(100, Math.round(Number(d.tint) || 0)));
    rawWbBusy = false;
    syncRawDevUI();
    applyRawDevPreview();
    if (!rawTemp && !rawTint) toast('自动白平衡：当前画面已接近中性');
    else toast(`自动白平衡：色温 ${fmtSignedInt(rawTemp)} · 色调 ${fmtSignedInt(rawTint)}`);
  } catch (e) {
    if (myTok !== rawWbToken) return;
    rawWbBusy = false;
    syncRawDevUI();
    toast('自动白平衡失败：' + e.message);
  }
}

async function pickWbAtClientPoint(clientX, clientY) {
  const g = (window._shownGroups || [])[lbIndex];
  const raw = g && !isVideoGroup(g) && g.items.find((x) => x.kind === 'raw');
  const v = lbView;
  const canvasEl = lbCanvas();
  setWbPickMode(false);
  if (!raw || !v || !canvasEl || rawWbBusy) return;
  const c = canvasEl.getBoundingClientRect();
  const ix = (clientX - c.left - v.tx) / v.scale;
  const iy = (clientY - c.top - v.ty) / v.scale;
  const fx = Math.max(0, Math.min(1, ix / v.nw));
  const fy = Math.max(0, Math.min(1, iy / v.nh));

  const myTok = ++rawWbToken;
  const myIdx = lbIndex;
  rawCompareOrig = false;
  rawWbBusy = true;
  syncRawDevUI();
  try {
    const r = await fetch(`/api/rawwb?rel=${enc(raw.rel)}&fx=${fx.toFixed(5)}&fy=${fy.toFixed(5)}`);
    const d = await r.json();
    if (myTok !== rawWbToken || lbIndex !== myIdx) return;
    if (!d || !d.ok) throw new Error((d && d.error) || '吸管采样失败');
    rawWbBusy = false;
    if (d.clipped) {
      syncRawDevUI();
      toast('采样点已高光过曝，请点未死白的灰/白区域');
      return;
    }
    rawTemp = Math.max(-200, Math.min(200, Math.round(Number(d.temp) || 0)));
    rawTint = Math.max(-100, Math.min(100, Math.round(Number(d.tint) || 0)));
    syncRawDevUI();
    applyRawDevPreview();
    toast(`吸管白平衡：色温 ${fmtSignedInt(rawTemp)} · 色调 ${fmtSignedInt(rawTint)}`);
  } catch (e) {
    if (myTok !== rawWbToken) return;
    rawWbBusy = false;
    syncRawDevUI();
    toast('吸管白平衡失败：' + e.message);
  }
}

$('#rawDevSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  rawCompareOrig = false;
  rawEv = Number(b.dataset.ev) || 0;
  syncRawDevUI();
  applyRawDevPreview();
});
$('#rawDevDarkSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  rawCompareOrig = false;
  rawEv = Number(b.dataset.ev) || 0;
  syncRawDevUI();
  applyRawDevPreview();
});
$('#rawShadowSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  rawCompareOrig = false;
  rawSh = Number(b.dataset.sh) || 0;
  syncRawDevUI();
  applyRawDevPreview();
});
$('#rawHighlightSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  rawCompareOrig = false;
  rawHl = Number(b.dataset.hl) || 0;
  syncRawDevUI();
  applyRawDevPreview();
});
$('#rawTempSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  rawCompareOrig = false;
  rawTemp = Number(b.dataset.wt) || 0;
  syncRawDevUI();
  applyRawDevPreview();
});
$('#rawTintSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  rawCompareOrig = false;
  rawTint = Number(b.dataset.wn) || 0;
  syncRawDevUI();
  applyRawDevPreview();
});
$('#rawSkinSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  rawCompareOrig = false;
  rawSkin = Number(b.dataset.sk) || 0;
  syncRawDevUI();
  applyRawDevPreview();
});
$('#rawWhiteSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  rawCompareOrig = false;
  rawWhite = Number(b.dataset.sw) || 0;
  syncRawDevUI();
  applyRawDevPreview();
});
$('#rawRosySeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  rawCompareOrig = false;
  rawRosy = Number(b.dataset.sr) || 0;
  syncRawDevUI();
  applyRawDevPreview();
});

const stepEv = (delta) => {
  rawEv = Math.max(-4, Math.min(4, Math.round((rawEv + delta) * 2) / 2));
  scheduleRawDev();
};
$('#btnEvMinus').addEventListener('click', () => stepEv(-0.5));
$('#btnEvPlus').addEventListener('click', () => stepEv(0.5));
$('#btnEvDarkMinus').addEventListener('click', () => stepEv(-0.5));
$('#btnEvDarkPlus').addEventListener('click', () => stepEv(0.5));
$('#btnShMinus').addEventListener('click', () => {
  rawSh = Math.max(0, Math.round((rawSh - 0.1) * 20) / 20);
  scheduleRawDev();
});
$('#btnShPlus').addEventListener('click', () => {
  rawSh = Math.min(2, Math.round((rawSh + 0.1) * 20) / 20);
  scheduleRawDev();
});
$('#btnHlMinus').addEventListener('click', () => {
  rawHl = Math.max(0, Math.round((rawHl - 0.1) * 20) / 20);
  scheduleRawDev();
});
$('#btnHlPlus').addEventListener('click', () => {
  rawHl = Math.min(2, Math.round((rawHl + 0.1) * 20) / 20);
  scheduleRawDev();
});
$('#btnTempMinus').addEventListener('click', () => {
  rawTemp = Math.max(-200, Math.round(rawTemp - 10));
  scheduleRawDev();
});
$('#btnTempPlus').addEventListener('click', () => {
  rawTemp = Math.min(200, Math.round(rawTemp + 10));
  scheduleRawDev();
});
$('#btnTintMinus').addEventListener('click', () => {
  rawTint = Math.max(-100, Math.round(rawTint - 5));
  scheduleRawDev();
});
$('#btnTintPlus').addEventListener('click', () => {
  rawTint = Math.min(100, Math.round(rawTint + 5));
  scheduleRawDev();
});
$('#btnSkinMinus').addEventListener('click', () => {
  rawSkin = Math.max(0, Math.round((rawSkin - 0.1) * 20) / 20);
  scheduleRawDev();
});
$('#btnSkinPlus').addEventListener('click', () => {
  rawSkin = Math.min(2, Math.round((rawSkin + 0.1) * 20) / 20);
  scheduleRawDev();
});
$('#btnWhiteMinus').addEventListener('click', () => {
  rawWhite = Math.max(0, Math.round((rawWhite - 0.1) * 20) / 20);
  scheduleRawDev();
});
$('#btnWhitePlus').addEventListener('click', () => {
  rawWhite = Math.min(2, Math.round((rawWhite + 0.1) * 20) / 20);
  scheduleRawDev();
});
$('#btnRosyMinus').addEventListener('click', () => {
  rawRosy = Math.max(0, Math.round((rawRosy - 0.1) * 20) / 20);
  scheduleRawDev();
});
$('#btnRosyPlus').addEventListener('click', () => {
  rawRosy = Math.min(2, Math.round((rawRosy + 0.1) * 20) / 20);
  scheduleRawDev();
});
$('#btnWbAuto').addEventListener('click', runAutoWb);
$('#btnWbPick').addEventListener('click', () => {
  const g = (window._shownGroups || [])[lbIndex];
  if (!g || isVideoGroup(g) || !g.items.find((x) => x.kind === 'raw')) return;
  const next = !rawWbPickMode;
  setWbPickMode(next);
  toast(next ? '吸管已开启：点击画面中的中性白/灰点校白（Esc 取消）' : '已取消白平衡吸管');
});
$('#btnRawCompare').addEventListener('click', () => {
  const g = (window._shownGroups || [])[lbIndex];
  if (!g || isVideoGroup(g) || !g.items.find((x) => x.kind === 'raw')) return;
  if (!(rawEv || rawSh || rawHl || rawTemp || rawTint || rawSkin || rawWhite || rawRosy) && !rawCompareOrig) return;
  rawCompareOrig = !rawCompareOrig;
  syncRawDevUI();
  applyRawDevPreview({ compare: rawCompareOrig, persist: false });
});
function undoRawEdit() {
  const g = (window._shownGroups || [])[lbIndex];
  if (!g || isVideoGroup(g) || !g.items.find((x) => x.kind === 'raw')) return;
  let prev = null;
  if (rawDevTimer && !sameRawParams(rawCommittedParams, currentRawParams())) {
    clearTimeout(rawDevTimer);
    rawDevTimer = null;
    prev = { ...rawCommittedParams };
  } else if (rawUndoStack.length) {
    prev = rawUndoStack.pop();
    rawCommittedParams = { ...prev };
  } else {
    return;
  }
  rawCompareOrig = false;
  applyRawParamsToVars(prev);
  syncRawDevUI();
  applyRawDevPreview({ recordHistory: false });
  const txt = formatRawPreset(prev.ev, prev.sh, prev.hl, prev.temp, prev.tint, prev.skin, prev.whiten, prev.rosy);
  toast(txt ? `已撤销（${txt}）` : '已撤销（回到原图）');
}
$('#btnRawUndo').addEventListener('click', undoRawEdit);
$('#btnRawReset').addEventListener('click', () => {
  const g = (window._shownGroups || [])[lbIndex];
  if (!g || isVideoGroup(g) || !g.items.find((x) => x.kind === 'raw')) return;
  rawCompareOrig = false;
  rawEv = 0; rawSh = 0; rawHl = 0; rawTemp = 0; rawTint = 0; rawSkin = 0; rawWhite = 0; rawRosy = 0;
  syncRawDevUI();
  applyRawDevPreview();
  toast('已重置为原图');
});

function copyRawParams() {
  const g = (window._shownGroups || [])[lbIndex];
  if (!g || !g.items.some((item) => item.kind === 'raw')) {
    toast('当前照片没有 RAW 文件');
    return;
  }
  const params = currentRawParams();
  if (sameRawParams(params, null)) {
    toast('当前照片没有可提取的 RAW 调整');
    return;
  }
  copiedRawParams = params;
  try { localStorage.setItem('copiedRawParams', JSON.stringify(params)); } catch {}
  toast('已提取 RAW 调整，按 V 应用');
}

function pasteRawParams() {
  const g = (window._shownGroups || [])[lbIndex];
  if (!g || !g.items.some((item) => item.kind === 'raw')) {
    toast('当前照片没有 RAW 文件');
    return;
  }
  let params = copiedRawParams;
  try { params = JSON.parse(localStorage.getItem('copiedRawParams')) || params; } catch {}
  if (sameRawParams(params, null)) {
    toast('请先在已调整的照片上按 C 提取 RAW 参数');
    return;
  }
  if (sameRawParams(params, currentRawParams()) && !rawCompareOrig) {
    toast('当前照片已使用这组 RAW 参数');
    return;
  }
  rawCompareOrig = false;
  rawWbToken++;
  rawWbBusy = false;
  setWbPickMode(false);
  applyRawParamsToVars(params);
  applyRawDevPreview();
}

function toggleLastRawPreset() {
  if (!lastRawPreset) return;
  const g = (window._shownGroups || [])[lbIndex];
  if (!g || isVideoGroup(g) || !g.items.find((x) => x.kind === 'raw')) return;
  rawCompareOrig = false;
  const pEv = lastRawPreset.ev || 0;
  const pSh = lastRawPreset.sh || 0;
  const pHl = lastRawPreset.hl || 0;
  const pTemp = lastRawPreset.temp || 0;
  const pTint = lastRawPreset.tint || 0;
  const pSkin = lastRawPreset.skin || 0;
  const pWhite = lastRawPreset.whiten || 0;
  const pRosy = lastRawPreset.rosy || 0;
  const same = sameRawParams(lastRawPreset, { ev: rawEv, sh: rawSh, hl: rawHl, temp: rawTemp, tint: rawTint, skin: rawSkin, whiten: rawWhite, rosy: rawRosy });
  if (same) {
    rawEv = 0;
    rawSh = 0;
    rawHl = 0;
    rawTemp = 0;
    rawTint = 0;
    rawSkin = 0;
    rawWhite = 0;
    rawRosy = 0;
  } else {
    rawEv = pEv;
    rawSh = pSh;
    rawHl = pHl;
    rawTemp = pTemp;
    rawTint = pTint;
    rawSkin = pSkin;
    rawWhite = pWhite;
    rawRosy = pRosy;
  }
  syncRawDevUI();
  applyRawDevPreview();
}

function toggleRawClip() {
  const g = (window._shownGroups || [])[lbIndex];
  if (!g || isVideoGroup(g) || !g.items.find((x) => x.kind === 'raw')) return;
  rawCompareOrig = false;
  rawClip = rawClip ? 0 : 1;
  syncRawDevUI();
  applyRawDevPreview({ persist: false });
}
function commitRawNoiseInput(autoEnable = true) {
  const inp = $('#inpRawNoise');
  if (!inp) return;
  const parsed = Number(String(inp.value).trim());
  const next = Number.isFinite(parsed)
    ? Math.max(0, Math.min(5, Math.round(parsed * 1000) / 1000))
    : rawNoisePct;
  const changed = Math.abs(next - rawNoisePct) > 1e-6;
  rawNoisePct = next;
  inp.value = String(rawNoisePct);
  try { localStorage.setItem('rawNoisePct', String(rawNoisePct)); } catch {}
  const g = (window._shownGroups || [])[lbIndex];
  if (!g || isVideoGroup(g) || !g.items.find((x) => x.kind === 'raw')) {
    syncRawDevUI();
    return;
  }
  if (changed || (autoEnable && !rawClip)) {
    rawCompareOrig = false;
    if (autoEnable && !rawClip) rawClip = 1;
    syncRawDevUI();
    applyRawDevPreview({ persist: false });
  } else {
    syncRawDevUI();
  }
}
$('#btnRawClip').addEventListener('click', toggleRawClip);
$('#inpRawNoise').addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter') {
    e.preventDefault();
    commitRawNoiseInput(true);
    e.target.blur();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.target.value = String(rawNoisePct);
    e.target.blur();
  }
});
$('#inpRawNoise').addEventListener('focus', (e) => { e.target.select(); });
$('#inpRawNoise').addEventListener('blur', () => commitRawNoiseInput(false));
$('#inpRawNoise').addEventListener('change', () => commitRawNoiseInput(true));
$('#btnApplyLastRaw').addEventListener('click', toggleLastRawPreset);
