/**
 * 重复 / 相似照片筛选面板：
 *  - 入口：文件夹页右上角「重复照片筛选」按钮（位于「在访达/资源管理器中打开」左侧）
 *  - 两级漏斗：后端先用轻指纹秒级聚类，再仅对命中相似组的照片做 1:1 清晰度评分并把最清晰的排第一位
 *  - 支持严格/标准/宽松即时重聚、清晰度优先/拍摄顺序切换、组内「保留最清晰，删其余」、无缝联动大图灯箱与 ⌘Z 撤销
 */
'use strict';

let dupMode = false;
let dupLevel = (() => {
  try {
    const v = localStorage.getItem('dupLevel');
    return (v === 'strict' || v === 'normal' || v === 'loose') ? v : 'normal';
  } catch { return 'normal'; }
})();
let dupSort = (() => {
  try {
    const v = localStorage.getItem('dupSort');
    return (v === 'sharp' || v === 'name') ? v : 'sharp';
  } catch { return 'sharp'; }
})();

let dupJobId = null;
let dupPollTimer = null;
let dupSnap = null;
let dupRenderedWhileRunning = false;
let dupIO = null;
let dupWant = new Set();
let dupActive = new Set();

const DUP_TIER_INFO = {
  exact:   { label: '几乎完全相同', cls: 'exact' },
  high:    { label: '高度相似',     cls: 'high' },
  similar: { label: '相似构图',     cls: 'similar' },
};

function syncDupControlsUI() {
  const lvSeg = $('#dupLevelSeg');
  if (lvSeg) [...lvSeg.children].forEach((b) => b.classList.toggle('active', b.dataset.lv === dupLevel));
  const sortSeg = $('#dupSortSeg');
  if (sortSeg) [...sortSeg.children].forEach((b) => b.classList.toggle('active', b.dataset.ds === dupSort));
  const btn = $('#btnDupFilter');
  if (btn) {
    btn.classList.toggle('active', dupMode);
    btn.setAttribute('aria-pressed', dupMode ? 'true' : 'false');
    btn.textContent = dupMode ? '✕ 退出重复筛选' : '📑 重复照片筛选';
  }
}

function abortDupThumbDownloads() {
  document.querySelectorAll('#dupGroups .card img').forEach((img) => {
    if (!img.complete) {
      const s = img.getAttribute('src');
      if (s) { img.dataset.src = s; img.removeAttribute('src'); }
    }
  });
  dupActive.clear();
  dupWant.clear();
}

function disconnectDupIO() {
  if (dupIO) { dupIO.disconnect(); dupIO = null; }
  abortDupThumbDownloads();
}

function pumpDupThumbs() {
  if (!dupIO) return;
  const vh = window.innerHeight || 800;
  const queued = [];
  for (const card of dupWant) {
    const img = card.querySelector('img');
    if (!img || !img.dataset.src || img.getAttribute('src')) continue;
    const r = card.getBoundingClientRect();
    queued.push({ card, img, d: Math.abs(r.top + r.height / 2 - vh / 2) });
  }
  if (!queued.length) return;
  queued.sort((a, b) => a.d - b.d);
  for (const { card, img } of queued) {
    if (dupActive.size >= GRID_CONCURRENCY) break;
    if (!dupIO) break;
    dupActive.add(card);
    let settled = false;
    let timer = null;
    const done = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      dupActive.delete(card);
      card.classList.remove('loading');
      pumpDupThumbs();
    };
    timer = setTimeout(() => {
      if (!img.complete) { try { img.removeAttribute('src'); } catch {} }
      done();
    }, 20000);
    img.addEventListener('load', done, { once: true });
    img.addEventListener('error', done, { once: true });
    img.src = img.dataset.src;
  }
}

function stopDupPolling() {
  if (dupPollTimer) {
    clearTimeout(dupPollTimer);
    dupPollTimer = null;
  }
}

function cancelActiveDupJob() {
  stopDupPolling();
  const jid = dupJobId;
  dupJobId = null;
  if (jid) {
    fetch('/api/duplicates/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: jid }),
      keepalive: true,
    }).catch(() => {});
  }
}

function setDupProgressUI(visible, pct = 0, text = '', showCancel = false) {
  const prog = $('#dupProg');
  const fill = $('#dupProgFill');
  const txt = $('#dupProgText');
  const cancelBtn = $('#btnDupCancel');
  if (prog) prog.style.display = visible ? '' : 'none';
  if (fill) fill.style.width = `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
  if (txt) txt.textContent = text;
  if (cancelBtn) cancelBtn.style.display = showCancel ? '' : 'none';
}

function buildDupSharpMeta(m, isTopInSharpSort, scoringRunning) {
  const s = m.sharpness;
  if (!s || typeof s.score !== 'number') {
    if (scoringRunning) return { cls: 'pending', text: '测锐中…', tip: '正在计算 1:1 清晰度…' };
    return null;
  }
  const cls = s.score >= 65 ? 'good' : (s.score >= 42 ? 'mid' : 'bad');
  const icon = s.mode === 'face' ? '👤' : (s.mode === 'af' ? '⌖' : '');
  const flags = [];
  if (s.backFocus) flags.push('跑焦');
  if (s.motionSuspected) flags.push((s.motionDir || '') + '抖');
  const flagTxt = flags.length ? ` · ${flags.join('/')}` : '';
  const tip = [
    `${s.mode === 'face' ? '人脸眼部' : (s.mode === 'af' ? '对焦点' : '主体全图')} 1:1 清晰度：${s.score} 分（${s.grade || ''}）`,
    s.bestW ? `边缘宽：${s.bestW}px` : '',
    s.backFocus ? '疑似跑焦（背景比主体更锐）' : '',
    s.motionSuspected ? `疑似${s.motionDir || ''}手抖拖影` : '',
  ].filter(Boolean).join('\n');

  if (isTopInSharpSort && m.isBest) {
    return { cls: 'best', text: `★ 最清晰 ${icon}${s.score}${flagTxt}`, tip };
  }
  return { cls, text: `${icon}${s.score}${flagTxt}`, tip };
}

function formatDupSharpBadge(m, isTopInSharpSort, scoringRunning) {
  const info = buildDupSharpMeta(m, isTopInSharpSort, scoringRunning);
  if (!info) return '';
  return `<span class="dup-sharp ${info.cls}" title="${escHtml(info.tip)}">${escHtml(info.text)}</span>`;
}

function getOrderedMembersForGroup(dg) {
  const list = (dg.members || []).slice();
  if (dupSort === 'name') {
    list.sort((a, b) => a.base.localeCompare(b.base));
  }
  return list;
}

function updateDupSummaryFromSnap() {
  const el = $('#dupSummary');
  if (!el) return;
  if (!dupSnap) { el.textContent = ''; return; }
  const groups = dupSnap.groups || [];
  const activeGroups = groups.filter((g) => (g.members || []).length >= 2);
  let dupPhotos = 0;
  let redundantPhotos = 0;
  let redundantBytes = 0;
  for (const g of activeGroups) {
    dupPhotos += g.members.length;
    redundantPhotos += Math.max(0, g.members.length - 1);
    for (let i = 1; i < g.members.length; i++) redundantBytes += g.members[i].size || 0;
  }
  if (dupSnap.status === 'running') {
    el.textContent = activeGroups.length
      ? `${fmtNum(activeGroups.length)} 组 · ${fmtNum(dupPhotos)} 张 · 预计可精简 ${fmtNum(redundantPhotos)} 张 (${fmtSize(redundantBytes)}) · 评估清晰度中…`
      : `分析中（共 ${fmtNum(dupSnap.totalPhotos)} 张照片）…`;
    return;
  }
  if (!activeGroups.length) {
    el.textContent = `已检 ${fmtNum(dupSnap.totalPhotos)} 张 · 未发现重复照片（${((dupSnap.elapsedMs || 0) / 1000).toFixed(1)}s）`;
    return;
  }
  const sec = ((dupSnap.elapsedMs || 0) / 1000).toFixed(1);
  el.textContent = `${fmtNum(activeGroups.length)} 组 · ${fmtNum(dupPhotos)} 张 · 可精简 ${fmtNum(redundantPhotos)} 张 (${fmtSize(redundantBytes)}) · ${sec}s`;
}

function renderDupGroups({ preserveScroll = false } = {}) {
  const box = $('#dupGroups');
  const detailEl = $('#detail');
  if (!box || !dupMode) return;
  const savedScroll = preserveScroll && detailEl ? detailEl.scrollTop : 0;

  // 若灯箱正好开着，记住当前正在看的照片 base，重排后自动校正 lbIndex 避免错位
  const lbOpen = $('#lb').classList.contains('show');
  const activeLbBase = (lbOpen && (window._shownGroups || [])[lbIndex]) ? window._shownGroups[lbIndex].base : null;

  disconnectDupIO();
  updateDupSummaryFromSnap();

  if (!dupSnap || !Array.isArray(dupSnap.groups)) {
    box.innerHTML = '';
    window._shownGroups = [];
    return;
  }

  const groupMap = new Map();
  for (const g of currentGroups) groupMap.set(g.base, g);

  const visibleDupGroups = [];
  for (const dg of dupSnap.groups) {
    const aliveMembers = [];
    for (const m of getOrderedMembersForGroup(dg)) {
      const realG = groupMap.get(m.base);
      if (realG) aliveMembers.push({ ...m, _real: realG });
    }
    if (aliveMembers.length >= 1) {
      // 若组原本 >=2 张但已删到只剩 1 张，仍短暂保留展示「已精简」提示，避免列表突然跳动
      visibleDupGroups.push({ ...dg, aliveMembers });
    }
  }

  if (!visibleDupGroups.length) {
    if (dupSnap.status === 'running') {
      box.innerHTML = '<div class="empty">正在扫描本文件夹照片特征…</div>';
    } else {
      const hint = dupLevel === 'strict'
        ? '当前为「严格」模式，可尝试切换到「标准」或「宽松」模式扩大匹配范围。'
        : (dupLevel === 'normal'
          ? '未发现高度相似或重复的照片。可尝试切换到「宽松」模式查看近似连拍。'
          : '本文件夹照片构图差异较大，未发现明显重复或相似照片。');
      box.innerHTML = `<div class="empty">${hint}</div>`;
    }
    window._shownGroups = [];
    return;
  }

  const scoringRunning = dupSnap.status === 'running' && dupSnap.phase === 'sharpness';
  const isRemote = STATE.isLocal === false;
  const shown = [];
  const html = [];

  visibleDupGroups.forEach((dg, gIdx) => {
    const members = dg.aliveMembers;
    const tierInfo = DUP_TIER_INFO[dg.tier] || DUP_TIER_INFO.similar;
    const totalBytes = members.reduce((a, m) => a + (m._real.size || 0), 0);
    const scored = members.map((m) => m.sharpness && typeof m.sharpness.score === 'number' ? m.sharpness.score : null).filter((v) => v !== null);
    const sharpSpread = scored.length >= 2
      ? `<span class="dup-spread">清晰度 <b>${Math.max(...scored)}</b> → ${Math.min(...scored)}</span>`
      : '';

    const canCleanRest = members.length >= 2;
    const restCount = members.length - 1;
    const restBytes = members.slice(1).reduce((a, m) => a + (m._real.size || 0), 0);
    const groupAllScored = !scoringRunning || members.every((x) => x.sharpness && typeof x.sharpness.score === 'number');
    const keepLabel = dupSort === 'sharp' && groupAllScored && members[0].isBest ? '保留最清晰' : '保留第 1 张';
    const actionBtn = canCleanRest
      ? `<button type="button" class="dup-del-rest btn-danger" data-gi="${gIdx}" title="${isRemote ? '申请删除本组除第 1 张外的其余照片' : '将本组除第 1 张外的其余照片移入系统废纸篓/回收站（弹出确认，5 分钟内可撤销）'}">🗑 ${keepLabel}，${isRemote ? '申请删' : '删'}其余 ${restCount} 张 (${fmtSize(restBytes)})</button>`
      : `<span class="dup-done-tag">✓ 已精简至 1 张</span>`;

    html.push(`<section class="dup-group${members.length < 2 ? ' resolved' : ''}" data-gid="${escHtml(dg.id)}">
      <div class="dup-gh">
        <div class="dup-gh-left">
          <span class="dup-gnum">第 ${gIdx + 1} 组</span>
          <span class="dup-gcnt">${members.length} 张</span>
          <span class="dup-tier ${tierInfo.cls}">${tierInfo.label}</span>
          <span class="dup-gsize">${fmtSize(totalBytes)}</span>
          ${sharpSpread}
        </div>
        <div class="dup-gh-right">${actionBtn}</div>
      </div>
      <div class="grid dup-grid">`);

    members.forEach((m, mIdx) => {
      const realG = m._real;
      const flatIdx = shown.length;
      shown.push(realG);
      const isTopBest = dupSort === 'sharp' && groupAllScored && mIdx === 0 && m.isBest;
      const sharpPill = formatDupSharpBadge(m, isTopBest, scoringRunning);
      const tags = realG.kinds.map((k) => `<span class="${kindClass(k)}">${KIND_LABEL[k]}</span>`).join('');
      const favMark = isGroupFavorited(realG) ? '<span class="fav-mark" title="已收藏">★</span>' : '';
      const rawEdit = realG.kinds.includes('raw') ? getSavedRawEdit(realG.base) : null;
      const editMark = rawEdit ? `<span class="edit-mark dup-edit-mark" title="${escHtml('已调色：' + formatRawEditSummary(rawEdit))}">${EDIT_MARK_SVG}</span>` : '';
      const shortName = realG.main.name.replace(/\.[^.]+$/, '');
      const isCov = isGroupCurrentCover(realG, currentFolder);
      const covBtn = coverCandidateRelForGroup(realG)
        ? `<button type="button" class="cover-btn${isCov ? ' is-cover' : ''}" title="${isCov ? '当前相册封面' : '设为相册封面'}">${isCov ? '✓ 当前封面' : '设为封面'}</button>`
        : '';
      const titleText = escHtml(`${realG.main.name} · ${fmtSize(realG.size)}`);

      html.push(`<div class="card loading dup-card${isTopBest ? ' is-best' : ''}" data-i="${flatIdx}" data-base="${escHtml(realG.base)}" title="${titleText}">
        <img data-src="${thumbSrcForGroup(realG)}" alt="" decoding="async" loading="lazy">
        ${sharpPill}
        ${editMark}${favMark}
        <div class="dup-cap">
          <span class="dup-fname">${escHtml(shortName)}</span>
          <span class="dup-fsize">${fmtSize(realG.size)}</span>
        </div>
        <div class="tag">${tags}</div>${covBtn}
      </div>`);
    });

    html.push(`</div></section>`);
  });

  box.innerHTML = html.join('');
  window._shownGroups = shown;

  // 校正灯箱索引（如果用户正在灯箱里看图）
  if (lbOpen && activeLbBase) {
    const newIdx = shown.findIndex((x) => x.base === activeLbBase);
    if (newIdx >= 0) lbIndex = newIdx;
  }

  // 懒加载缩略图（与主网格共用并发上限与中心优先策略）
  dupWant = new Set();
  dupActive = new Set();
  dupIO = new IntersectionObserver((ents) => {
    for (const e of ents) {
      const card = e.target;
      if (e.isIntersecting) {
        dupWant.add(card);
      } else {
        dupWant.delete(card);
        const img = card.querySelector('img');
        if (dupActive.has(card) && img && !img.complete && img.getAttribute('src')) {
          dupActive.delete(card);
          img.removeAttribute('src');
          card.classList.add('loading');
        }
      }
    }
    pumpDupThumbs();
  }, { root: detailEl || null, rootMargin: '180px' });
  box.querySelectorAll('.card').forEach((c) => dupIO.observe(c));
  pumpDupThumbs();

  if (preserveScroll && detailEl) detailEl.scrollTop = savedScroll;
}

/**
 * 清晰度分数随算随出：原地增量更新每张卡片的分数角标、组内顺序与组头极差，
 * 不销毁重建 DOM、不重新加载缩略图、不跳滚动条。
 */
function patchDupGroupsInPlace() {
  const box = $('#dupGroups');
  if (!box || !dupMode || !dupSnap || !Array.isArray(dupSnap.groups)) return false;
  const sections = box.querySelectorAll('.dup-group');
  if (!sections.length) return false;

  const secById = new Map();
  sections.forEach((s) => secById.set(s.dataset.gid, s));

  const groupMap = new Map();
  for (const g of currentGroups) groupMap.set(g.base, g);

  const lbOpen = $('#lb').classList.contains('show');
  const activeLbBase = (lbOpen && (window._shownGroups || [])[lbIndex]) ? window._shownGroups[lbIndex].base : null;
  const scoringRunning = dupSnap.status === 'running' && dupSnap.phase === 'sharpness';
  const isRemote = STATE.isLocal === false;

  updateDupSummaryFromSnap();

  const shown = [];
  let gIdx = 0;
  for (const dg of dupSnap.groups) {
    const aliveMembers = [];
    for (const m of getOrderedMembersForGroup(dg)) {
      const realG = groupMap.get(m.base);
      if (realG) aliveMembers.push({ ...m, _real: realG });
    }
    if (!aliveMembers.length) continue;

    const sec = secById.get(dg.id);
    if (!sec) return false; // 组结构不一致时回退完整渲染

    const grid = sec.querySelector('.dup-grid');
    if (!grid) return false;

    const cardByBase = new Map();
    grid.querySelectorAll('.card').forEach((c) => cardByBase.set(c.dataset.base, c));

    const groupAllScored = !scoringRunning || aliveMembers.every((x) => x.sharpness && typeof x.sharpness.score === 'number');

    // 原地更新每张卡片的分数角标、is-best 高亮、data-i 以及 DOM 顺序
    aliveMembers.forEach((m, mIdx) => {
      const realG = m._real;
      const flatIdx = shown.length;
      shown.push(realG);

      const card = cardByBase.get(realG.base);
      if (!card) return;

      const isTopBest = dupSort === 'sharp' && groupAllScored && mIdx === 0 && m.isBest;
      card.dataset.i = String(flatIdx);
      card.classList.toggle('is-best', isTopBest);

      const meta = buildDupSharpMeta(m, isTopBest, scoringRunning);
      let badge = card.querySelector('.dup-sharp');
      if (meta) {
        if (!badge) {
          badge = document.createElement('span');
          card.appendChild(badge);
        }
        const nextCls = `dup-sharp ${meta.cls}`;
        if (badge.className !== nextCls) badge.className = nextCls;
        if (badge.textContent !== meta.text) badge.textContent = meta.text;
        if (badge.title !== meta.tip) badge.title = meta.tip;
      } else if (badge) {
        badge.remove();
      }

      // 仅在顺序变化时移动现有 DOM 节点，<img> 保持已解码状态完全不闪烁
      const curAtPos = grid.children[mIdx];
      if (curAtPos !== card) {
        grid.insertBefore(card, curAtPos || null);
      }
    });

    // 原地更新组头清晰度区间与「保留最清晰，删其余」按钮文案
    const scored = aliveMembers
      .map((m) => m.sharpness && typeof m.sharpness.score === 'number' ? m.sharpness.score : null)
      .filter((v) => v !== null);
    const ghLeft = sec.querySelector('.dup-gh-left');
    if (ghLeft) {
      let sp = ghLeft.querySelector('.dup-spread');
      if (scored.length >= 2) {
        const html = `清晰度 <b>${Math.max(...scored)}</b> → ${Math.min(...scored)}`;
        if (!sp) {
          sp = document.createElement('span');
          sp.className = 'dup-spread';
          ghLeft.appendChild(sp);
        }
        if (sp.innerHTML !== html) sp.innerHTML = html;
      } else if (sp) {
        sp.remove();
      }
    }

    const delBtn = sec.querySelector('.dup-del-rest');
    if (delBtn && aliveMembers.length >= 2) {
      const restCount = aliveMembers.length - 1;
      const restBytes = aliveMembers.slice(1).reduce((a, m) => a + (m._real.size || 0), 0);
      const keepLabel = dupSort === 'sharp' && groupAllScored && aliveMembers[0].isBest ? '保留最清晰' : '保留第 1 张';
      const txt = `🗑 ${keepLabel}，${isRemote ? '申请删' : '删'}其余 ${restCount} 张 (${fmtSize(restBytes)})`;
      if (delBtn.textContent !== txt) delBtn.textContent = txt;
      delBtn.dataset.gi = String(gIdx);
    }

    gIdx++;
  }

  window._shownGroups = shown;
  if (lbOpen && activeLbBase) {
    const newIdx = shown.findIndex((x) => x.base === activeLbBase);
    if (newIdx >= 0) lbIndex = newIdx;
  }
  return true;
}

function handleDupSnapshot(snap) {
  if (!dupMode || !snap) return;
  if (dupJobId && snap.jobId && snap.jobId !== dupJobId) return;
  dupSnap = snap;

  if (snap.status === 'error') {
    stopDupPolling();
    dupJobId = null;
    setDupProgressUI(false);
    updateDupSummaryFromSnap();
    $('#dupGroups').innerHTML = `<div class="empty" style="color:var(--danger)">分析失败：${escHtml(snap.error || '未知错误')}</div>`;
    return;
  }

  if (snap.status === 'cancelled') {
    stopDupPolling();
    dupJobId = null;
    setDupProgressUI(false);
    if (!dupRenderedWhileRunning || !patchDupGroupsInPlace()) {
      renderDupGroups({ preserveScroll: true });
    }
    dupRenderedWhileRunning = false;
    return;
  }

  if (snap.status === 'running') {
    if (snap.phase === 'fingerprint') {
      const pct = snap.fpTotal ? (snap.fpDone / snap.fpTotal) * 60 : 5;
      const hitTxt = snap.fpCacheHits ? `（命中缓存 ${fmtNum(snap.fpCacheHits)}）` : '';
      setDupProgressUI(true, pct, `正在提取视觉指纹 ${fmtNum(snap.fpDone)} / ${fmtNum(snap.fpTotal)}${hitTxt}…`, true);
    } else if (snap.phase === 'cluster') {
      setDupProgressUI(true, 62, '正在聚类相似照片…', true);
    } else if (snap.phase === 'sharpness') {
      const pct = 64 + (snap.sharpTotal ? (snap.sharpDone / snap.sharpTotal) * 35 : 0);
      setDupProgressUI(
        true,
        pct,
        `已找到 ${fmtNum(snap.groupCount)} 组相似照片（${fmtNum(snap.dupPhotos)} 张，预计可精简 ${fmtNum(snap.redundantPhotos)} 张 · ${fmtSize(snap.redundantBytes)}），正在计算组内 1:1 清晰度 ${fmtNum(snap.sharpDone)} / ${fmtNum(snap.sharpTotal)}…`,
        true
      );
      if (!dupRenderedWhileRunning && Array.isArray(snap.groups) && snap.groups.length) {
        dupRenderedWhileRunning = true;
        renderDupGroups({ preserveScroll: false });
      } else if (dupRenderedWhileRunning) {
        patchDupGroupsInPlace();
      } else {
        updateDupSummaryFromSnap();
      }
    }
    return;
  }

  // status === 'done'
  stopDupPolling();
  dupJobId = null;
  setDupProgressUI(false);
  if (!dupRenderedWhileRunning || !patchDupGroupsInPlace()) {
    renderDupGroups({ preserveScroll: dupRenderedWhileRunning });
  }
  dupRenderedWhileRunning = false;
}

async function pollDupJob(jobId) {
  if (!dupMode || dupJobId !== jobId) return;
  try {
    const r = await fetch('/api/duplicates/status?jobId=' + enc(jobId));
    const d = await r.json();
    if (!dupMode || dupJobId !== jobId) return;
    if (!d || !d.ok) {
      stopDupPolling();
      setDupProgressUI(false);
      return;
    }
    handleDupSnapshot(d);
    if (d.status === 'running') {
      dupPollTimer = setTimeout(() => pollDupJob(jobId), 150);
    }
  } catch {
    if (dupMode && dupJobId === jobId) {
      dupPollTimer = setTimeout(() => pollDupJob(jobId), 500);
    }
  }
}

async function startDupScan() {
  if (!dupMode || !currentFolder || isVirtualFolder(currentFolder)) return;
  cancelActiveDupJob();
  dupSnap = null;
  dupRenderedWhileRunning = false;
  syncDupControlsUI();
  setDupProgressUI(true, 4, '正在启动重复照片分析…', true);
  $('#dupSummary').textContent = '';
  $('#dupGroups').innerHTML = '';

  try {
    const r = await fetch('/api/duplicates/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rel: currentFolder.rel, level: dupLevel }),
    });
    const d = await r.json();
    if (!dupMode) return;
    if (!d || !d.ok) {
      setDupProgressUI(false);
      $('#dupGroups').innerHTML = `<div class="empty" style="color:var(--danger)">${escHtml((d && d.error) || '无法启动分析（请确认已重启新版 server.js）')}</div>`;
      return;
    }
    dupJobId = d.jobId;
    handleDupSnapshot(d);
    if (d.status === 'running') {
      dupPollTimer = setTimeout(() => pollDupJob(d.jobId), 120);
    }
  } catch (e) {
    if (!dupMode) return;
    setDupProgressUI(false);
    $('#dupGroups').innerHTML = `<div class="empty" style="color:var(--danger)">请求失败：${escHtml(e.message || String(e))}</div>`;
  }
}

function enterDupMode() {
  if (!currentFolder || isVirtualFolder(currentFolder)) return;
  if (dupMode) { exitDupMode(); return; }
  dupMode = true;
  abortGridDownloads();
  if (gridIO) { gridIO.disconnect(); gridIO = null; }
  $('#grid').style.display = 'none';
  $('#dSubs').style.display = 'none';
  const fSeg = $('#filterSeg');
  if (fSeg) fSeg.style.display = 'none';
  const tSeg = $('#thumbSeg2');
  if (tSeg) tSeg.style.display = 'none';
  const gHint = $('#gridHint');
  if (gHint) gHint.textContent = '重复筛选视图 · 点击卡片看大图 · 可调小/中/大/特大尺寸';
  $('#dupPanel').style.display = '';
  syncDupControlsUI();
  startDupScan();
}

function exitDupMode({ restoreGrid = true } = {}) {
  if (!dupMode && !dupJobId) return;
  cancelActiveDupJob();
  disconnectDupIO();
  dupMode = false;
  dupSnap = null;
  dupRenderedWhileRunning = false;
  $('#dupPanel').style.display = 'none';
  $('#dupGroups').innerHTML = '';
  $('#grid').style.display = '';
  $('#dSubs').style.display = '';
  const fSeg = $('#filterSeg');
  if (fSeg) fSeg.style.display = '';
  const tSeg = $('#thumbSeg2');
  if (tSeg) tSeg.style.display = '';
  syncDupControlsUI();
  if (restoreGrid && currentFolder) renderGrid();
}

/** 组内一键「保留最清晰，删其余」确认弹窗（走标准 #delModal + 废纸篓 + 5 分钟 ⌘Z 撤销） */
function openDupDeleteRestModal(gIdx) {
  if (!dupMode || !dupSnap || !Array.isArray(dupSnap.groups)) return;
  const groupMap = new Map();
  for (const g of currentGroups) groupMap.set(g.base, g);

  const visibleDupGroups = [];
  for (const dg of dupSnap.groups) {
    const alive = [];
    for (const m of getOrderedMembersForGroup(dg)) {
      const realG = groupMap.get(m.base);
      if (realG) alive.push({ ...m, _real: realG });
    }
    if (alive.length >= 1) visibleDupGroups.push({ ...dg, alive });
  }
  const targetGroup = visibleDupGroups[gIdx];
  if (!targetGroup || targetGroup.alive.length < 2) return;

  const keepMember = targetGroup.alive[0];
  const dropMembers = targetGroup.alive.slice(1);
  const dropItems = [];
  for (const m of dropMembers) {
    for (const it of m._real.items) dropItems.push(it);
  }
  if (!dropItems.length) return;

  const totalBytes = dropItems.reduce((a, x) => a + (x.size || 0), 0);
  const tn = trashName();
  const isRemote = STATE.isLocal === false;
  const keepName = keepMember._real.main.name;
  const keepScoreTxt = (keepMember.sharpness && typeof keepMember.sharpness.score === 'number')
    ? `（清晰度 ${keepMember.sharpness.score} 分）`
    : '';

  $('#delTitle').textContent = isRemote ? '🗑 申请删除其余重复照片' : `🗑 保留第 1 张，其余移入${tn}`;
  $('#delNote').textContent = isRemote
    ? `将保留 ${keepName}${keepScoreTxt}，其余 ${dropMembers.length} 组照片（${dropItems.length} 个文件，${fmtSize(totalBytes)}）提交删除申请。`
    : `将保留 ${keepName}${keepScoreTxt}，其余 ${dropMembers.length} 组照片（${dropItems.length} 个文件，${fmtSize(totalBytes)}）移入系统${tn}（5 分钟内可撤销）。`;
  showDelErr('');

  const MAX_SHOW = 10;
  const rows = dropItems.slice(0, MAX_SHOW).map((it) =>
    `<div class="del-file"><span class="df-name">${escHtml(it.name)}</span><span class="df-size">${fmtSize(it.size)}</span></div>`
  );
  if (dropItems.length > MAX_SHOW) {
    rows.push(`<div class="del-file"><span class="df-name" style="color:var(--fg3)">… 以及其余 ${fmtNum(dropItems.length - MAX_SHOW)} 个文件</span><span class="df-size"></span></div>`);
  }
  $('#delFiles').innerHTML = rows.join('');

  const act = $('#delActions');
  act.innerHTML = '';
  const cancelBtn = document.createElement('button');
  cancelBtn.textContent = '取消';
  cancelBtn.addEventListener('click', closeDelModal);
  act.appendChild(cancelBtn);

  const confirmBtn = document.createElement('button');
  confirmBtn.id = 'btnDelConfirmAll';
  confirmBtn.className = 'btn-danger';
  confirmBtn.textContent = isRemote
    ? `🗑 全部申请删除 (${fmtSize(totalBytes)}) [D]`
    : `🗑 全部移入${tn} (${fmtSize(totalBytes)}) [D]`;
  confirmBtn.addEventListener('click', () => {
    execDeleteRels(dropItems.map((x) => x.rel), keepMember.base);
  });
  act.appendChild(confirmBtn);
  showDelModalEl();
}

/** 乐观删除后同步刷新重复筛选视图 */
function onDupFilesDeleted() {
  if (!dupMode || !dupSnap || !Array.isArray(dupSnap.groups)) return;
  const aliveBases = new Set(currentGroups.map((g) => g.base));
  for (const dg of dupSnap.groups) {
    dg.members = (dg.members || []).filter((m) => aliveBases.has(m.base));
    if (dg.members.length && dupSort === 'sharp') {
      dg.members.forEach((m, i) => {
        m.isBest = i === 0 && !!(m.sharpness && typeof m.sharpness.score === 'number');
      });
    }
  }
  renderDupGroups({ preserveScroll: true });
}

/** 撤销删除或回滚后重新聚类（100% 命中缓存，瞬间恢复） */
function onDupFilesRestored() {
  if (!dupMode || !currentFolder || isVirtualFolder(currentFolder)) return;
  startDupScan();
}

/** 收藏状态变化时同步更新重复卡片的星标 */
function syncDupFavMark(base) {
  if (!dupMode || !base) return;
  const card = document.querySelector(`#dupGroups .card[data-base="${CSS.escape(base)}"]`);
  if (!card) return;
  const fav = favoriteSet.has(base);
  let mark = card.querySelector('.fav-mark');
  if (fav && !mark) {
    mark = document.createElement('span');
    mark.className = 'fav-mark';
    mark.title = '已收藏';
    mark.textContent = '★';
    card.appendChild(mark);
  } else if (!fav && mark) {
    mark.remove();
  }
}

/** 封面变化时同步更新重复卡片的「设为封面」按钮 */
function syncDupCoverButtons() {
  if (!dupMode || !currentFolder || isVirtualFolder(currentFolder)) return;
  const groups = window._shownGroups || [];
  document.querySelectorAll('#dupGroups .card .cover-btn').forEach((btn) => {
    const card = btn.closest('.card');
    const g = card && groups[+card.dataset.i];
    const isCov = isGroupCurrentCover(g, currentFolder);
    btn.classList.toggle('is-cover', isCov);
    btn.textContent = isCov ? '✓ 当前封面' : '设为封面';
    btn.title = isCov ? '当前相册封面' : '设为相册封面';
  });
}

// ---------------------------------------------------------------- 事件绑定
const btnDupFilterEl = $('#btnDupFilter');
if (btnDupFilterEl) {
  btnDupFilterEl.addEventListener('click', () => {
    if (dupMode) exitDupMode();
    else enterDupMode();
  });
}

const btnDupExitEl = $('#btnDupExit');
if (btnDupExitEl) btnDupExitEl.addEventListener('click', () => exitDupMode());

const btnDupCancelEl = $('#btnDupCancel');
if (btnDupCancelEl) {
  btnDupCancelEl.addEventListener('click', () => {
    cancelActiveDupJob();
    setDupProgressUI(false);
    if (dupSnap && Array.isArray(dupSnap.groups) && dupSnap.groups.length) {
      dupSnap.status = 'cancelled';
      renderDupGroups({ preserveScroll: true });
      toast('已停止后续清晰度分析，保留当前已聚类结果');
    } else {
      exitDupMode();
      toast('已取消重复照片分析');
    }
  });
}

const dupLevelSegEl = $('#dupLevelSeg');
if (dupLevelSegEl) {
  dupLevelSegEl.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !b.dataset.lv || b.dataset.lv === dupLevel) return;
    dupLevel = b.dataset.lv;
    try { localStorage.setItem('dupLevel', dupLevel); } catch {}
    syncDupControlsUI();
    startDupScan();
  });
}

const dupSortSegEl = $('#dupSortSeg');
if (dupSortSegEl) {
  dupSortSegEl.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !b.dataset.ds || b.dataset.ds === dupSort) return;
    dupSort = b.dataset.ds;
    try { localStorage.setItem('dupSort', dupSort); } catch {}
    syncDupControlsUI();
    renderDupGroups({ preserveScroll: true });
  });
}

const dupGroupsEl = $('#dupGroups');
if (dupGroupsEl) {
  dupGroupsEl.addEventListener('click', (e) => {
    const delRestBtn = e.target.closest('.dup-del-rest');
    if (delRestBtn) {
      e.stopPropagation();
      openDupDeleteRestModal(+delRestBtn.dataset.gi);
      return;
    }
    const coverBtn = e.target.closest('.cover-btn');
    if (coverBtn) {
      e.stopPropagation();
      const card = coverBtn.closest('.card');
      const g = card && (window._shownGroups || [])[+card.dataset.i];
      if (g) setCurrentFolderCover(g);
      return;
    }
    const card = e.target.closest('.card');
    if (!card) return;
    const idx = +card.dataset.i;
    if (Number.isFinite(idx) && (window._shownGroups || [])[idx]) {
      openLightbox(idx);
    }
  });
}
