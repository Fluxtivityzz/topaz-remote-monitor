const storageKey = 'topaz-monitor:bookmarks:v1';
const maxJobs = 32;
const maxMarks = 24;
const lifetime = 7 * 24 * 60 * 60_000;

function readEntries() {
  try {
    const entries = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    const cutoff = Date.now() - lifetime;
    if (Array.isArray(entries)) return entries.filter(entry => typeof entry?.job === 'string' && entry.at > cutoff && Array.isArray(entry.marks)).slice(0, maxJobs);
  } catch { /* The comparison can still keep bookmarks for this page. */ }
  return [];
}

function localMarks(entries, job) {
  return (entries.find(entry => entry.job === job && entry.at > Date.now() - lifetime)?.marks ?? [])
    .filter(mark => Number.isFinite(mark?.time) && mark.time >= 0 && typeof mark.note === 'string').slice(0, maxMarks);
}

export function localPreviewBookmarks(job) {
  return localMarks(readEntries(), job);
}

export function previewBookmarks(dialog, formatTime, seekTo, pause) {
  const panel = dialog.querySelector('#video-bookmarks');
  const toggle = dialog.querySelector('#video-bookmark');
  const shared = dialog.querySelector('#video-bookmark-shared');
  const note = dialog.querySelector('#video-bookmark-note');
  const form = dialog.querySelector('#video-bookmark-form');
  const saveButton = form.querySelector('button');
  const readOnly = document.documentElement.dataset.remoteRole === 'view';
  const notice = dialog.querySelector('#video-bookmark-notice');
  const list = dialog.querySelector('#video-bookmark-list');
  const marksOnRail = dialog.querySelector('#video-bookmark-marks');
  let entries = readEntries();
  let job = null, marks = [];
  let duration = 0, available = 0, current = 0;
  let signature = '';
  let connection, timer, saving = false, ready = false;

  function setOpen(open) {
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      pause();
      note.focus();
      if (shared.checked && !saving) void syncShared();
    }
  }

  function render() {
    const sharedReadOnly = shared.checked && readOnly;
    form.hidden = sharedReadOnly;
    const key = JSON.stringify([duration, sharedReadOnly, marks.map(mark => [mark.time, mark.note, mark.time <= available])]);
    if (key === signature) return;
    signature = key;
    marksOnRail.replaceChildren(...marks.filter(mark => duration && mark.time <= duration).map(mark => {
      const marker = document.createElement('i');
      marker.style.left = `${100 * mark.time / duration}%`;
      return marker;
    }));
    list.replaceChildren(...marks.map(mark => {
      const item = document.createElement('li');
      const jump = document.createElement('button');
      jump.className = 'text-action bookmark-jump';
      jump.type = 'button';
      jump.textContent = [formatTime(mark.time), mark.note].filter(Boolean).join(' · ');
      jump.disabled = mark.time > available;
      jump.addEventListener('click', () => seekTo(mark.time));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '移除';
      remove.setAttribute('aria-label', `移除 ${formatTime(mark.time)} 的书签`);
      remove.addEventListener('click', () => {
        if (shared.checked) { if (!saving) void syncShared('remove', mark.time); return; }
        marks = marks.filter(item => item !== mark);
        save();
        note.focus();
      });
      item.append(jump);
      if (!sharedReadOnly) item.append(remove);
      return item;
    }));
  }

  async function syncShared(action, time, text) {
    const request = connection;
    if (!request || saving || request.signal.aborted) return;
    saving = true;
    saveButton.disabled = true;
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6000)]);
      const options = action ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, at: Math.round(time * 1000), note: text }), signal } : { signal };
      const response = await fetch('/api/preview/bookmarks?' + new URLSearchParams({ job }), options);
      if (!response.ok) throw Error(response.status === 409 ? '此任务最多保存 24 个私有书签' : '暂时无法读取私有书签');
      const records = await response.json();
      if (connection !== request) return;
      marks = records;
      render();
      if (action === 'save') note.value = '';
      notice.textContent = action === 'save' ? '已保存到私有站点' : '';
    } catch (error) {
      if (connection === request && !request.signal.aborted) notice.textContent = error.message;
    } finally {
      if (connection === request) { saving = false; saveButton.disabled = !ready; }
    }
  }

  function endSharing() {
    connection?.abort();
    connection = null;
    clearInterval(timer);
    timer = null;
    saving = false;
  }

  function save() {
    entries = entries.filter(entry => entry.job !== job && entry.at > Date.now() - lifetime);
    if (marks.length) entries.unshift({ job, at: Date.now(), marks });
    entries.length = Math.min(entries.length, maxJobs);
    try { localStorage.setItem(storageKey, JSON.stringify(entries)); } catch { /* Keep the current page state. */ }
    render();
  }

  toggle.addEventListener('click', () => setOpen(panel.hidden));
  shared.addEventListener('change', () => {
    endSharing();
    marks = shared.checked ? [] : localMarks(readEntries(), job);
    render();
    notice.textContent = '';
    if (shared.checked) {
      connection = new AbortController();
      void syncShared();
      timer = setInterval(() => { if (!panel.hidden && !document.hidden) void syncShared(); }, 12_000);
    } else saveButton.disabled = !ready;
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (toggle.disabled || shared.checked && readOnly) return;
    const time = Math.min(available, current);
    const existing = marks.find(mark => Math.abs(mark.time - time) < .04);
    const text = note.value.trim();
    if (shared.checked) { if (!saving) void syncShared('save', time, text); return; }
    if (!existing && marks.length >= maxMarks) {
      notice.textContent = '此导出最多保存 24 个书签。移除一个后即可添加。';
      return;
    }
    if (existing) existing.note = text;
    else marks.push({ time, note: text });
    marks.sort((a, b) => a.time - b.time);
    save();
    note.value = '';
    notice.textContent = '已保存';
  });

  return {
    open(id) {
      job = id;
      entries = readEntries();
      shared.checked = false;
      marks = localMarks(entries, job);
      setOpen(false);
    },
    close() {
      endSharing();
      shared.checked = false;
      setOpen(false);
      note.value = '';
      notice.textContent = '';
      marks = [];
      job = null;
      list.replaceChildren();
      marksOnRail.replaceChildren();
      signature = '';
    },
    update(length, edge, time, isReady) {
      const changed = duration !== length || available !== edge;
      duration = length;
      available = edge;
      current = time;
      ready = isReady;
      toggle.disabled = !ready;
      saveButton.disabled = !ready || saving;
      if (changed || !signature) render();
    },
    focus() {
      if (toggle.disabled) return false;
      setOpen(true);
      return true;
    },
  };
}
