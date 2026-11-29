'use strict';
import { requireAuth } from '../auth.js';
import { api } from '../api.js';
import { initTheme } from '../theme.js';
import { initNavigation } from '../navigation.js';
import { updateUnreadCount, showError, showSuccess } from '../notifications.js';
import { formatDate, formatTime, escapeHtml, renderPagination, setLoading, getQueryParam, setQueryParam } from '../utils.js';

// ─── State ────────────────────────────────────────────────────────────────────
let _page       = 1;
let _totalPages = 1;

// ─── DOM refs ─────────────────────────────────────────────────────────────────
const tableWrap  = document.getElementById('interests-table-wrap');
const listEl     = document.getElementById('interests-list');
const emptyEl    = document.getElementById('interests-empty');
const errorEl    = document.getElementById('interests-error');
const errorMsgEl = document.getElementById('interests-error-msg');
const retryBtn   = document.getElementById('interests-retry-btn');
const paginEl    = document.getElementById('pagination');

// ─── Init ─────────────────────────────────────────────────────────────────────
(async () => {
  initTheme();
  const user = await requireAuth('/login.html');
  if (!user) return;

  if (user.role !== 'VOLUNTEER') {
    window.location.href = '/candidate/dashboard.html';
    return;
  }

  initNavigation();
  updateUnreadCount();

  if (retryBtn) {
    retryBtn.addEventListener('click', () => loadInterests());
  }

  _page = parseInt(getQueryParam('page') || '1', 10);
  await loadInterests();
})();

function formatSlotWindow(item) {
  const datePart = item.examDate || item.slotStart ? formatDate(item.examDate || item.slotStart) : 'Date TBD';
  const startT = item.slotStart ? formatTime(item.slotStart) : '';
  const endT = item.slotEnd ? formatTime(item.slotEnd) : '';
  const tz = item.timeZone || 'IST';
  if (startT && endT) return `${datePart} · ${startT} – ${endT} (${tz})`;
  if (startT) return `${datePart} · ${startT} (${tz})`;
  return datePart;
}

// ─── Load Interests (Strictly Redacted) ───────────────────────────────────────
async function loadInterests() {
  if (tableWrap) {
    tableWrap.hidden = false;
    tableWrap.style.display = '';
  }
  if (listEl) {
    listEl.innerHTML = '<tr><td colspan="6" class="loading-cell text-center" style="padding: 2.5rem;">Loading your interests…</td></tr>';
  }
  if (emptyEl) {
    emptyEl.hidden = true;
    emptyEl.style.display = 'none';
  }
  if (errorEl) {
    errorEl.hidden = true;
    errorEl.style.display = 'none';
  }

  try {
    const res = await api.get(`/interests?page=${_page}&pageSize=15`);
    const interests = Array.isArray(res.data) ? res.data : (res.data?.interests || res.data?.items || []);
    _totalPages     = res.meta?.totalPages || res.data?.totalPages || 1;

    if (!interests.length) {
      if (tableWrap) {
        tableWrap.hidden = true;
        tableWrap.style.display = 'none';
      }
      if (emptyEl) {
        emptyEl.hidden = false;
        emptyEl.style.display = 'block';
      }
      if (errorEl) {
        errorEl.hidden = true;
        errorEl.style.display = 'none';
      }
      if (paginEl) paginEl.innerHTML = '';
      return;
    }

    if (tableWrap) {
      tableWrap.hidden = false;
      tableWrap.style.display = '';
    }
    if (emptyEl) {
      emptyEl.hidden = true;
      emptyEl.style.display = 'none';
    }
    if (errorEl) {
      errorEl.hidden = true;
      errorEl.style.display = 'none';
    }

    if (listEl) {
      listEl.innerHTML = interests.map((i) => renderInterestItem(i)).join('');
      attachWithdrawHandlers();
    }

    if (paginEl) renderPagination(paginEl, { page: _page, totalPages: _totalPages }, goToPage);
  } catch (err) {
    if (tableWrap) {
      tableWrap.hidden = true;
      tableWrap.style.display = 'none';
    }
    if (emptyEl) {
      emptyEl.hidden = true;
      emptyEl.style.display = 'none';
    }
    if (errorEl) {
      errorEl.hidden = false;
      errorEl.style.display = 'block';
      if (errorMsgEl) errorMsgEl.textContent = err.message || 'Could not fetch interests.';
    }
    showError(err.message || 'Could not fetch interests.');
  }
}

function getBadgeCls(status) {
  if (status === 'APPROVED') return 'badge--green';
  if (status === 'REJECTED') return 'badge--red';
  if (status === 'WITHDRAWN') return 'badge--gray';
  return 'badge--amber';
}

// ─── Render Redacted Interest Row ─────────────────────────────────────────────
function renderInterestItem(interest) {
  const reqId = interest.requestId || '';
  const canWithdraw = interest.status === 'ACTIVE' && Boolean(reqId);
  const slotStr = formatSlotWindow(interest);
  const locStr = interest.location || interest.city || 'Location TBD';
  const langStr = (interest.languages && interest.languages.length ? interest.languages.join(', ') : interest.language) || '—';

  return `<tr data-interest-id="${escapeHtml(interest.id || '')}">
    <td data-label="Request ID">
      <strong style="color: var(--color-text); font-size: 0.92rem;">Scribe Request</strong>
      ${reqId ? `<div><code style="font-size: 0.8rem; color: var(--color-primary);">${escapeHtml(reqId)}</code></div>` : ''}
    </td>
    <td data-label="Location" style="color: var(--color-text-secondary); font-size: 0.88rem;">
      ${escapeHtml(locStr)}
    </td>
    <td data-label="Required Language" style="font-size: 0.88rem;">
      ${escapeHtml(langStr)}
    </td>
    <td data-label="Date & Time Slot" style="font-size: 0.85rem;">
      ${escapeHtml(slotStr)}
    </td>
    <td data-label="Status">
      <span class="badge ${getBadgeCls(interest.status)}">${escapeHtml(interest.statusLabel || interest.status)}</span>
      ${interest.adminDecisionReason ? `<div style="font-size: 0.76rem; color: var(--color-text-muted); margin-top: 0.2rem;">${escapeHtml(interest.adminDecisionReason)}</div>` : ''}
    </td>
    <td data-label="Action" style="text-align: right; white-space: nowrap;">
      ${canWithdraw ? `
        <button type="button" class="btn btn--danger btn--sm withdraw-btn"
                data-request-id="${escapeHtml(reqId)}"
                aria-label="Withdraw interest for request ${escapeHtml(reqId)}">
          Withdraw
        </button>` : '<span style="font-size: 0.85rem; color: var(--color-text-muted);">—</span>'}
    </td>
  </tr>`;
}

// ─── Withdraw Handlers ────────────────────────────────────────────────────────
function attachWithdrawHandlers() {
  listEl?.querySelectorAll('.withdraw-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const reqId = btn.dataset.requestId;
      if (!reqId) return;
      if (!confirm('Are you sure you want to withdraw your interest for this scribe request?')) return;

      setLoading(btn, true, 'Withdrawing…');

      try {
        await api.delete(`/interests/requests/${encodeURIComponent(reqId)}`);
        showSuccess('Interest withdrawn successfully.');
        await loadInterests();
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
  loadInterests();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
