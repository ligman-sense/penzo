'use strict';
import { requireAuth } from '../auth.js';
import { api } from '../api.js';
import { initTheme } from '../theme.js';
import { initNavigation } from '../navigation.js';
import { updateUnreadCount, showError, showSuccess } from '../notifications.js';
import {
  formatDate, formatTime, escapeHtml,
  getQueryParam, setQueryParam, debounce,
  renderPagination, setLoading
} from '../utils.js';

// ─── State ────────────────────────────────────────────────────────────────────
let _page       = 1;
let _pageSize   = 12;
let _totalPages = 1;
let _filters    = { location: '', language: '', dateFrom: '' };
let _user       = null;

// ─── DOM refs ─────────────────────────────────────────────────────────────────
const grid         = document.getElementById('opportunities-grid');
const badgeEl      = document.getElementById('open-opportunities-badge');
const paginationEl = document.getElementById('pagination');
const regionEl     = document.getElementById('filter-region');
const languageEl   = document.getElementById('filter-language');
const dateFromEl   = document.getElementById('filter-date-from');
const clearFilters = document.getElementById('clear-filters');
const loadingEl    = document.getElementById('loading-indicator');

// ─── Init ─────────────────────────────────────────────────────────────────────
(async () => {
  initTheme();
  _user = await requireAuth('/login.html');
  if (!_user) return;

  if (_user.role !== 'VOLUNTEER') {
    window.location.href = '/candidate/examinations.html';
    return;
  }

  initNavigation();
  updateUnreadCount();

  _filters.location = getQueryParam('location') || '';
  _filters.language = getQueryParam('language') || '';
  _filters.dateFrom = getQueryParam('dateFrom') || '';
  _page             = parseInt(getQueryParam('page') || '1', 10);

  if (regionEl && _filters.location)   regionEl.value   = _filters.location;
  if (languageEl && _filters.language) languageEl.value = _filters.language;
  if (dateFromEl && _filters.dateFrom) dateFromEl.value = _filters.dateFrom;

  setupFilters();
  await loadOpportunities();
})();

function formatSlotWindow(opp) {
  const dateStr = opp.examDate || opp.slotStart ? formatDate(opp.examDate || opp.slotStart) : 'Date TBD';
  const startT = opp.slotStart ? formatTime(opp.slotStart) : '';
  const endT = opp.slotEnd ? formatTime(opp.slotEnd) : '';
  const tz = opp.timeZone || 'IST';
  if (startT && endT) {
    return `${dateStr} · ${startT} – ${endT} (${tz})`;
  }
  if (startT) {
    return `${dateStr} · ${startT} (${tz})`;
  }
  return dateStr;
}

// ─── Load Opportunities (Strictly Redacted) ───────────────────────────────────
async function loadOpportunities() {
  if (loadingEl) loadingEl.hidden = false;
  if (grid)      grid.innerHTML   = '';

  const params = new URLSearchParams({ page: _page, pageSize: _pageSize });
  if (_filters.location) params.set('location', _filters.location);
  if (_filters.language) params.set('language', _filters.language);
  if (_filters.dateFrom) params.set('dateFrom', _filters.dateFrom);

  try {
    const res = await api.get(`/volunteer/opportunities?${params.toString()}`);
    const payload = res.data || {};
    const opportunities = Array.isArray(payload) ? payload : (payload.items || []);
    const openCount = payload.openCount ?? opportunities.length;
    _totalPages = res.meta?.totalPages || 1;

    if (badgeEl) {
      badgeEl.textContent = `${openCount} Open Request${openCount === 1 ? '' : 's'}`;
    }
    if (loadingEl) loadingEl.hidden = true;

    if (!opportunities.length) {
      if (grid) grid.innerHTML = '<p class="empty-state" role="status">No open scribe opportunities match your current filters.</p>';
      if (paginationEl) paginationEl.innerHTML = '';
      return;
    }

    if (grid) grid.innerHTML = opportunities.map((o) => renderOpportunityCard(o)).join('');
    attachActionHandlers();
    if (paginationEl) renderPagination(paginationEl, { page: _page, totalPages: _totalPages }, goToPage);
  } catch (err) {
    if (loadingEl) loadingEl.hidden = true;
    if (grid) grid.innerHTML = '<p class="text-error" role="alert">Failed to load open opportunities.</p>';
    showError(err.message || 'Could not fetch opportunities.');
  }
}

function getStatusBadgeClass(status) {
  if (status === 'PENDING_ADMIN_REVIEW' || status === 'INTERESTED') return 'badge--amber';
  if (status === 'APPROVED') return 'badge--green';
  if (status === 'REJECTED' || status === 'CONFLICT' || status === 'EXCLUDED') return 'badge--red';
  return 'badge--teal';
}

function renderOpportunityCard(opp) {
  const slotText = formatSlotWindow(opp);
  const langsText = (opp.languages && opp.languages.length ? opp.languages.join(', ') : opp.language) || 'Not specified';
  const locText = opp.location || opp.city || 'Location TBD';
  const badgeCls = getStatusBadgeClass(opp.status);

  let actionHtml = '';
  if (opp.canExpressInterest) {
    actionHtml = `
      <button type="button" class="btn btn--primary btn--sm express-interest-btn" data-request-id="${escapeHtml(opp.requestId)}">
        ${opp.status === 'WITHDRAWN' ? 'Re-express Interest' : 'Express Interest'}
      </button>`;
  } else if (opp.canWithdrawInterest) {
    actionHtml = `
      <button type="button" class="btn btn--outline btn--sm withdraw-interest-btn" data-request-id="${escapeHtml(opp.requestId)}">
        Withdraw Interest
      </button>`;
  } else {
    actionHtml = `<span style="font-size: 0.82rem; color: var(--color-text-muted);">${escapeHtml(opp.statusLabel || 'Unavailable')}</span>`;
  }

  return `<article class="exam-card" aria-label="Scribe Request ${escapeHtml(opp.requestId)}" data-request-id="${escapeHtml(opp.requestId)}">
    <div class="exam-card__header">
      <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; margin-bottom: 0.35rem;">
        <span class="badge ${badgeCls}">${escapeHtml(opp.statusLabel || 'Available')}</span>
        <code style="font-size: 0.78rem; color: var(--color-text-muted);">${escapeHtml(opp.requestId)}</code>
      </div>
      <h3 class="exam-card__title">${escapeHtml(opp.label || 'Scribe Request')}</h3>
    </div>
    <div class="exam-card__body">
      <dl class="exam-card__meta">
        <div><dt>Request ID</dt><dd><code>${escapeHtml(opp.requestId)}</code></dd></div>
        <div><dt>Location</dt><dd>${escapeHtml(locText)}</dd></div>
        <div><dt>Required Language(s)</dt><dd>${escapeHtml(langsText)}</dd></div>
        <div><dt>Date &amp; Time Slot</dt><dd>${escapeHtml(slotText)}</dd></div>
      </dl>
    </div>
    <div class="exam-card__footer" style="display: flex; justify-content: space-between; align-items: center; gap: 0.5rem;">
      <span style="font-size: 0.75rem; color: var(--color-text-muted);">Admin approval required</span>
      ${actionHtml}
    </div>
  </article>`;
}

function attachActionHandlers() {
  grid?.querySelectorAll('.express-interest-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const requestId = btn.dataset.requestId;
      setLoading(btn, true, 'Submitting…');
      try {
        await api.post(`/volunteer/opportunities/${encodeURIComponent(requestId)}/interest`, {});
        showSuccess('Interest recorded! An administrator will review your match compatibility.');
        await loadOpportunities();
      } catch (err) {
        showError(err.message || 'Could not record interest.');
        setLoading(btn, false);
      }
    });
  });

  grid?.querySelectorAll('.withdraw-interest-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const requestId = btn.dataset.requestId;
      if (!confirm('Withdraw your interest for this scribe request?')) return;
      setLoading(btn, true, 'Withdrawing…');
      try {
        await api.delete(`/volunteer/opportunities/${encodeURIComponent(requestId)}/interest`);
        showSuccess('Interest withdrawn.');
        await loadOpportunities();
      } catch (err) {
        showError(err.message || 'Failed to withdraw interest.');
        setLoading(btn, false);
      }
    });
  });
}

function goToPage(p) {
  _page = p;
  setQueryParam('page', p);
  loadOpportunities();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setupFilters() {
  const applyFilters = () => {
    _filters.location = regionEl?.value.trim() || '';
    _filters.language = languageEl?.value.trim() || '';
    _filters.dateFrom = dateFromEl?.value || '';
    _page = 1;
    setQueryParam('location', _filters.location);
    setQueryParam('language', _filters.language);
    setQueryParam('dateFrom', _filters.dateFrom);
    loadOpportunities();
  };

  const debouncedApply = debounce(applyFilters, 350);
  if (regionEl)   regionEl.addEventListener('input', debouncedApply);
  if (languageEl) languageEl.addEventListener('input', debouncedApply);
  if (dateFromEl) dateFromEl.addEventListener('change', applyFilters);

  if (clearFilters) {
    clearFilters.addEventListener('click', () => {
      _filters = { location: '', language: '', dateFrom: '' };
      if (regionEl)   regionEl.value = '';
      if (languageEl) languageEl.value = '';
      if (dateFromEl) dateFromEl.value = '';
      _page = 1;
      ['location', 'language', 'dateFrom'].forEach((k) => setQueryParam(k, ''));
      loadOpportunities();
    });
  }
}
