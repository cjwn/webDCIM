/**
 * 弹窗与全局交互：目录切换弹窗、乐观删除队列与废纸篓弹窗、全局快捷键与启动引导
 */
'use strict';

// ---------------------------------------------------------------- 目录切换弹窗
function showRootErr(msg) {
  const el = $('#rootErr');
  el.textContent = msg || '';
  el.style.display = msg ? 'block' : 'none';
}

function renderRecentRoots() {
  const list = STATE.recent || [];
  const wrap = $('#rootRecentWrap');
  const box = $('#rootRecent');
  if (!list.length) { wrap.style.display = 'none'; box.innerHTML = ''; return; }
  wrap.style.display = '';
  box.innerHTML = list.map((p) => {
    const isCur = STATE.root && p === STATE.root;
    const delBtn = STATE.isLocal ? `<button class="rdel" data-del="${escHtml(p)}" title="从历史记录移除">✕</button>` : '';
    return `<div class="recent-item ${isCur ? 'cur' : ''}" data-path="${escHtml(p)}">
      <span class="rp" title="${escHtml(p)}">${escHtml(p)}</span>
      ${isCur ? '<span class="rtag">当前</span>' : ''}
      ${delBtn}
    </div>`;
  }).join('');
}

function openRootModal() {
  const local = STATE.isLocal !== false;
  $('#rootLocalControls').style.display = local ? '' : 'none';
  $('#rootLanNote').style.display = local ? 'none' : '';
  const input = $('#rootInput');
  input.value = STATE.root || '';
  input.placeholder = STATE.platform === 'win32'
    ? '或直接粘贴路径，如 E:\\OUTPUT'
    : '或直接粘贴路径，如 /Volumes/PhotoSSD/OUTPUT';
  showRootErr('');
  renderRecentRoots();
  $('#rootModal').classList.add('show');
  if (local) setTimeout(() => { input.focus(); input.select(); }, 30);
}

function closeRootModal() {
  $('#rootModal').classList.remove('show');
}

function afterRootSwitched(newRoot) {
  closeRootModal();
  lbExifCache.clear();
  lbSharpCache.clear();
  favoriteSet.clear();
  favPendingIntent.clear();
  aliasPendingIntent.clear();
  coverPendingIntent.clear();
  favoriteAddedAt = {};
  delReqRequestedAt = {};
  favDirtyInDetail = false;
  const qEl = $('#q');
  if (qEl) qEl.value = '';
  if ($('#lb').classList.contains('show')) closeLightbox(false);
  if ($('#detail').classList.contains('show')) closeDetail(false);
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  toast('已切换到：' + newRoot);
  pull();
}

async function switchRootTo(targetPath) {
  const p = (targetPath || '').trim();
  if (!p) { showRootErr('请输入目录路径'); return; }
  showRootErr('');
  const btn = $('#btnRootApply');
  btn.disabled = true;
  try {
    const r = await fetch('/api/root', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: p }),
    });
    const d = await r.json();
    if (!d.ok) { showRootErr(d.error || '切换失败'); return; }
    afterRootSwitched(d.root);
  } catch (e) {
    showRootErr('请求失败：' + e.message);
  } finally {
    btn.disabled = false;
  }
}

$('#rootPath').addEventListener('click', openRootModal);
$('#btnRootClose').addEventListener('click', closeRootModal);
$('#rootModal').addEventListener('click', (e) => { if (e.target.id === 'rootModal') closeRootModal(); });
$('#btnRootApply').addEventListener('click', () => switchRootTo($('#rootInput').value));
$('#rootInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); switchRootTo($('#rootInput').value); } });

$('#btnRootPick').addEventListener('click', async () => {
  const btn = $('#btnRootPick');
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = '请在系统窗口中选择文件夹…';
  showRootErr('');
  try {
    const r = await fetch('/api/root/pick', { method: 'POST' });
    const d = await r.json();
    if (d.cancelled) return;
    if (!d.ok) { showRootErr(d.error || '选择失败'); return; }
    afterRootSwitched(d.root);
  } catch (e) {
    showRootErr('调用系统选择器失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

$('#rootRecent').addEventListener('click', async (e) => {
  const del = e.target.closest('.rdel');
  if (del) {
    e.stopPropagation();
    const p = del.dataset.del;
    try {
      const r = await fetch('/api/root/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p }),
      });
      const d = await r.json();
      if (d.ok) { STATE.recent = d.recent || []; renderRecentRoots(); }
    } catch {}
    return;
  }
  const item = e.target.closest('.recent-item');
  if (!item) return;
  switchRootTo(item.dataset.path);
});

// ---------------------------------------------------------------- 删除照片（乐观更新 + 后台串行移入回收站）
const trashName = () => (STATE.platform === 'win32' ? '回收站' : '废纸篓');
const pendingDeleteRels = new Set();
const deleteQueue = [];
let deleteWorkerRunning = false;
let gridDirtyInLightbox = false;

function pruneDeletedFromGroups(groupList, delSet) {
  if (!Array.isArray(groupList)) return [];
  const isMac = STATE.platform === 'darwin';
  const next = [];
  for (const g of groupList) {
    if (!g.items.some((x) => delSet.has(x.rel))) {
      next.push(g);
      continue;
    }
    const items = g.items.filter((x) => !delSet.has(x.rel));
    if (!items.length) continue;
    const videos = items.filter((x) => x.kind === 'video').map((x) => x.rel);
    const kinds = [...new Set(items.map((x) => x.kind))];
    const preview = isMac
      ? (items.find((x) => x.kind === 'heif') ||
         items.find((x) => x.kind === 'raw') ||
         items.find((x) => x.kind === 'jpg') ||
         items.find((x) => x.kind === 'video') || items[0])
      : (items.find((x) => x.kind === 'jpg') ||
         items.find((x) => x.kind === 'raw') ||
         items.find((x) => x.kind === 'heif') ||
         items.find((x) => x.kind === 'video') || items[0]);
    next.push({
      ...g,
      items,
      videos,
      main: items[0],
      size: items.reduce((a, x) => a + x.size, 0),
      kinds,
      preview,
    });
  }
  return next;
}

/** 灯箱内删除时，仅精准移除/更新对应卡片 DOM 并重排 data-i，不销毁重建整个网格（0ms 退出灯箱，已加载缩略图不重刷） */
function patchGridAfterLightboxDelete(prevShown, nextShown) {
  const grid = $('#grid');
  if (!grid || !nextShown.length) {
    gridDirtyInLightbox = true;
    return;
  }
  const cards = [...grid.querySelectorAll('.card')];
  if (cards.length !== prevShown.length) {
    gridDirtyInLightbox = true;
    return;
  }
  const nextIndexByBase = new Map();
  nextShown.forEach((g, idx) => nextIndexByBase.set(g.base, idx));
  for (let i = 0; i < prevShown.length; i++) {
    const g = prevShown[i];
    const card = cards[i];
    const nextIdx = nextIndexByBase.get(g.base);
    if (nextIdx === undefined) {
      if (gridIO) try { gridIO.unobserve(card); } catch {}
      if (typeof gridWant !== 'undefined') gridWant.delete(card);
      if (typeof gridActive !== 'undefined') gridActive.delete(card);
      card.remove();
    } else {
      card.dataset.i = String(nextIdx);
      const ng = nextShown[nextIdx];
      if (ng.items.length !== g.items.length) {
        const tagEl = card.querySelector('.tag');
        if (tagEl) tagEl.innerHTML = ng.kinds.map((k) => `<span class="${kindClass(k)}">${KIND_LABEL[k]}</span>`).join('');
      }
    }
  }
  const hint = $('#gridHint');
  if (hint) {
    hint.textContent = `${nextShown.length} 项` + (currentGroups.length !== nextShown.length ? ` / 共 ${currentGroups.length}` : '') +
      (thumbMode === 'off' ? ' · 点击卡片加载缩略图，再点一次看大图' : ' · 点击看大图');
  }
  if (currentFolder && currentFolder.isFavorites) updateFavoritesDetailMeta();
  else if (currentFolder && currentFolder.isDeleteRequests) updateDeleteRequestsDetailMeta();
  gridDirtyInLightbox = false;
}

function closeDelModal(force = false) {
  if (!force && typeof approveAllBusy !== 'undefined' && approveAllBusy) return;
  const m = $('#delModal');
  m.classList.remove('show');
  if (m.parentElement !== document.body) document.body.appendChild(m);
}

function showDelErr(msg) {
  const el = $('#delErr');
  el.textContent = msg || '';
  el.style.display = msg ? 'block' : 'none';
}

function rollbackDeletedRows(rows, folderRel, restoreFavBases) {
  if (restoreFavBases && restoreFavBases.length) {
    for (const b of restoreFavBases) favoriteSet.add(b);
  }
  if (!rows.length || currentFolder !== folderRel) return;
  const existing = new Set(currentFiles.map(([r]) => r));
  const toAdd = rows.filter(([r]) => !existing.has(r));
  if (!toAdd.length) return;
  const lbOpen = $('#lb').classList.contains('show');
  const activeGroup = lbOpen ? (window._shownGroups || [])[lbIndex] : null;
  const activeBase = activeGroup ? activeGroup.base : null;
  currentFiles = [...currentFiles, ...toAdd].sort((a, b) => a[0].localeCompare(b[0]));
  currentGroups = groupFiles(currentFiles);
  if (currentFolder && currentFolder.isFavorites) updateFavoritesDetailMeta();
  else if (currentFolder && currentFolder.isDeleteRequests) updateDeleteRequestsDetailMeta();
  gridDirtyInLightbox = false;
  if (typeof dupMode !== 'undefined' && dupMode && typeof onDupFilesRestored === 'function') {
    onDupFilesRestored();
  } else {
    renderGrid();
  }
  if (lbOpen && activeBase) {
    const nextIdx = (window._shownGroups || []).findIndex((x) => x.base === activeBase);
    if (nextIdx >= 0) lbIndex = nextIdx;
    syncLbFavUI();
  }
}

async function drainDeleteQueue() {
  if (deleteWorkerRunning) return;
  deleteWorkerRunning = true;
  let anyChanged = false;
  try {
    while (deleteQueue.length) {
      const job = deleteQueue.shift();
      const endpoint = job.isRequest ? '/api/delete-requests/add' : '/api/delete';
      const actionLabel = job.isRequest ? '提交删除申请' : '删除';
      let ok = false, errMsg = '', doneList = [];
      try {
        const r = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rels: job.rels }),
        });
        const raw = await r.text();
        let d = null;
        try { d = JSON.parse(raw); } catch {
          errMsg = r.status === 404
            ? `后端服务还是旧版本（缺少 ${endpoint} 接口），请重启 server.js`
            : `服务端返回异常 (HTTP ${r.status})`;
        }
        if (d) {
          ok = !!d.ok;
          doneList = Array.isArray(d.deleted)
            ? d.deleted
            : (Array.isArray(d.added) ? d.added : (ok ? job.rels : []));
          if (!ok) errMsg = d.error || `${actionLabel}失败`;
          if (d.deleteRequests && STATE.isLocal !== false) {
            STATE.deleteRequests = d.deleteRequests;
            renderHeader();
          }
        }
      } catch (e) {
        errMsg = '请求失败：' + e.message;
      }

      const doneSet = new Set(doneList);
      if (doneSet.size) anyChanged = true;
      for (const rel of job.rels) pendingDeleteRels.delete(rel);

      if (!ok) {
        const failedRows = job.removedRows.filter(([rel]) => !doneSet.has(rel));
        const restoreFavs = (job.removedFavBases || []).filter((b) => failedRows.some(([rel]) => baseOfRel(rel) === b));
        rollbackDeletedRows(failedRows, job.folderRel, restoreFavs);
        toast(`${actionLabel}失败（已恢复）：${errMsg}`);
      }
    }
  } finally {
    deleteWorkerRunning = false;
    if (anyChanged) pull();
  }
}

window.addEventListener('beforeunload', (e) => {
  if (deleteWorkerRunning || deleteQueue.length) {
    e.preventDefault();
    e.returnValue = '';
  }
});

function execDeleteRels(rels, groupKeyBefore) {
  const uniq = [...new Set((rels || []).filter(Boolean))];
  if (!uniq.length) return;
  const isRequest = STATE.isLocal === false;
  const delSet = new Set(uniq);
  const removedRows = currentFiles.filter(([rel]) => delSet.has(rel));
  const folderRel = currentFolder;

  for (const rel of delSet) {
    pendingDeleteRels.add(rel);
    lbExifCache.delete(rel);
  }

  // 0ms 乐观更新：立刻关窗、从列表移除并切到下一张，往回翻也不会再出现已删照片
  closeDelModal();
  currentFiles = currentFiles.filter(([rel]) => !delSet.has(rel));
  // 若被删照片整组已无残余文件，前端乐观同步移除收藏标记（失败时回滚）
  const aliveBases = new Set(currentFiles.map(([r]) => baseOfRel(r)));
  const removedFavBases = [];
  if (!isRequest) {
    for (const rel of delSet) {
      const b = baseOfRel(rel);
      if (favoriteSet.has(b) && !aliveBases.has(b)) {
        favoriteSet.delete(b);
        removedFavBases.push(b);
      }
    }
  }
  const lbOpen = $('#lb').classList.contains('show');
  const inDup = typeof dupMode !== 'undefined' && dupMode;
  const prevIdx = lbIndex;
  if (inDup) {
    currentGroups = pruneDeletedFromGroups(currentGroups, delSet);
    gridDirtyInLightbox = false;
    if (typeof onDupFilesDeleted === 'function') onDupFilesDeleted();
  } else if (lbOpen) {
    // 灯箱内删除：增量更新分组并精准移除对应卡片 DOM，不重排全部文件也不整页重建网格
    const prevShown = window._shownGroups || [];
    currentGroups = pruneDeletedFromGroups(currentGroups, delSet);
    const nextShown = pruneDeletedFromGroups(prevShown, delSet);
    window._shownGroups = nextShown;
    patchGridAfterLightboxDelete(prevShown, nextShown);
  } else {
    currentGroups = groupFiles(currentFiles);
    gridDirtyInLightbox = false;
    if (currentFolder && currentFolder.isFavorites) updateFavoritesDetailMeta();
    else if (currentFolder && currentFolder.isDeleteRequests) updateDeleteRequestsDetailMeta();
    renderGrid();
  }

  if (lbOpen) {
    const groups = window._shownGroups || [];
    if (!groups.length) {
      closeLightbox();
    } else {
      const sameIdx = groups.findIndex((x) => x.base === groupKeyBefore);
      const nextIdx = sameIdx >= 0
        ? sameIdx
        : (lbLastDir < 0 ? Math.max(0, prevIdx - 1) : Math.min(prevIdx, groups.length - 1));
      openLightbox(nextIdx, { mode: 'replace' });
    }
  }
  if (!isRequest) lastLocalDeleteAt = Date.now();
  const undoKey = STATE.platform === 'darwin' ? '⌘Z' : 'Ctrl+Z';
  toast(isRequest
    ? `已提交删除申请（${delSet.size} 个文件）`
    : `已移入${trashName()}（${delSet.size} 个文件）· 5 分钟内 ${undoKey} 可恢复`);

  // 交给后台串行队列执行真正移入回收站或提交远程删除申请
  deleteQueue.push({ rels: uniq, removedRows, folderRel, removedFavBases, isRequest });
  drainDeleteQueue();
}

let undoDeleteBusy = false;
let lastLocalDeleteAt = 0;

async function undoLastDelete() {
  if (STATE.isLocal === false || undoDeleteBusy) return;
  undoDeleteBusy = true;
  try {
    // 若刚才的乐观删除仍在后台执行，先等它落盘进回收站再撤销，避免竞态
    const waitStart = Date.now();
    while ((deleteWorkerRunning || deleteQueue.length) && Date.now() - waitStart < 15000) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const r = await fetch('/api/delete/undo', { method: 'POST' });
    const d = await r.json().catch(() => null);
    if (!d) {
      toast('恢复失败：服务端响应异常（请先重启服务）');
      return;
    }
    if (d.ok && Array.isArray(d.restored) && d.restored.length) {
      if (Array.isArray(d.favBases)) {
        for (const b of d.favBases) favoriteSet.add(b);
      }
      const rows = d.restored.map((x) => [x.rel, x.size || 0, x.mt || Date.now()]);
      const inTargetFolder = currentFolder && !currentFolder.isFavorites && !currentFolder.isDeleteRequests && currentFolder.rel === d.folderRel;
      const inFavsWithRestored = currentFolder && currentFolder.isFavorites && Array.isArray(d.favBases) && d.favBases.length > 0;
      if (inTargetFolder || inFavsWithRestored) {
        const existing = new Set(currentFiles.map(([rel]) => rel));
        const toAdd = rows.filter(([rel]) => !existing.has(rel));
        if (toAdd.length) {
          currentFiles = [...currentFiles, ...toAdd].sort((a, b) => a[0].localeCompare(b[0]));
          currentGroups = groupFiles(currentFiles);
          if (currentFolder.isFavorites) updateFavoritesDetailMeta();
          if (typeof dupMode !== 'undefined' && dupMode && typeof onDupFilesRestored === 'function') {
            onDupFilesRestored();
          } else {
            renderGrid();
          }
        }
        if ($('#lb').classList.contains('show') && d.base) {
          const idx = (window._shownGroups || []).findIndex((x) => x.base === d.base);
          if (idx >= 0) openLightbox(idx, { mode: 'replace' });
        }
      }
      pull();
      const firstName = d.restored[0].rel.split('/').pop();
      const remTxt = d.remaining > 0 ? `（还可撤销 ${d.remaining} 次）` : '';
      toast(`已恢复 ${d.restored.length} 个文件：${firstName}${remTxt}`);
    } else if (d.expired) {
      lastLocalDeleteAt = 0;
      toast(d.error || `已超过 5 分钟撤销时限，请到系统${trashName()}中手动恢复`);
    } else if (d.empty) {
      if (lastLocalDeleteAt && Date.now() - lastLocalDeleteAt > 5 * 60 * 1000) {
        lastLocalDeleteAt = 0;
        toast(`已超过 5 分钟撤销时限，请到系统${trashName()}中手动恢复`);
      } else {
        toast('暂无可恢复的删除记录');
      }
    } else {
      toast('恢复失败：' + (d.error || '未知错误'));
    }
  } catch (e) {
    toast('恢复失败：' + e.message);
  } finally {
    undoDeleteBusy = false;
  }
}

function showDelModalEl() {
  // 全屏时仅 fullscreenElement 内部可见，把确认弹窗临时挂进去，删完自动留在全屏看下一张
  const modal = $('#delModal');
  const fsEl = document.fullscreenElement;
  if (fsEl && modal.parentElement !== fsEl) fsEl.appendChild(modal);
  else if (!fsEl && modal.parentElement !== document.body) document.body.appendChild(modal);
  modal.classList.add('show');
}

function openDelModal() {
  const groups = window._shownGroups || [];
  const g = groups[lbIndex];
  if (!g || !g.items.length) return;
  const tn = trashName();
  const isRemote = STATE.isLocal === false;
  $('#delTitle').textContent = isRemote ? '🗑 申请删除' : `🗑 移入${tn}`;
  $('#delNote').textContent = isRemote
    ? `当前为远程浏览，确认后将提交删除申请，待主机确认后移入${tn}；提交后远程端将不再显示这些文件。`
    : `文件会移入系统${tn}，不会永久删除，可在${tn}中恢复。`;
  showDelErr('');
  $('#delFiles').innerHTML = g.items.map((it) =>
    `<div class="del-file"><span class="df-name">${escHtml(it.name)}</span><span class="df-size">${fmtSize(it.size)}</span></div>`
  ).join('');
  const act = $('#delActions');
  act.innerHTML = '';
  const baseBefore = g.base;
  const cancelBtn = document.createElement('button');
  cancelBtn.textContent = '取消';
  cancelBtn.addEventListener('click', closeDelModal);
  act.appendChild(cancelBtn);

  if (g.items.length > 1) {
    for (const it of g.items) {
      const b = document.createElement('button');
      b.textContent = `仅删 ${it.ext.replace('.', '')}`;
      b.addEventListener('click', () => execDeleteRels([it.rel], baseBefore));
      act.appendChild(b);
    }
    const allBtn = document.createElement('button');
    allBtn.id = 'btnDelConfirmAll';
    allBtn.className = 'btn-danger';
    allBtn.textContent = isRemote
      ? `🗑 全部申请删除 (${fmtSize(g.size)}) [D]`
      : `🗑 全部移入${tn} (${fmtSize(g.size)}) [D]`;
    allBtn.addEventListener('click', () => execDeleteRels(g.items.map((x) => x.rel), baseBefore));
    act.appendChild(allBtn);
  } else {
    const oneBtn = document.createElement('button');
    oneBtn.id = 'btnDelConfirmAll';
    oneBtn.className = 'btn-danger';
    oneBtn.textContent = isRemote ? '🗑 申请删除 [D]' : `🗑 移入${tn} [D]`;
    oneBtn.addEventListener('click', () => execDeleteRels([g.items[0].rel], baseBefore));
    act.appendChild(oneBtn);
  }
  showDelModalEl();
}

// ---------------------------------------------------------------- 本机处理远程删除申请（一键删除全部 / 全部保留 / 单张保留）
let approveAllBusy = false;
function openApproveAllDelReqModal() {
  if (STATE.isLocal === false || !currentFolder || !currentFolder.isDeleteRequests) return;
  if (!currentFiles.length || approveAllBusy) return;
  const tn = trashName();
  const totalBytes = currentFiles.reduce((a, f) => a + (f[1] || 0), 0);
  $('#delTitle').textContent = `🗑 一键移入${tn}`;
  $('#delNote').textContent = `共 ${fmtNum(currentGroups.length)} 项（${fmtNum(currentFiles.length)} 个文件，${fmtSize(totalBytes)}）将移入系统${tn}，不会永久删除，可在${tn}中恢复。`;
  showDelErr('');
  const MAX_PREVIEW = 8;
  const previewRows = currentFiles.slice(0, MAX_PREVIEW).map(([rel, size]) =>
    `<div class="del-file"><span class="df-name">${escHtml(rel)}</span><span class="df-size">${fmtSize(size)}</span></div>`
  );
  if (currentFiles.length > MAX_PREVIEW) {
    previewRows.push(`<div class="del-file"><span class="df-name" style="color:var(--fg3)">… 以及其余 ${fmtNum(currentFiles.length - MAX_PREVIEW)} 个文件</span><span class="df-size"></span></div>`);
  }
  $('#delFiles').innerHTML = previewRows.join('');
  const act = $('#delActions');
  act.innerHTML = '';
  const cancelBtn = document.createElement('button');
  cancelBtn.textContent = '取消';
  cancelBtn.addEventListener('click', closeDelModal);
  act.appendChild(cancelBtn);

  const confirmBtn = document.createElement('button');
  confirmBtn.id = 'btnDelConfirmAll';
  confirmBtn.className = 'btn-danger';
  confirmBtn.textContent = `🗑 全部移入${tn} (${fmtSize(totalBytes)}) [D]`;
  confirmBtn.addEventListener('click', () => execApproveAllDelReq(confirmBtn, cancelBtn));
  act.appendChild(confirmBtn);
  showDelModalEl();
}

async function execApproveAllDelReq(confirmBtn, cancelBtn) {
  if (approveAllBusy) return;
  approveAllBusy = true;
  const tn = trashName();
  const origConfirmText = confirmBtn ? confirmBtn.textContent : '';
  if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = `正在移入${tn}…`; }
  if (cancelBtn) cancelBtn.disabled = true;
  showDelErr('');
  try {
    const r = await fetch('/api/delete-requests/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ all: true }),
    });
    const d = await r.json();
    const doneSet = new Set(Array.isArray(d.deleted) ? d.deleted : []);
    if (d.deleteRequests) {
      STATE.deleteRequests = d.deleteRequests;
      renderHeader();
    }
    if (d.ok) {
      approveAllBusy = false;
      closeDelModal(true);
      if ($('#lb').classList.contains('show')) closeLightbox(false);
      currentFiles = [];
      currentGroups = [];
      if (currentFolder && currentFolder.isDeleteRequests) {
        updateDeleteRequestsDetailMeta();
        renderGrid();
        closeDetail();
      }
      toast(doneSet.size ? `已一键移入${tn}（${doneSet.size} 个文件）` : '删除申请已清空');
      pull();
    } else {
      if (doneSet.size) {
        currentFiles = currentFiles.filter(([rel]) => !doneSet.has(rel));
        currentGroups = groupFiles(currentFiles);
        if (currentFolder && currentFolder.isDeleteRequests) updateDeleteRequestsDetailMeta();
        renderGrid();
        pull();
      }
      if (confirmBtn && origConfirmText) confirmBtn.textContent = origConfirmText;
      showDelErr(d.error || `移入${tn}失败`);
    }
  } catch (e) {
    if (confirmBtn && origConfirmText) confirmBtn.textContent = origConfirmText;
    showDelErr('请求失败：' + e.message);
  } finally {
    approveAllBusy = false;
    if (confirmBtn) confirmBtn.disabled = false;
    if (cancelBtn) cancelBtn.disabled = false;
  }
}

async function rejectAllDelReq() {
  if (STATE.isLocal === false || !currentFolder || !currentFolder.isDeleteRequests) return;
  if (!currentFiles.length) return;
  const msg = `确定保留全部 ${fmtNum(currentGroups.length)} 项（${fmtNum(currentFiles.length)} 个文件）并清空删除申请吗？\n\n清空后这些照片将重新对远程可见。`;
  if (!confirm(msg)) return;
  try {
    const r = await fetch('/api/delete-requests/reject', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ all: true }),
    });
    const d = await r.json();
    if (!d || !d.ok) { toast('操作失败：' + ((d && d.error) || '未知错误')); return; }
    if (d.deleteRequests) {
      STATE.deleteRequests = d.deleteRequests;
      renderHeader();
    }
    if ($('#lb').classList.contains('show')) closeLightbox(false);
    currentFiles = [];
    currentGroups = [];
    updateDeleteRequestsDetailMeta();
    renderGrid();
    closeDetail();
    toast('已全部保留，删除申请已清空');
  } catch (e) {
    toast('请求失败：' + e.message);
  }
}

async function rejectCurrentLbDelReq() {
  if (STATE.isLocal === false || !currentFolder || !currentFolder.isDeleteRequests) return;
  const groups = window._shownGroups || [];
  const g = groups[lbIndex];
  if (!g || !g.items.length) return;
  const rels = g.items.map((x) => x.rel);
  const relSet = new Set(rels);
  const removedRows = currentFiles.filter(([rel]) => relSet.has(rel));
  const folderRef = currentFolder;
  const prevIdx = lbIndex;

  // 0ms 乐观更新：从待删列表移除并切到下一张
  currentFiles = currentFiles.filter(([rel]) => !relSet.has(rel));
  currentGroups = groupFiles(currentFiles);
  updateDeleteRequestsDetailMeta();
  renderGrid();
  const nextGroups = window._shownGroups || [];
  if (!nextGroups.length) {
    closeLightbox();
  } else {
    const nextIdx = lbLastDir < 0 ? Math.max(0, prevIdx - 1) : Math.min(prevIdx, nextGroups.length - 1);
    openLightbox(nextIdx, { mode: 'replace' });
  }
  toast(`已保留（取消 ${rels.length} 个文件的删除申请）`);

  try {
    const r = await fetch('/api/delete-requests/reject', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rels }),
    });
    const d = await r.json();
    if (!d || !d.ok) throw new Error((d && d.error) || '操作失败');
    if (d.deleteRequests) {
      STATE.deleteRequests = d.deleteRequests;
      renderHeader();
    }
  } catch (e) {
    rollbackDeletedRows(removedRows, folderRef, []);
    toast('保留失败（已恢复）：' + e.message);
  }
}

$('#btnApproveAllDelReq').addEventListener('click', openApproveAllDelReqModal);
$('#btnRejectAllDelReq').addEventListener('click', rejectAllDelReq);
$('#lbCancelDelReq').addEventListener('click', rejectCurrentLbDelReq);

$('#lbDelete').addEventListener('click', openDelModal);
$('#btnDelClose').addEventListener('click', closeDelModal);
$('#delModal').addEventListener('click', (e) => {
  e.stopPropagation();
  if (e.target.id === 'delModal') closeDelModal();
});
$('#delModal').addEventListener('pointerdown', (e) => e.stopPropagation());
$('#delModal').addEventListener('dblclick', (e) => e.stopPropagation());
document.addEventListener('fullscreenchange', () => {
  const modal = $('#delModal');
  if (!document.fullscreenElement && modal && modal.parentElement !== document.body) {
    document.body.appendChild(modal);
  }
  const t = $('#toast');
  if (!document.fullscreenElement && t && t.parentElement !== document.body) {
    document.body.appendChild(t);
  }
});

document.addEventListener('keydown', (e) => {
  if ($('#delModal').classList.contains('show')) {
    if (e.key === 'Escape') { e.preventDefault(); closeDelModal(); return; }
    if ((e.key === 'd' || e.key === 'D') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
      e.preventDefault();
      const btn = $('#btnDelConfirmAll');
      if (btn && !btn.disabled) btn.click();
    }
    return;
  }
  if ($('#rootModal').classList.contains('show')) {
    if (e.key === 'Escape') { e.preventDefault(); closeRootModal(); }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'z' || e.key === 'Z') && !e.repeat) {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable)) return;
    if (STATE.isLocal !== false) {
      e.preventDefault();
      undoLastDelete();
    }
    return;
  }
  if ($('#lb').classList.contains('show')) {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (typeof rawWbPickMode !== 'undefined' && rawWbPickMode && typeof setWbPickMode === 'function') {
        setWbPickMode(false);
        toast('已取消白平衡吸管');
        return;
      }
      closeLightbox();
      return;
    }
    if (e.key === 'f' || e.key === 'F') { e.preventDefault(); toggleFullscreen(); return; }
    if ((e.key === 'd' || e.key === 'D') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
      e.preventDefault();
      toggleCurrentFavorite();
      return;
    }
    if (e.key === 'ArrowLeft') { e.preventDefault(); lbMove(-1); return; }
    if (e.key === 'ArrowRight') { e.preventDefault(); lbMove(1); return; }
    if ((e.key === 'Backspace' || e.key === 'Delete') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
      e.preventDefault();
      openDelModal();
      return;
    }
    if ((e.key === 'c' || e.key === 'C') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
      const g = (window._shownGroups || [])[lbIndex];
      if (g && !isVideoGroup(g) && typeof copyRawParams === 'function') {
        e.preventDefault();
        copyRawParams();
      }
      return;
    }
    if ((e.key === 'v' || e.key === 'V') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
      const g = (window._shownGroups || [])[lbIndex];
      if (g && !isVideoGroup(g) && typeof pasteRawParams === 'function') {
        e.preventDefault();
        pasteRawParams();
      }
      return;
    }
    if ((e.code === 'Space' || e.key === ' ') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
      const g = (window._shownGroups || [])[lbIndex];
      if (g && !isVideoGroup(g) && g.items.find((x) => x.kind === 'raw') && lastRawPreset) {
        e.preventDefault();
        toggleLastRawPreset();
      }
      return;
    }
    if ((e.key === 'g' || e.key === 'G') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
      const g = (window._shownGroups || [])[lbIndex];
      if (g && !isVideoGroup(g) && g.items.find((x) => x.kind === 'raw')) {
        e.preventDefault();
        toggleRawClip();
      }
      return;
    }
    if ((e.key === 'm' || e.key === 'M') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
      const g = (window._shownGroups || [])[lbIndex];
      if (g && isVideoGroup(g) && typeof toggleVideoMuted === 'function') {
        e.preventDefault();
        toggleVideoMuted();
      }
      return;
    }
    if ((e.key === 'p' || e.key === 'P') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
      const g = (window._shownGroups || [])[lbIndex];
      if (g && !isVideoGroup(g)) {
        e.preventDefault();
        if (e.shiftKey) toggleFocusBox();
        else toggleFocusPeaking();
      }
      return;
    }
    return;
  }
  if (e.key === 'Escape' && $('#detail').classList.contains('show')) {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable)) return;
    if (typeof dupMode !== 'undefined' && dupMode && typeof exitDupMode === 'function') {
      exitDupMode();
    } else {
      closeDetail();
    }
  }
});

pull();
setThumbMode(thumbMode);
setThumbSize(thumbSize);
// 页面一打开就清掉可能残留的暂停状态（上次放视频时关标签页留下的）
fetch('/api/preview/resume', { method: 'POST' }).catch(() => {});
