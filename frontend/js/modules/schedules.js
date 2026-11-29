// ── Smart Day Schedules Module ──────────────────────────────
let _cachedSchedules = [];
let _schedLimit = 5;
let _schedIsPremium = false;
let _editingScheduleId = null;
let _schedDraftCategories = [];
let _schedSelectedWeekdays = [1, 3, 5];
let _schedSelectedMonthlyDates = [];
let _lastScheduleSyncDate = '';
let _isSavingSchedule = false;
const _schedActionInFlight = new Set();

const MAX_SCHED_CATEGORIES = 5;
const MAX_SCHED_TASKS_PER_CAT = 10;
const SCHED_REVALIDATE_MS = 30000;

function getSchedCacheKey() {
  const uid = window.userId || localStorage.getItem('userId') || 'anon';
  return `sched_cache_${uid}`;
}

function readSchedCache() {
  try {
    const raw = localStorage.getItem(getSchedCacheKey());
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.schedules)) return parsed;
  } catch (e) {}
  return null;
}

function writeSchedCache(schedules, limit, isPremium) {
  try {
    localStorage.setItem(getSchedCacheKey(), JSON.stringify({
      schedules: schedules || [],
      limit: limit || _schedLimit || 5,
      isPremium: Boolean(isPremium),
      ts: Date.now(),
    }));
  } catch (e) {}
}

function updateSchedLimitBadge() {
  const limitEl = document.getElementById('sched-limit-badge');
  if (limitEl) {
    limitEl.textContent = `${_cachedSchedules.length} / ${_schedLimit} Used (${_schedIsPremium ? 'Premium' : 'Free'})`;
  }
}

async function applyDayUpdateLocally(dayObj) {
  if (!dayObj || !dayObj._id) return;
  try {
    if (!Array.isArray(window.allDays)) window.allDays = [];
    const idx = window.allDays.findIndex(d => String(d._id) === String(dayObj._id) || d.date === dayObj.date);
    if (idx >= 0) {
      window.allDays[idx] = dayObj;
    } else {
      window.allDays.unshift(dayObj);
    }
    if (window.localDb?.days) {
      await window.localDb.days.put(dayObj).catch(() => {});
    }
    if (typeof window.renderDays === 'function') {
      await window.renderDays();
    }
  } catch (err) {
    console.warn('applyDayUpdateLocally error:', err);
  }
}

function getLocalTodayStr() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function showScheduledLockInfo() {
  const msg = 'Created by schedule. Category name and tasks cannot be edited.';
  if (typeof window.showToast === 'function') {
    window.showToast(msg, 'info');
  } else {
    alert(msg);
  }
}

async function syncTodaySchedulesOnOpen(force = false) {
  if (!navigator.onLine || typeof window.API === 'undefined' || !window.apiFetch) return null;
  const todayStr = getLocalTodayStr();
  if (!force && _lastScheduleSyncDate === todayStr) return null;

  try {
    const res = await window.apiFetch(`${window.API}/api/schedules/sync-today`, {
      method: 'POST',
      body: JSON.stringify({ todayStr }),
    });
    _lastScheduleSyncDate = todayStr;

    if (res && Array.isArray(res.newlyPaused) && res.newlyPaused.length > 0) {
      const names = res.newlyPaused.map(s => s.name).join(', ');
      if (typeof window.showToast === 'function') {
        window.showToast(`Schedule paused after 2 missed runs: ${names}. Open Schedules to restart.`, 'warning');
      }
      if (typeof window.checkPersonalNotifications === 'function') {
        window.checkPersonalNotifications(1);
      }
      // Invalidate cache timestamp so next modal open picks up paused status
      const cached = readSchedCache();
      if (cached) {
        cached.ts = 0;
        try { localStorage.setItem(getSchedCacheKey(), JSON.stringify(cached)); } catch (e) {}
      }
    }
    return res;
  } catch (err) {
    console.warn('Schedule sync-today skipped:', err);
    return null;
  }
}

async function openSchedulesModal() {
  if (!navigator.onLine) {
    if (typeof window.showToast === 'function') {
      window.showToast('Day Schedules work in online mode only. Please connect to the internet.', 'info');
    }
    return;
  }
  const modal = document.getElementById('modal-schedules');
  if (!modal) return;
  if (typeof window.openModal === 'function') {
    window.openModal('modal-schedules');
  } else {
    modal.style.display = 'flex';
  }
  cancelScheduleForm();
  loadSchedulesList();
  if (window.lucide) window.lucide.createIcons({ root: modal });
}

function toggleScheduleHelpDetails() {
  const box = document.getElementById('sched-help-details');
  if (!box) return;
  box.style.display = box.style.display === 'none' ? 'block' : 'none';
}

async function loadSchedulesList(forceRefresh = false) {
  const listEl = document.getElementById('schedules-list-container');
  if (!listEl) return;

  const cached = readSchedCache();
  if (cached) {
    _cachedSchedules = cached.schedules;
    _schedLimit = cached.limit || 5;
    _schedIsPremium = Boolean(cached.isPremium);
    updateSchedLimitBadge();
    renderSchedulesList();

    // Skip network call if cache is still fresh unless forced
    if (!forceRefresh && (Date.now() - (cached.ts || 0)) < SCHED_REVALIDATE_MS) {
      return;
    }
  } else {
    listEl.innerHTML = '<div style="text-align:center; padding:24px; color:var(--text-muted); font-weight:700;">Loading schedules...</div>';
  }

  try {
    const data = await window.apiFetch(`${window.API}/api/schedules`);
    const freshSchedules = data?.schedules || [];
    const freshLimit = data?.limit || 5;
    const freshPremium = Boolean(data?.isPremium);

    const prevJson = JSON.stringify(_cachedSchedules);
    _cachedSchedules = freshSchedules;
    _schedLimit = freshLimit;
    _schedIsPremium = freshPremium;
    writeSchedCache(freshSchedules, freshLimit, freshPremium);
    updateSchedLimitBadge();

    if (!cached || prevJson !== JSON.stringify(freshSchedules)) {
      renderSchedulesList();
    }
  } catch (err) {
    if (!cached) {
      listEl.innerHTML = `<p style="color:var(--red); font-weight:700; text-align:center; padding:16px;">Failed to load schedules: ${window.escHtml(err.message || 'Error')}</p>`;
    }
  }
}

function formatRecurrenceLabel(s) {
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  switch (s.recurrenceType) {
    case 'daily': return 'Every Day';
    case 'weekdays': return `Weekdays: ${(s.weekdays || []).map(d => dayNames[d]).join(', ') || 'None'}`;
    case 'monthly_dates': return `Monthly Dates: ${(s.monthlyDates || []).slice().sort((a, b) => a - b).join(', ') || 'None'}`;
    default: return s.recurrenceType;
  }
}

function renderSchedulesList() {
  const listEl = document.getElementById('schedules-list-container');
  if (!listEl) return;

  if (!_cachedSchedules.length) {
    listEl.innerHTML = `
      <div style="text-align:center; padding:26px 14px; border:2px dashed var(--black); border-radius:10px; background:var(--bg-muted);">
        <p style="font-weight:800; margin:0 0 6px 0; color:var(--text);">No schedules yet</p>
        <p style="font-size:12px; color:var(--text-muted); margin:0;">Click <strong>+ Create New Schedule</strong> or <strong>Import Template</strong> above to get started.</p>
      </div>`;
    return;
  }

  listEl.innerHTML = _cachedSchedules.map(s => {
    const isPausedInactive = s.status === 'paused_inactive';
    const isPausedManual = s.status === 'paused_manual';
    const isPaused = isPausedInactive || isPausedManual;
    const statusBadge = isPausedInactive
      ? '<span style="background:#fee2e2; color:#b91c1c; border:1.5px solid #ef4444; padding:2px 8px; border-radius:999px; font-size:10.5px; font-weight:800; white-space:nowrap;">Paused (2 Misses)</span>'
      : isPausedManual
        ? '<span style="background:#f1f5f9; color:#475569; border:1.5px solid #94a3b8; padding:2px 8px; border-radius:999px; font-size:10.5px; font-weight:800; white-space:nowrap;">Paused</span>'
        : '<span style="background:#dcfce7; color:#15803d; border:1.5px solid #22c55e; padding:2px 8px; border-radius:999px; font-size:10.5px; font-weight:800; white-space:nowrap;">Active</span>';

    const catSummary = (s.categories || []).map(c => `${window.escHtml(c.name)} (${(c.tasks || []).length})`).join(' • ');

    return `
      <div class="category-builder-item" style="margin-bottom:10px; display:flex; flex-direction:column; gap:8px;">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
          <strong style="font-size:14.5px; color:var(--text); word-break:break-word;">${window.escHtml(s.name)}</strong>
          ${statusBadge}
        </div>
        <div style="font-size:12px; color:var(--text-muted); font-weight:700; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
          <i data-lucide="calendar" style="width:13px;height:13px; flex-shrink:0;"></i>
          <span>${window.escHtml(formatRecurrenceLabel(s))}</span>
          <span>&bull;</span>
          <span style="white-space:nowrap;">Misses: ${s.consecutiveMisses || 0}/2</span>
        </div>
        <div style="font-size:11.5px; color:var(--text-muted); word-break:break-word;">${catSummary}</div>
        <div style="display:flex; gap:8px; flex-wrap:wrap; padding-top:4px;">
          ${isPaused
            ? `<button type="button" class="btn-primary" style="flex:1 1 auto; justify-content:center; padding:6px 10px; font-size:11.5px;" onclick="restartScheduleItem('${s._id}')"><i data-lucide="play" style="width:12px;height:12px;"></i> Restart</button>`
            : `<button type="button" class="btn-ghost" style="flex:1 1 auto; justify-content:center; padding:6px 10px; font-size:11.5px;" onclick="pauseScheduleItem('${s._id}')"><i data-lucide="pause" style="width:12px;height:12px;"></i> Pause</button>`
          }
          <button type="button" class="btn-ghost" style="flex:1 1 auto; justify-content:center; padding:6px 10px; font-size:11.5px;" onclick="openScheduleForm('${s._id}')"><i data-lucide="edit-3" style="width:12px;height:12px;"></i> Edit</button>
          <button type="button" class="btn-danger" style="flex:1 1 auto; justify-content:center; padding:6px 10px; font-size:11.5px;" onclick="deleteScheduleItem('${s._id}')"><i data-lucide="trash-2" style="width:12px;height:12px;"></i> Delete</button>
        </div>
      </div>`;
  }).join('');
  if (window.lucide) window.lucide.createIcons({ root: listEl });

  const modalBody = document.getElementById('sched-modal-body');
  const modalBox = modalBody ? modalBody.closest('.modal') : null;
  const getScrollTarget = () => {
    if (modalBody && (modalBody.scrollHeight - modalBody.clientHeight) > 28) return modalBody;
    if (modalBox && (modalBox.scrollHeight - modalBox.clientHeight) > 28) return modalBox;
    return null;
  };
  const updateSchedScrollHint = () => {
    const hintBtn = document.getElementById('sched-list-scroll-hint');
    const listView = document.getElementById('schedules-list-view');
    const scrollEl = getScrollTarget();
    if (!hintBtn || !scrollEl || !listView || listView.style.display === 'none') {
      if (hintBtn) hintBtn.style.display = 'none';
      return;
    }
    const remaining = scrollEl.scrollHeight - (scrollEl.scrollTop + scrollEl.clientHeight);
    hintBtn.style.display = remaining > 24 ? 'flex' : 'none';
  };
  if (modalBody) modalBody.onscroll = updateSchedScrollHint;
  if (modalBox) modalBox.onscroll = updateSchedScrollHint;
  window.scrollSchedModalDown = () => {
    const scrollEl = getScrollTarget();
    if (scrollEl) scrollEl.scrollBy({ top: 220, behavior: 'smooth' });
  };
  requestAnimationFrame(() => {
    updateSchedScrollHint();
    const hintBtn = document.getElementById('sched-list-scroll-hint');
    if (hintBtn && window.lucide) window.lucide.createIcons({ root: hintBtn });
  });
}

async function openScheduleImportPicker() {
  await openScheduleForm(null, true);
}

async function openScheduleForm(editId = null, openTemplatesPicker = false) {
  if (!editId && _cachedSchedules.length >= _schedLimit) {
    window.showToast(`Schedule limit reached (${_schedLimit} max on your current plan).`, 'warning');
    return;
  }

  _editingScheduleId = editId;
  const listWrap = document.getElementById('schedules-list-view');
  const formWrap = document.getElementById('schedules-form-view');
  const footer = document.getElementById('schedules-form-footer');
  if (listWrap) listWrap.style.display = 'none';
  if (formWrap) formWrap.style.display = 'block';
  if (footer) footer.style.display = 'flex';
  const hintBtn = document.getElementById('sched-list-scroll-hint');
  if (hintBtn) hintBtn.style.display = 'none';

  const nameInput = document.getElementById('sched-name-input');
  const recSelect = document.getElementById('sched-recurrence-select');
  const saveBtn = document.getElementById('sched-save-btn');
  const saveRerunBtn = document.getElementById('sched-save-rerun-btn');

  if (editId) {
    const s = _cachedSchedules.find(x => String(x._id) === String(editId));
    if (s) {
      if (saveBtn) saveBtn.textContent = 'Save';
      if (saveRerunBtn) saveRerunBtn.style.display = 'inline-flex';
      if (nameInput) nameInput.value = s.name || '';
      if (recSelect) recSelect.value = s.recurrenceType || 'daily';
      _schedSelectedWeekdays = [...(s.weekdays || [])];
      _schedSelectedMonthlyDates = [...(s.monthlyDates || [])];
      _schedDraftCategories = (s.categories || []).slice(0, MAX_SCHED_CATEGORIES).map(c => ({
        name: c.name,
        tasks: (c.tasks || []).slice(0, MAX_SCHED_TASKS_PER_CAT).map(t => ({ title: t.title })),
      }));
    }
  } else {
    if (saveBtn) saveBtn.textContent = 'Create Schedule';
    if (saveRerunBtn) saveRerunBtn.style.display = 'none';
    if (nameInput) nameInput.value = '';
    if (recSelect) recSelect.value = 'daily';
    _schedSelectedWeekdays = [1, 3, 5];
    _schedSelectedMonthlyDates = [1];
    _schedDraftCategories = [];
  }

  onScheduleRecurrenceChange();
  renderSchedWeekdayPills();
  renderSchedMonthlyCalendar();
  renderSchedDraftCategories();
  if (openTemplatesPicker) {
    await toggleScheduleTemplatesPanel(true);
  } else {
    toggleScheduleTemplatesPanel(false);
  }
  if (window.lucide) window.lucide.createIcons({ root: formWrap });
}

function showScheduleManualMode() {
  toggleScheduleTemplatesPanel(false);
}

function renderSchedTemplatesList(listEl, templates) {
  if (!templates.length) {
    listEl.innerHTML = '<div style="font-size:12px; color:var(--text-muted); font-weight:700;">No saved templates found. You can add categories manually below.</div>';
    return;
  }
  listEl.innerHTML = templates.map(t => {
    const cats = (t.categories || []).length;
    const tasks = (t.categories || []).reduce((acc, c) => acc + (c.tasks || []).length, 0);
    return `
      <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:8px 10px; border:2px solid var(--black); border-radius:8px; background:var(--bg-card);">
        <div style="min-width:0;">
          <div style="font-weight:800; font-size:13px; color:var(--text);">${window.escHtml(t.name)}</div>
          <div style="font-size:11px; color:var(--text-muted);">${cats} categories &bull; ${tasks} tasks</div>
        </div>
        <button type="button" class="btn-primary" style="padding:5px 12px; font-size:11.5px; flex-shrink:0;" onclick="importTemplateIntoSchedule('${t._id}')">Use Template</button>
      </div>`;
  }).join('');
}

async function toggleScheduleTemplatesPanel(forceState = null) {
  const panel = document.getElementById('sched-templates-picker');
  const createBtn = document.getElementById('sched-mode-create-btn');
  const importBtn = document.getElementById('sched-mode-import-btn');
  if (!panel) return;

  const shouldShow = forceState !== null ? forceState : panel.style.display === 'none';
  panel.style.display = shouldShow ? 'block' : 'none';

  if (createBtn && importBtn) {
    createBtn.style.opacity = shouldShow ? '0.78' : '1';
    importBtn.style.opacity = shouldShow ? '1' : '0.85';
  }

  if (!shouldShow) return;

  const listEl = document.getElementById('sched-templates-list');
  if (!listEl) return;

  if (Array.isArray(window._schedTemplatesCache) && window._schedTemplatesCache.length > 0) {
    renderSchedTemplatesList(listEl, window._schedTemplatesCache);
  } else if (window.localDb?.templates) {
    const cachedTpls = await window.localDb.templates.toArray().catch(() => []);
    if (cachedTpls.length) {
      window._schedTemplatesCache = cachedTpls;
      renderSchedTemplatesList(listEl, cachedTpls);
    } else {
      listEl.innerHTML = '<div style="font-size:12px; color:var(--text-muted); font-weight:700;">Loading saved templates...</div>';
    }
  } else {
    listEl.innerHTML = '<div style="font-size:12px; color:var(--text-muted); font-weight:700;">Loading saved templates...</div>';
  }

  try {
    const templates = await window.apiFetch(`${window.API}/api/templates`);
    window._schedTemplatesCache = Array.isArray(templates) ? templates : [];
    if (window.localDb?.templates && window._schedTemplatesCache.length) {
      window.localDb.templates.clear().then(() => window.localDb.templates.bulkPut(window._schedTemplatesCache)).catch(() => {});
    }
    renderSchedTemplatesList(listEl, window._schedTemplatesCache);
  } catch (err) {
    if (!window._schedTemplatesCache?.length) {
      listEl.innerHTML = '<div style="font-size:12px; color:var(--red); font-weight:700;">Failed to load templates.</div>';
    }
  }
}

function cancelScheduleForm() {
  _editingScheduleId = null;
  const listWrap = document.getElementById('schedules-list-view');
  const formWrap = document.getElementById('schedules-form-view');
  const footer = document.getElementById('schedules-form-footer');
  if (listWrap) listWrap.style.display = 'block';
  if (formWrap) formWrap.style.display = 'none';
  if (footer) footer.style.display = 'none';
}

function importTemplateIntoSchedule(templateId) {
  if (!templateId || !Array.isArray(window._schedTemplatesCache)) return;
  const tpl = window._schedTemplatesCache.find(t => String(t._id) === String(templateId));
  if (!tpl) return;

  const nameInput = document.getElementById('sched-name-input');
  if (nameInput && !nameInput.value.trim()) {
    nameInput.value = tpl.name;
  }

  const rawCats = tpl.categories || [];
  if (rawCats.length > MAX_SCHED_CATEGORIES) {
    window.showToast(`Imported first ${MAX_SCHED_CATEGORIES} categories (max ${MAX_SCHED_CATEGORIES} per schedule).`, 'info');
  }
  _schedDraftCategories = rawCats.slice(0, MAX_SCHED_CATEGORIES).map(c => ({
    name: c.name,
    tasks: (c.tasks || []).slice(0, MAX_SCHED_TASKS_PER_CAT).map(t => ({ title: t.title || '' })),
  }));
  renderSchedDraftCategories();
  toggleScheduleTemplatesPanel(false);
  window.showToast(`Template "${tpl.name}" loaded!`, 'success');
}

function onScheduleRecurrenceChange() {
  const val = document.getElementById('sched-recurrence-select')?.value || 'daily';
  const wkWrap = document.getElementById('sched-weekdays-wrap');
  const moWrap = document.getElementById('sched-monthly-wrap');
  if (wkWrap) wkWrap.style.display = val === 'weekdays' ? 'block' : 'none';
  if (moWrap) moWrap.style.display = val === 'monthly_dates' ? 'block' : 'none';
}

function renderSchedWeekdayPills() {
  const wrap = document.getElementById('sched-weekdays-pills');
  if (!wrap) return;
  const labels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  wrap.innerHTML = labels.map((lbl, idx) => {
    const active = _schedSelectedWeekdays.includes(idx);
    return `<button type="button" class="sched-pill ${active ? 'active' : ''}" onclick="toggleSchedWeekday(${idx})">${lbl}</button>`;
  }).join('');
}

function toggleSchedWeekday(dayIdx) {
  if (_schedSelectedWeekdays.includes(dayIdx)) {
    _schedSelectedWeekdays = _schedSelectedWeekdays.filter(d => d !== dayIdx);
  } else {
    _schedSelectedWeekdays.push(dayIdx);
  }
  renderSchedWeekdayPills();
}

function renderSchedMonthlyCalendar() {
  const grid = document.getElementById('sched-monthly-grid');
  if (!grid) return;
  let html = '';
  for (let d = 1; d <= 31; d++) {
    const active = _schedSelectedMonthlyDates.includes(d);
    html += `<button type="button" class="sched-cal-day ${active ? 'active' : ''}" onclick="toggleSchedMonthlyDate(${d})">${d}</button>`;
  }
  grid.innerHTML = html;
}

function toggleSchedMonthlyDate(dayNum) {
  if (_schedSelectedMonthlyDates.includes(dayNum)) {
    _schedSelectedMonthlyDates = _schedSelectedMonthlyDates.filter(d => d !== dayNum);
  } else {
    _schedSelectedMonthlyDates.push(dayNum);
  }
  renderSchedMonthlyCalendar();
}

function renderSchedDraftCategories() {
  const container = document.getElementById('sched-categories-builder');
  const countHint = document.getElementById('sched-cat-count-hint');
  const addCatBtn = document.getElementById('sched-add-cat-btn');
  if (!container) return;

  if (countHint) {
    countHint.textContent = `(${_schedDraftCategories.length} / ${MAX_SCHED_CATEGORIES})`;
  }
  if (addCatBtn) {
    const atCatLimit = _schedDraftCategories.length >= MAX_SCHED_CATEGORIES;
    addCatBtn.style.opacity = atCatLimit ? '0.55' : '1';
    addCatBtn.title = atCatLimit ? `Maximum ${MAX_SCHED_CATEGORIES} categories allowed per schedule` : 'Add Category';
  }

  if (!_schedDraftCategories.length) {
    container.innerHTML = `
      <div style="text-align:center; padding:16px; border:2px dashed var(--black); border-radius:10px; background:var(--bg-muted); margin-bottom:10px; font-size:12px; color:var(--text-muted); font-weight:700;">
        No categories yet. Click <strong>Add Category</strong> below or <strong>Import Template</strong> above.
      </div>`;
    return;
  }

  container.innerHTML = _schedDraftCategories.map((cat, cIdx) => {
    const tasks = cat.tasks || [];
    const atTaskLimit = tasks.length >= MAX_SCHED_TASKS_PER_CAT;
    return `
      <div class="category-builder-item">
        <div class="cat-top-row">
          <input type="text" class="form-control sched-nav-input" data-sched-cat="${cIdx}" data-sched-task="-1" placeholder="Category name (e.g. Morning DSA)" value="${window.escHtml(cat.name)}" oninput="updateSchedDraftCatName(${cIdx}, this.value)" onkeydown="handleSchedInputKeydown(event, ${cIdx}, -1)" />
          <button type="button" class="btn-remove" onclick="removeSchedDraftCat(${cIdx})" title="Remove category">✕</button>
        </div>
        <div class="tasks-builder-list">
          ${tasks.map((t, tIdx) => `
            <div class="task-input-row">
              <input type="text" class="form-control sched-nav-input" data-sched-cat="${cIdx}" data-sched-task="${tIdx}" placeholder="Task title..." value="${window.escHtml(t.title)}" oninput="updateSchedDraftTask(${cIdx}, ${tIdx}, this.value)" onkeydown="handleSchedInputKeydown(event, ${cIdx}, ${tIdx})" />
              ${tasks.length > 1 ? `<button type="button" class="btn-remove" onclick="removeSchedDraftTask(${cIdx}, ${tIdx})" title="Remove task">✕</button>` : ''}
            </div>
          `).join('')}
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; margin-top:6px;">
          <button type="button" class="btn-add-task-field ripple" onclick="addSchedDraftTask(${cIdx})" style="${atTaskLimit ? 'opacity:0.55;' : ''}">+ Add Task</button>
          <span style="font-size:10.5px; font-weight:700; color:var(--text-muted);">${tasks.length} / ${MAX_SCHED_TASKS_PER_CAT} tasks</span>
        </div>
      </div>`;
  }).join('');
}

function handleSchedInputKeydown(e, cIdx, tIdx) {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (tIdx === -1) {
      const firstTask = document.querySelector(`.sched-nav-input[data-sched-cat="${cIdx}"][data-sched-task="0"]`);
      if (firstTask) firstTask.focus();
      return;
    }
    const cat = _schedDraftCategories[cIdx];
    if (!cat) return;
    if ((cat.tasks || []).length < MAX_SCHED_TASKS_PER_CAT) {
      addSchedDraftTask(cIdx, true);
    } else {
      window.showToast(`Maximum ${MAX_SCHED_TASKS_PER_CAT} tasks allowed per category.`, 'warning');
    }
    return;
  }

  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const inputs = Array.from(document.querySelectorAll('#sched-categories-builder .sched-nav-input'));
    const curIdx = inputs.indexOf(e.target);
    if (curIdx === -1) return;
    const nextIdx = e.key === 'ArrowDown' ? curIdx + 1 : curIdx - 1;
    if (nextIdx >= 0 && nextIdx < inputs.length) {
      e.preventDefault();
      inputs[nextIdx].focus();
    }
  }
}

function updateSchedDraftCatName(cIdx, val) {
  if (_schedDraftCategories[cIdx]) _schedDraftCategories[cIdx].name = val;
}
function updateSchedDraftTask(cIdx, tIdx, val) {
  if (_schedDraftCategories[cIdx]?.tasks[tIdx]) _schedDraftCategories[cIdx].tasks[tIdx].title = val;
}
function addSchedDraftCategory() {
  if (_schedDraftCategories.length >= MAX_SCHED_CATEGORIES) {
    return window.showToast(`Maximum ${MAX_SCHED_CATEGORIES} categories allowed per schedule.`, 'warning');
  }
  _schedDraftCategories.push({ name: '', tasks: [{ title: '' }] });
  renderSchedDraftCategories();
}
function removeSchedDraftCat(cIdx) {
  _schedDraftCategories.splice(cIdx, 1);
  renderSchedDraftCategories();
}
function addSchedDraftTask(cIdx, focusNew = false) {
  const cat = _schedDraftCategories[cIdx];
  if (!cat) return;
  if ((cat.tasks || []).length >= MAX_SCHED_TASKS_PER_CAT) {
    return window.showToast(`Maximum ${MAX_SCHED_TASKS_PER_CAT} tasks allowed per category.`, 'warning');
  }
  const newIdx = cat.tasks.length;
  cat.tasks.push({ title: '' });
  renderSchedDraftCategories();
  if (focusNew) {
    const newInput = document.querySelector(`.sched-nav-input[data-sched-cat="${cIdx}"][data-sched-task="${newIdx}"]`);
    if (newInput) newInput.focus();
  }
}
function removeSchedDraftTask(cIdx, tIdx) {
  if (_schedDraftCategories[cIdx]) {
    _schedDraftCategories[cIdx].tasks.splice(tIdx, 1);
    renderSchedDraftCategories();
  }
}

async function saveScheduleForm(rerun = false) {
  if (_isSavingSchedule) return;

  const name = (document.getElementById('sched-name-input')?.value || '').trim();
  const recurrenceType = document.getElementById('sched-recurrence-select')?.value || 'daily';
  const categories = _schedDraftCategories
    .map(c => ({
      name: (c.name || '').trim(),
      tasks: (c.tasks || []).map(t => ({ title: (t.title || '').trim() })).filter(t => t.title),
    }))
    .filter(c => c.name && c.tasks.length > 0);

  if (!name) return window.showToast('Please enter a schedule name.', 'warning');
  if (!categories.length) return window.showToast('Add at least one category with one task.', 'warning');
  if (categories.length > MAX_SCHED_CATEGORIES) {
    return window.showToast(`Maximum ${MAX_SCHED_CATEGORIES} categories allowed per schedule.`, 'warning');
  }
  if (categories.some(c => c.tasks.length > MAX_SCHED_TASKS_PER_CAT)) {
    return window.showToast(`Maximum ${MAX_SCHED_TASKS_PER_CAT} tasks allowed per category.`, 'warning');
  }
  if (recurrenceType === 'weekdays' && !_schedSelectedWeekdays.length) {
    return window.showToast('Select at least one weekday.', 'warning');
  }
  if (recurrenceType === 'monthly_dates' && !_schedSelectedMonthlyDates.length) {
    return window.showToast('Select at least one date of the month.', 'warning');
  }

  if (_editingScheduleId && rerun) {
    const confirmed = confirm(
      'Warning: Save & Rerun will replace this schedule’s categories/tasks on today’s Daily Card (if today matches the repeat pattern) and remove any completed progress for this schedule’s tasks today. Continue?'
    );
    if (!confirmed) return;
  }

  const saveBtn = document.getElementById('sched-save-btn');
  const saveRerunBtn = document.getElementById('sched-save-rerun-btn');
  const prevSaveText = saveBtn ? saveBtn.textContent : 'Save';

  _isSavingSchedule = true;
  if (saveBtn) { saveBtn.disabled = true; if (!rerun) saveBtn.textContent = 'Saving...'; }
  if (saveRerunBtn) { saveRerunBtn.disabled = true; if (rerun) saveRerunBtn.textContent = 'Rerunning...'; }

  const todayStr = getLocalTodayStr();
  const payload = {
    name,
    recurrenceType,
    weekdays: _schedSelectedWeekdays,
    monthlyDates: _schedSelectedMonthlyDates,
    categories,
    startDate: todayStr,
    todayStr,
    rerun: Boolean(_editingScheduleId && rerun),
  };

  try {
    if (_editingScheduleId) {
      const res = await window.apiFetch(`${window.API}/api/schedules/${_editingScheduleId}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      if (res?.schedule) {
        _cachedSchedules = _cachedSchedules.map(s => String(s._id) === String(res.schedule._id) ? res.schedule : s);
        writeSchedCache(_cachedSchedules, _schedLimit, _schedIsPremium);
      }
      if (rerun) {
        window.showToast(
          res?.rerunApplied
            ? 'Schedule saved & rerun on today’s Daily Card!'
            : 'Schedule saved! Today does not match the repeat pattern, so it will run on the next matching day.',
          'success'
        );
        if (res?.day) {
          _lastScheduleSyncDate = todayStr;
          await applyDayUpdateLocally(res.day);
        }
      } else {
        window.showToast('Schedule saved!', 'success');
      }
    } else {
      const res = await window.apiFetch(`${window.API}/api/schedules`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (res?.schedule) {
        _cachedSchedules = [res.schedule, ..._cachedSchedules];
        writeSchedCache(_cachedSchedules, _schedLimit, _schedIsPremium);
      }
      window.showToast(res?.day ? 'Schedule created & added to today’s card!' : 'Schedule created!', 'success');
      if (res?.day) {
        _lastScheduleSyncDate = todayStr;
        await applyDayUpdateLocally(res.day);
      }
    }
    cancelScheduleForm();
    updateSchedLimitBadge();
    renderSchedulesList();
  } catch (err) {
    window.showToast(err.message || 'Failed to save schedule.', 'error');
  } finally {
    _isSavingSchedule = false;
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = prevSaveText; }
    if (saveRerunBtn) { saveRerunBtn.disabled = false; saveRerunBtn.innerHTML = '<i data-lucide="rotate-cw" style="width:14px;height:14px;"></i> Save &amp; Rerun'; }
  }
}

async function restartScheduleItem(id) {
  if (_schedActionInFlight.has(id)) return;
  _schedActionInFlight.add(id);

  const prevSnapshot = _cachedSchedules.map(s => ({ ...s }));
  _cachedSchedules = _cachedSchedules.map(s => String(s._id) === String(id)
    ? { ...s, status: 'active', consecutiveMisses: 0 }
    : s
  );
  renderSchedulesList();

  try {
    const todayStr = getLocalTodayStr();
    const res = await window.apiFetch(`${window.API}/api/schedules/${id}/restart`, {
      method: 'POST',
      body: JSON.stringify({ todayStr }),
    });
    if (res?.schedule) {
      _cachedSchedules = _cachedSchedules.map(s => String(s._id) === String(id) ? res.schedule : s);
    }
    writeSchedCache(_cachedSchedules, _schedLimit, _schedIsPremium);
    renderSchedulesList();
    window.showToast(
      res?.materializedToday
        ? 'Schedule restarted & applied to today’s Daily Card!'
        : 'Schedule restarted! It will run on the next matching date.',
      'success'
    );
    if (res?.day) {
      _lastScheduleSyncDate = todayStr;
      await applyDayUpdateLocally(res.day);
    }
  } catch (err) {
    _cachedSchedules = prevSnapshot;
    renderSchedulesList();
    window.showToast(err.message || 'Failed to restart schedule.', 'error');
  } finally {
    _schedActionInFlight.delete(id);
  }
}

async function pauseScheduleItem(id) {
  if (_schedActionInFlight.has(id)) return;
  _schedActionInFlight.add(id);

  const prevSnapshot = _cachedSchedules.map(s => ({ ...s }));
  _cachedSchedules = _cachedSchedules.map(s => String(s._id) === String(id)
    ? { ...s, status: 'paused_manual' }
    : s
  );
  writeSchedCache(_cachedSchedules, _schedLimit, _schedIsPremium);
  renderSchedulesList();
  window.showToast('Schedule paused.', 'info');

  try {
    const res = await window.apiFetch(`${window.API}/api/schedules/${id}/pause`, { method: 'POST' });
    if (res?.schedule) {
      _cachedSchedules = _cachedSchedules.map(s => String(s._id) === String(id) ? res.schedule : s);
      writeSchedCache(_cachedSchedules, _schedLimit, _schedIsPremium);
    }
  } catch (err) {
    _cachedSchedules = prevSnapshot;
    writeSchedCache(_cachedSchedules, _schedLimit, _schedIsPremium);
    renderSchedulesList();
    window.showToast(err.message || 'Failed to pause schedule.', 'error');
  } finally {
    _schedActionInFlight.delete(id);
  }
}

async function deleteScheduleItem(id) {
  if (_schedActionInFlight.has(id)) return;
  if (!confirm('Delete this schedule? Existing Daily Cards will not be removed.')) return;
  _schedActionInFlight.add(id);

  const prevSnapshot = _cachedSchedules.map(s => ({ ...s }));
  _cachedSchedules = _cachedSchedules.filter(s => String(s._id) !== String(id));
  writeSchedCache(_cachedSchedules, _schedLimit, _schedIsPremium);
  updateSchedLimitBadge();
  renderSchedulesList();
  window.showToast('Schedule deleted.', 'info');

  try {
    await window.apiFetch(`${window.API}/api/schedules/${id}`, { method: 'DELETE' });
  } catch (err) {
    _cachedSchedules = prevSnapshot;
    writeSchedCache(_cachedSchedules, _schedLimit, _schedIsPremium);
    updateSchedLimitBadge();
    renderSchedulesList();
    window.showToast(err.message || 'Failed to delete schedule.', 'error');
  } finally {
    _schedActionInFlight.delete(id);
  }
}

window.showScheduledLockInfo = showScheduledLockInfo;
window.syncTodaySchedulesOnOpen = syncTodaySchedulesOnOpen;
window.openSchedulesModal = openSchedulesModal;
window.toggleScheduleHelpDetails = toggleScheduleHelpDetails;
window.openScheduleImportPicker = openScheduleImportPicker;
window.openScheduleForm = openScheduleForm;
window.showScheduleManualMode = showScheduleManualMode;
window.toggleScheduleTemplatesPanel = toggleScheduleTemplatesPanel;
window.cancelScheduleForm = cancelScheduleForm;
window.importTemplateIntoSchedule = importTemplateIntoSchedule;
window.onScheduleRecurrenceChange = onScheduleRecurrenceChange;
window.toggleSchedWeekday = toggleSchedWeekday;
window.toggleSchedMonthlyDate = toggleSchedMonthlyDate;
window.updateSchedDraftCatName = updateSchedDraftCatName;
window.updateSchedDraftTask = updateSchedDraftTask;
window.addSchedDraftCategory = addSchedDraftCategory;
window.removeSchedDraftCat = removeSchedDraftCat;
window.addSchedDraftTask = addSchedDraftTask;
window.removeSchedDraftTask = removeSchedDraftTask;
window.saveScheduleForm = saveScheduleForm;
window.handleSchedInputKeydown = handleSchedInputKeydown;
window.restartScheduleItem = restartScheduleItem;
window.pauseScheduleItem = pauseScheduleItem;
window.deleteScheduleItem = deleteScheduleItem;
