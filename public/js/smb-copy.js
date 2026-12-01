'use strict';

{
  const dialog = $('#smbCopyDialog');
  const destination = $('#smbCopyDestination');
  const scope = $('#smbCopyScope');
  const jpeg = $('#smbCopyJpeg');
  const start = $('#smbCopyStart');
  const progress = $('#smbCopyProgress');
  const status = $('#smbCopyStatus');
  const issues = $('#smbCopyIssues');
  let context;
  let dialogVersion = 0;

  function showJob(job) {
    progress.hidden = !job;
    status.textContent = '';
    issues.replaceChildren();
    issues.hidden = !job?.issues.length;
    if (!job) return;

    progress.max = job.total;
    progress.value = job.done;
    status.textContent = job.error ? '无法复制：' + job.error :
      (job.running ? '正在复制' : '复制结束') +
      ` · ${job.done}/${job.total} · 已复制 ${job.copied} · 已存在 ${job.identical} · 冲突 ${job.conflict} · 失败 ${job.failed}` +
      (job.current ? '\n' + job.current : '');
    if (!job.running) {
      const rows = job.issues.map(({ rel, message }) => {
        const row = document.createElement('li');
        row.textContent = rel + '：' + message;
        return row;
      });
      for (const row of rows) issues.append(row);
    } else {
      issues.hidden = true;
    }
  }

  async function readStatus(version, initial = false) {
    try {
      const response = await fetch('/api/smb-copy');
      const data = await response.json();
      if (!data.ok) throw new Error(data.error);
      if (version !== dialogVersion || !dialog.open) return;
      if (initial) destination.value = data.destination;
      showJob(data.job);
      start.disabled = !!data.job?.running;
      if (data.job?.running) setTimeout(() => readStatus(version), 750);
    } catch (err) {
      if (version !== dialogVersion || !dialog.open) return;
      status.textContent = '无法读取状态：' + err.message;
      setTimeout(() => readStatus(version, initial), 1500);
    }
  }

  $('#btnSmbCopy').addEventListener('click', () => {
    if (!currentFolder) return;
    context = { root: STATE.root, rel: currentFolder.rel };
    scope.options[0].disabled = !!currentFolder.isFavorites;
    scope.value = currentFolder.isFavorites ? 'favorites' : 'folder';
    destination.placeholder = STATE.platform === 'win32' ? 'P:\\PC导入' : '/Volumes/Photos/PC导入';
    start.disabled = true;
    showJob(null);
    dialog.showModal();
    readStatus(++dialogVersion, true);
  });

  $('#smbCopyClose').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { dialogVersion++; });
  $('#smbCopyForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (start.disabled) return;
    start.disabled = true;
    const version = dialogVersion;
    try {
      const response = await fetch('/api/smb-copy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-WebDCIM-SMB-Copy': '1' },
        body: JSON.stringify({ ...context, scope: scope.value, destination: destination.value, jpegOnly: jpeg.checked }),
      });
      const data = await response.json();
      if (version !== dialogVersion || !dialog.open) return;
      if (!data.ok) throw new Error(data.error);
      showJob(data.job);
      readStatus(version);
    } catch (err) {
      if (version !== dialogVersion || !dialog.open) return;
      status.textContent = '无法开始复制：' + err.message;
      start.disabled = false;
    }
  });
}
