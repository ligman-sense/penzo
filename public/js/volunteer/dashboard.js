'use strict';
import { requireAuth } from '../auth.js';
import { api } from '../api.js';
import { initTheme } from '../theme.js';
import { initNavigation } from '../navigation.js';
import { updateUnreadCount, showError, showSuccess } from '../notifications.js';
import { formatDate, formatTime, escapeHtml, renderStatusBadge, setLoading } from '../utils.js';
import { renderCompletionWidget, computeVolunteerCompletion } from '../profileCompletion.js';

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

  const nameEl = document.querySelector('.user-name, #user-name');
  if (nameEl) nameEl.textContent = user.name || user.mobile || 'Volunteer';

  await Promise.all([
    checkProfileCompletion(),
    loadDashboardData(),
    updateUnreadCount(),
  ]);
})();

function formatSlotWindow(item) {
  const datePart = item.examDate || item.slotStart || item.startsAt
    ? formatDate(item.examDate || item.slotStart || item.startsAt)
    : 'Date TBD';
  const startT = item.slotStart || item.startsAt ? formatTime(item.slotStart || item.startsAt) : '';
  const endT = item.slotEnd || item.endsAt ? formatTime(item.slotEnd || item.endsAt) : '';
  const tz = item.timeZone || 'IST';
  if (startT && endT) return `${datePart} · ${startT} – ${endT} (${tz})`;
  if (startT) return `${datePart} · ${startT} (${tz})`;
  return datePart;
}

async function checkProfileCompletion() {
  const container = document.getElementById('dashboard-profile-completion');
  if (!container) return;
  try {
    const { data } = await api.get('/profile');
    const completion = data.completion || computeVolunteerCompletion(data.profile);
    if (!completion.isComplete) {
      container.hidden = false;
      container.className = 'card';
      container.style.padding = '1.25rem';
      container.innerHTML = `
        <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 1rem; margin-bottom: 0.75rem;">
          <div>
            <h3 style="margin: 0; font-size: 1.05rem;">Complete Your Volunteer Profile</h3>
            <p style="margin: 0.25rem 0 0; font-size: 0.85rem; color: var(--color-text-muted);">
              A complete profile helps administrators verify your language, location, and availability fit.
            </p>
          </div>
          <a href="/volunteer/profile.html" class="btn btn--secondary btn--sm" style="white-space: nowrap;">Complete Profile</a>
        </div>
        <div id="dashboard-progress-widget"></div>
      `;
      const widgetBox = container.querySelector('#dashboard-progress-widget');
      renderCompletionWidget(widgetBox, completion, { roleColor: 'var(--color-secondary, #0d9488)' });
    }
  } catch (e) {
    // ignore
  }
}

async function loadDashboardData() {
  const statsContainer = document.getElementById('stats-container');
  const banner = document.getElementById('dashboard-invitations-banner');

  try {
    const { data } = await api.get('/dashboard');

    if (banner) {
      if (data.invitations && data.invitations.length > 0) {
        banner.hidden = false;
        const count = data.invitations.length;
        banner.className = 'card';
        banner.style.padding = '1.25rem';
        banner.style.borderLeft = '4px solid var(--color-primary)';
        banner.style.backgroundColor = 'var(--color-surface)';
        banner.innerHTML = `
          <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 1rem;">
            <div>
              <div style="display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.25rem;">
                <span class="badge badge--amber">${count} New Scribe Invitation${count > 1 ? 's' : ''}</span>
              </div>
              <h3 style="margin: 0; font-size: 1.1rem;">You have pending scribe invitations awaiting response</h3>
              <p style="margin: 0.25rem 0 0; font-size: 0.85rem; color: var(--color-text-muted);">
                An administrator has matched your profile availability with an open scribe request.
              </p>
            </div>
            <a href="/volunteer/commitments.html" class="btn btn--primary btn--sm">Review & Respond &rarr;</a>
          </div>
        `;
      } else {
        banner.hidden = true;
      }
    }

    if (statsContainer) {
      const stats = [
        {
          label: 'Open Requests',
          value: data.stats?.openOpportunitiesCount ?? 0,
          icon: '<svg class="icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="16"></line><line x1="8" y1="12" x2="16" y2="12"></line></svg>',
        },
        {
          label: 'Active Interests',
          value: data.stats?.activeInterests ?? 0,
          icon: '<svg class="icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>',
        },
        {
          label: 'Confirmed Sessions',
          value: data.stats?.confirmedCommitments ?? 0,
          icon: '<svg class="icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>',
        },
        {
          label: 'Completed',
          value: data.stats?.completedSessions ?? 0,
          icon: '<svg class="icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 10v6M2 10l10-5 10 5-10 5z"></path><path d="M6 12v5c3 3 9 3 12 0v-5"></path></svg>',
        },
      ];

      statsContainer.innerHTML = stats
        .map(
          (s) => `
          <div class="stat-card">
            <span class="stat-card__icon" aria-hidden="true">${s.icon}</span>
            <p class="stat-card__value">${s.value}</p>
            <p class="stat-card__label">${escapeHtml(s.label)}</p>
          </div>`
        )
        .join('');
    }

    renderOpenOpportunities(data.openOpportunities || [], data.stats?.openOpportunitiesCount ?? 0);
    renderInterests(data.recentInterests || []);
    renderCommitments(data.upcomingCommitments || []);
  } catch (err) {
    if (statsContainer) statsContainer.innerHTML = '<p class="text-error">Failed to load statistics.</p>';
    showError(err.message || 'Could not load dashboard stats.');
  }
}

function renderOpenOpportunities(opportunities, openCount) {
  const container = document.getElementById('open-opportunities-container');
  const countBadge = document.getElementById('dashboard-open-count-badge');
  if (countBadge) {
    countBadge.textContent = `${openCount} Open`;
  }
  if (!container) return;

  if (!opportunities.length) {
    container.innerHTML = `
      <div class="empty-state text-center" style="padding: 2rem 1rem;">
        <p style="font-weight: 700; color: var(--color-text); margin-bottom: 0.35rem; font-size: 1rem;">No Open Opportunities Right Now</p>
        <p style="font-size: 0.875rem; color: var(--color-text-muted);">When candidates submit new scribe requests, open slots will appear here.</p>
      </div>`;
    return;
  }

  container.innerHTML = `
    <ul class="dashboard-activity-list" aria-label="Open redacted scribe opportunities">
      ${opportunities
        .slice(0, 5)
        .map((o) => {
          const langs = (o.languages && o.languages.length ? o.languages.join(', ') : o.language) || 'Any';
          const loc = o.location || o.city || 'Location TBD';
          const slotStr = formatSlotWindow(o);

          let actionBtnHtml = '';
          if (o.canExpressInterest) {
            actionBtnHtml = `<button type="button" class="btn btn--primary btn--sm dash-express-btn" data-request-id="${escapeHtml(o.requestId)}">Express Interest</button>`;
          } else if (o.canWithdrawInterest) {
            actionBtnHtml = `<button type="button" class="btn btn--outline btn--sm dash-withdraw-btn" data-request-id="${escapeHtml(o.requestId)}">Withdraw</button>`;
          } else {
            actionBtnHtml = `<span style="font-size: 0.8rem; color: var(--color-text-muted);">${escapeHtml(o.statusLabel || '')}</span>`;
          }

          return `
            <li class="dashboard-activity-item">
              <div class="dashboard-activity-item__main">
                <div class="dashboard-activity-item__header">
                  <span class="dashboard-activity-item__title">Scribe Request</span>
                  <code style="font-size: 0.78rem; color: var(--color-primary);">${escapeHtml(o.requestId)}</code>
                </div>
                <div class="dashboard-activity-item__meta-row">
                  <span class="dashboard-activity-item__meta"><strong>Location:</strong> ${escapeHtml(loc)}</span>
                  <span class="dashboard-activity-item__meta"><strong>Language:</strong> ${escapeHtml(langs)}</span>
                  <span class="dashboard-activity-item__meta"><strong>Slot:</strong> ${escapeHtml(slotStr)}</span>
                </div>
              </div>
              <div class="dashboard-activity-item__aside">
                <span class="badge ${o.status === 'PENDING_ADMIN_REVIEW' ? 'badge--amber' : 'badge--teal'}">${escapeHtml(o.statusLabel || 'Available')}</span>
                ${actionBtnHtml}
              </div>
            </li>
          `;
        })
        .join('')}
    </ul>
    ${
      openCount > 5
        ? `<div style="margin-top: 1rem; text-align: center;">
             <a href="/volunteer/opportunities.html" class="btn btn--ghost btn--sm">View All ${openCount} Open Requests →</a>
           </div>`
        : ''
    }
  `;

  container.querySelectorAll('.dash-express-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const requestId = btn.dataset.requestId;
      setLoading(btn, true, 'Submitting…');
      try {
        await api.post(`/volunteer/opportunities/${encodeURIComponent(requestId)}/interest`, {});
        showSuccess('Interest recorded! Pending administrator review.');
        await loadDashboardData();
      } catch (err) {
        showError(err.message || 'Could not record interest.');
        setLoading(btn, false);
      }
    });
  });

  container.querySelectorAll('.dash-withdraw-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const requestId = btn.dataset.requestId;
      if (!confirm('Withdraw your interest for this scribe request?')) return;
      setLoading(btn, true, 'Withdrawing…');
      try {
        await api.delete(`/volunteer/opportunities/${encodeURIComponent(requestId)}/interest`);
        showSuccess('Interest withdrawn.');
        await loadDashboardData();
      } catch (err) {
        showError(err.message || 'Could not withdraw interest.');
        setLoading(btn, false);
      }
    });
  });
}

function renderInterests(interests) {
  const container = document.getElementById('interests-container');
  if (!container) return;

  if (!interests.length) {
    container.innerHTML = `
      <div class="empty-state text-center" style="padding: 2.25rem 1rem;">
        <p style="font-weight: 700; color: var(--color-text); margin-bottom: 0.35rem; font-size: 1rem;">No Expressed Interests</p>
        <p style="font-size: 0.875rem; color: var(--color-text-muted); margin-bottom: 1.25rem;">You haven't offered assistance for any open opportunities yet.</p>
        <a href="/volunteer/opportunities.html" class="btn btn--outline btn--sm">Browse Open Opportunities</a>
      </div>`;
    return;
  }

  container.innerHTML = `
    <ul class="dashboard-activity-list interest-list" aria-label="Registered interests">
      ${interests
        .slice(0, 4)
        .map((i) => {
          const slotText = formatSlotWindow(i);
          const locText = i.location || i.city || 'Location TBD';
          const langText = i.language || 'Language TBD';

          return `
            <li class="dashboard-activity-item interest-list__item">
              <div class="dashboard-activity-item__main">
                <div class="dashboard-activity-item__header">
                  <span class="dashboard-activity-item__title">
                    Scribe Request ${i.requestId ? `(${escapeHtml(i.requestId)})` : ''}
                  </span>
                </div>
                <div class="dashboard-activity-item__meta-row">
                  <span class="dashboard-activity-item__meta">${escapeHtml(locText)} · ${escapeHtml(langText)}</span>
                  <span class="dashboard-activity-item__meta">${escapeHtml(slotText)}</span>
                </div>
              </div>
              <div class="dashboard-activity-item__aside">
                <span class="badge ${i.status === 'APPROVED' ? 'badge--green' : i.status === 'REJECTED' ? 'badge--red' : 'badge--amber'}">${escapeHtml(i.statusLabel || i.status)}</span>
                <a href="/volunteer/interests.html" class="btn btn--ghost btn--sm dashboard-activity-item__action">Manage →</a>
              </div>
            </li>
          `;
        })
        .join('')}
    </ul>
  `;
}

function renderCommitments(upcoming) {
  const container = document.getElementById('commitments-container');
  if (!container) return;

  if (!upcoming.length) {
    container.innerHTML = `
      <div class="empty-state text-center" style="padding: 2.25rem 1rem;">
        <p style="font-weight: 700; color: var(--color-text); margin-bottom: 0.35rem; font-size: 1rem;">No Upcoming Commitments</p>
        <p style="font-size: 0.875rem; color: var(--color-text-muted);">Admin-approved scribe assignments will appear here.</p>
      </div>`;
    return;
  }

  container.innerHTML = `
    <ul class="dashboard-activity-list commitment-list" aria-label="Upcoming commitments">
      ${upcoming
        .slice(0, 4)
        .map((a) => {
          const slotStr = formatSlotWindow(a);
          const allocId = a.allocationId;
          const meetingPoint = a.meetingPoint;

          return `
            <li class="dashboard-activity-item commitment-list__item">
              <div class="dashboard-activity-item__main">
                <div class="dashboard-activity-item__header">
                  <span class="dashboard-activity-item__title">
                    Confirmed Scribe Assignment ${a.requestId ? `(${escapeHtml(a.requestId)})` : ''}
                  </span>
                </div>
                <div class="dashboard-activity-item__meta-row">
                  <span class="dashboard-activity-item__meta">Slot: ${escapeHtml(slotStr)}</span>
                  ${allocId ? `<span class="badge badge--success badge--sm" style="font-family: var(--font-mono, monospace); font-size: 0.72rem; padding: 2px 7px;">ID: ${escapeHtml(allocId)}</span>` : ''}
                  ${meetingPoint ? `<span class="dashboard-activity-item__meta" style="color: var(--color-ochre); font-weight: 600;">${escapeHtml(meetingPoint)}</span>` : ''}
                </div>
              </div>
              <div class="dashboard-activity-item__aside">
                ${renderStatusBadge(a.status)}
                <a href="/volunteer/commitments.html" class="btn btn--outline btn--sm dashboard-activity-item__action">View Details</a>
              </div>
            </li>
          `;
        })
        .join('')}
    </ul>
  `;
}
