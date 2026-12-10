const app = document.getElementById('app');
const sessionKey = 'og-points-admin-token';
let adminToken = sessionStorage.getItem(sessionKey) || '';
let authRequired = false;
let route = parseRoute();
let summary = null;
let attendees = [];
let events = [];
let points = [];
let attendeeDetail = null;
let eventDetail = null;
let walletStatus = null;
let attendeeQr = null;
let searchText = '';
let selectedEventId = '';
let checkinMember = '';
let loading = true;
let routeError = '';
let toast = null;
let toastTimer = null;

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function attr(value) { return esc(value); }
function fmtNumber(value) { return new Intl.NumberFormat('en-US').format(Number(value || 0)); }
function fmtDate(value, withTime = true) {
  if (!value) return 'No check-ins yet';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('en-US', withTime ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' }).format(date);
}
function initials(name) { return String(name || '?').trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase() || '?'; }
function datetimeLocalValue(value) { return value ? new Date(value).toISOString().slice(0, 16) : ''; }
function randomId() { return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`; }

function parseRoute() {
  const raw = (location.hash || '#overview').replace(/^#/, '');
  if (raw === 'attendees' || raw === 'events' || raw === 'check-in' || raw === 'points' || raw === 'wallet' || raw === 'privacy') return raw;
  if (raw.startsWith('attendee/')) return raw;
  return 'overview';
}

function navigate(nextRoute) { location.hash = `#${nextRoute}`; }
function routeAttendeeId() { return route.startsWith('attendee/') ? decodeURIComponent(route.slice('attendee/'.length)) : null; }
function routeTitle() {
  if (route === 'attendees') return 'Attendees';
  if (route === 'events') return 'Events';
  if (route === 'check-in') return 'Check in';
  if (route === 'points') return 'Points ledger';
  if (route === 'wallet') return 'Wallet status';
  if (route === 'privacy') return 'Privacy';
  if (routeAttendeeId()) return 'Attendee detail';
  return 'Attendance';
}

function showToast(message, error = false) {
  clearTimeout(toastTimer);
  toast = { message, error };
  render();
  toastTimer = setTimeout(() => { toast = null; render(); }, 4500);
}

function apiError(message, status) {
  const error = new Error(message || 'Something went wrong');
  error.status = status;
  return error;
}

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}), ...headers },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const contentType = response.headers.get('content-type') || '';
  let payload = null;
  if (contentType.includes('application/json')) payload = await response.json().catch(() => null);
  else if (!response.ok) payload = { error: (await response.text()).slice(0, 500) };
  if (!response.ok) throw apiError(payload?.error || payload?.message || `Request failed (${response.status})`, response.status);
  return payload;
}

function renderShell(content) {
  const current = route === 'overview' ? 'overview' : route;
  return `
    <a class="skip-link" href="#main-content">Skip to content</a>
    <div class="shell">
      <aside class="spine">
        <a class="brand" href="#overview">
          <span class="brand-mark" aria-hidden="true">O</span>
          <span><span class="brand-name">OG Points</span><span class="brand-subtitle">Attendance, kept clearly</span></span>
        </a>
        <nav class="nav" aria-label="Main navigation">
          <a href="#overview" ${current === 'overview' ? 'aria-current="page"' : ''}>Overview <span class="nav-symbol" aria-hidden="true">·</span></a>
          <a href="#check-in" ${current === 'check-in' ? 'aria-current="page"' : ''}>Check in <span class="nav-symbol" aria-hidden="true">✓</span></a>
          <a href="#attendees" ${current === 'attendees' || routeAttendeeId() ? 'aria-current="page"' : ''}>Attendees <span class="nav-symbol" aria-hidden="true">·</span></a>
          <a href="#events" ${current === 'events' ? 'aria-current="page"' : ''}>Events <span class="nav-symbol" aria-hidden="true">·</span></a>
          <a href="#points" ${current === 'points' ? 'aria-current="page"' : ''}>Points ledger <span class="nav-symbol" aria-hidden="true">·</span></a>
          <a href="#wallet" ${current === 'wallet' ? 'aria-current="page"' : ''}>Wallet status <span class="nav-symbol" aria-hidden="true">·</span></a>
        </nav>
        <div class="spine-foot">
          <div class="account"><span class="account-dot"></span> ${authRequired ? 'Admin session' : 'Local admin'}</div>
          ${authRequired ? '<button class="button button-small button-quiet" data-action="logout" type="button">Sign out</button>' : ''}
          <p class="spine-note">Append-only points. Reversals, never erased history.</p>
        </div>
      </aside>
      <main class="main" id="main-content">
        <header class="topbar">
          <div class="topbar-copy">
            <p class="eyebrow">OG Points / ${esc(routeTitle())}</p>
            <h1>${esc(routeTitle())}</h1>
            <p class="lede">${esc(routeLede())}</p>
          </div>
          <div class="topbar-actions">
            <a class="button" href="#check-in">Check in</a>
            <a class="button button-primary" href="#attendees">Add attendee</a>
          </div>
        </header>
        <div class="content">${content}</div>
      </main>
    </div>
    ${toast ? `<div class="toast ${toast.error ? 'toast-error' : ''}" role="status">${esc(toast.message)}</div>` : ''}
  `;
}

function routeLede() {
  if (route === 'attendees') return 'Find members, review their history, make auditable corrections, and share personal wallet passes.';
  if (route === 'events') return 'Set up check-ins and choose how many points each attendance record awards.';
  if (route === 'check-in') return 'One scan or member number checks a person in; duplicate check-ins never award points twice.';
  if (route === 'points') return 'Every point change is a separate entry with a reason and an audit trail.';
  if (route === 'wallet') return 'Apple Wallet and Google Wallet stay synchronized when provider credentials are configured.';
  if (route === 'privacy') return 'What is stored, shared, corrected, and exported.';
  if (routeAttendeeId()) return 'Attendance, current points, point history, and wallet passes for this member.';
  return 'Check people in, watch points accrue, and keep a complete record.';
}

function renderLogin(message = '') {
  return `<div class="login-screen"><section class="login-card">
    <span class="brand-mark" aria-hidden="true">O</span>
    <h1>OG Points</h1>
    <p>Enter the admin token to manage attendance and points.</p>
    ${message ? `<div class="alert" role="alert">${esc(message)}</div>` : ''}
    <form id="login-form" data-form="login" class="login-form">
      <div class="field"><label for="admin-token">Admin token</label><input id="admin-token" name="token" type="password" autocomplete="current-password" required></div>
      <button class="button button-primary login-submit" type="submit">Sign in</button>
    </form>
  </section></div>`;
}

function render() {
  if (!app) return;
  if (authRequired && !adminToken) { app.innerHTML = renderLogin(); bindForms(); return; }
  app.innerHTML = renderShell(renderRouteContent());
  bindForms();
  bindActions();
}

function renderRouteContent() {
  if (loading) return '<div class="empty-state"><h3>Loading…</h3><p>Reading attendance and points.</p></div>';
  if (routeError) return `<div class="alert" role="alert"><strong>Could not load this view</strong><p>${esc(routeError)}</p><button class="button button-small retry-button" data-action="retry" type="button">Try again</button></div>`;
  if (route === 'attendees') return renderAttendees();
  if (route === 'events') return renderEvents();
  if (route === 'check-in') return renderCheckInPage();
  if (route === 'points') return renderPoints();
  if (route === 'wallet') return renderWallet();
  if (route === 'privacy') return renderPrivacy();
  if (routeAttendeeId()) return renderAttendee();
  return renderOverview();
}

function renderCheckInConsole() {
  const eventOptions = events.length
    ? events.map((event) => `<option value="${attr(event.id)}" ${event.id === selectedEventId ? 'selected' : ''}>${esc(event.title)}${event.points_value ? ` · ${event.points_value} ${event.points_value === 1 ? 'point' : 'points'}` : ''}</option>`).join('')
    : '';
  return `<section class="checkin-console" aria-labelledby="checkin-title">
    <div>
      <h2 id="checkin-title">Who is here today?</h2>
      <p>Scan a member QR, scan a printed member number, or type it. Points are added only once per member per event.</p>
      ${events.length ? `<form id="checkin-form" data-form="checkin" class="checkin-form">
        <div class="field"><label for="checkin-member">Member number or QR payload</label><input id="checkin-member" name="memberNumber" value="${attr(checkinMember)}" placeholder="M-0001" autocomplete="off" required></div>
        <div class="field"><label for="checkin-event">Event</label><select id="checkin-event" name="eventId" required>${eventOptions}</select></div>
        <div class="form-actions"><button class="button button-brass" type="submit">Check in member</button><span class="small checkin-hint">Duplicate scans are harmless.</span></div>
      </form>` : `<p class="event-note">Create an event first, then return here to check people in.</p><a class="button button-brass event-action" href="#events">Create an event</a>`}
    </div>
    <aside class="checkin-stamp" aria-label="Check-in summary">
      <div><span class="stamp-number">${fmtNumber(summary?.total_check_ins || 0)}</span><span class="stamp-label">check-ins recorded</span></div>
      <div class="stamp-event"><strong>${esc(selectedEvent()?.title || 'No event selected')}</strong><span>${selectedEvent() ? `${selectedEvent().points_value} points per check-in` : 'Events carry their own point value'}</span></div>
    </aside>
  </section>`;
}

function selectedEvent() { return events.find((event) => event.id === selectedEventId) || events[0] || null; }

function renderOverview() {
  const summaryData = summary || {};
  return `<div class="page-stack">
    ${renderCheckInConsole()}
    <section class="metric-rail" aria-label="Attendance totals">
      ${metric(summaryData.total_attendees, 'Attendees')}
      ${metric(summaryData.total_check_ins, 'Check-ins')}
      ${metric(summaryData.points_awarded, 'Points awarded')}
      ${metric(summaryData.current_points, 'Points in circulation')}
    </section>
    <div class="overview-grid">
      <section class="panel">
        <div class="section-head"><div><h2>Recent check-ins</h2><p class="panel-subtitle">The latest member scans and event attendance.</p></div><a href="#check-in">Check in</a></div>
        ${renderRecentCheckIns(summaryData.recent_check_ins || [])}
      </section>
      <section class="panel">
        <div class="section-head"><div><h2>Leading members</h2><p class="panel-subtitle">Current point balances.</p></div><a href="#points">Full ledger</a></div>
        ${renderTopAttendees(summaryData.top_attendees || [])}
      </section>
    </div>
  </div>`;
}

function metric(value, label) { return `<div class="metric"><span class="metric-value">${fmtNumber(value)}</span><span class="metric-label">${esc(label)}</span></div>`; }

function renderRecentCheckIns(rows) {
  if (!rows.length) return empty('No check-ins yet', 'Check in a member for an event. Attendance and point history will appear here.', 'Check in', '#check-in');
  return `<div class="list-stack">${rows.map((row) => `<div class="list-row">
      <div><strong><a class="name-link" href="#attendee/${attr(row.attendee_id)}">${esc(row.attendee_name)}</a></strong><p>${esc(row.event_title)} · ${esc(row.member_number)}</p><p>${fmtDate(row.checked_in_at)}</p></div>
      <span class="pill">${fmtNumber(row.points_value)} ${Number(row.points_value) === 1 ? 'point' : 'points'}</span>
    </div>`).join('')}</div>`;
}

function renderTopAttendees(rows) {
  if (!rows.length) return empty('No member balances', 'Add attendees and check them in to see who is accumulating points.', 'Add attendee', '#attendees');
  return `<div class="rank-list">${rows.map((attendee, index) => `<a class="rank-row name-link" href="#attendee/${attr(attendee.id)}">
      <span class="rank-index">${index + 1}</span><span><strong>${esc(attendee.name)}</strong><small class="td-muted member-subtitle">${esc(attendee.member_number)} · ${attendee.attendance_count} check-ins</small></span><span class="rank-points">${fmtNumber(attendee.points_balance)}</span>
    </a>`).join('')}</div>`;
}

function empty(title, description, action, href) {
  return `<div class="empty-state"><h3>${esc(title)}</h3><p>${esc(description)}</p>${action ? `<a class="button button-small button-primary" href="${attr(href)}">${esc(action)}</a>` : ''}</div>`;
}

function renderAttendees() {
  const filtered = searchText ? attendees.filter((attendee) => `${attendee.name} ${attendee.email || ''} ${attendee.member_number}`.toLowerCase().includes(searchText.toLowerCase())) : attendees;
  return `<div class="page-stack">
    <section class="panel">
      <h2 class="panel-title">Add attendee</h2>
      <form id="create-attendee-form" data-form="create-attendee" class="form-grid">
        <div class="field"><label for="attendee-name">Name</label><input id="attendee-name" name="name" required maxlength="120" placeholder="Ada Lovelace"></div>
        <div class="field"><label for="attendee-email">Email <span class="field-hint">optional</span></label><input id="attendee-email" name="email" type="email" maxlength="180" placeholder="ada@example.com"></div>
        <div class="field"><label for="attendee-member">Member number <span class="field-hint">optional</span></label><input id="attendee-member" name="memberNumber" maxlength="40" placeholder="Generated if blank"></div>
        <div class="form-actions"><button class="button button-primary" type="submit">Add attendee</button></div>
      </form>
    </section>
    <section>
      <div class="section-head"><h2>Attendee directory</h2><p class="section-note">${filtered.length} of ${attendees.length}</p></div>
      <div class="field inline-form search-panel"><label for="attendee-search">Search attendees</label><input id="attendee-search" type="search" value="${attr(searchText)}" placeholder="Name, email, member number"><button class="button" type="button" data-action="apply-attendee-search">Search</button></div>
      ${attendees.length ? renderAttendeeTable(filtered) : empty('No attendees yet', 'Add your first member. Points and attendance start with a member number.', 'Add attendee', '#attendees')}
    </section>
  </div>`;
}

function renderAttendeeTable(rows) {
  if (!rows.length) return empty('No matching attendees', 'Try a different name, email, or member number.', 'Clear search', '#attendees');
  return `<div class="table-wrap"><table><thead><tr><th>Member</th><th>Contact</th><th>Check-ins</th><th>Points</th><th>Last check-in</th></tr></thead><tbody>
    ${rows.map((attendee) => `<tr>
      <td><a class="name-link" href="#attendee/${attr(attendee.id)}">${esc(attendee.name)}</a><div class="td-muted small">${esc(attendee.member_number)}</div></td>
      <td>${esc(attendee.email || 'No email')}</td><td class="td-number">${fmtNumber(attendee.attendance_count)}</td><td class="td-number td-primary">${fmtNumber(attendee.points_balance)}</td><td class="td-muted">${fmtDate(attendee.last_check_in)}</td>
    </tr>`).join('')}</tbody></table></div>`;
}

function renderEvents() {
  return `<div class="page-stack">
    <section class="panel"><h2 class="panel-title">Create event</h2>
      <form id="create-event-form" data-form="create-event" class="form-grid">
        <div class="field span-2"><label for="event-title">Title</label><input id="event-title" name="title" required maxlength="180" placeholder="Weekly meeting"></div>
        <div class="field"><label for="event-starts">Starts</label><input id="event-starts" name="startsAt" type="datetime-local"></div>
        <div class="field"><label for="event-ends">Ends</label><input id="event-ends" name="endsAt" type="datetime-local"></div>
        <div class="field"><label for="event-location">Location <span class="field-hint">optional</span></label><input id="event-location" name="location" maxlength="240" placeholder="Room 4"></div>
        <div class="field"><label for="event-points">Points per check-in</label><input id="event-points" name="pointsValue" type="number" min="0" max="10000" step="1" value="1" required></div>
        <div class="field"><label for="event-status">Status</label><select id="event-status" name="status"><option value="scheduled">Scheduled</option><option value="draft">Draft</option><option value="completed">Completed</option><option value="cancelled">Cancelled</option></select></div>
        <div class="form-actions"><button class="button button-primary" type="submit">Create event</button></div>
      </form>
    </section>
    <section><div class="section-head"><h2>Events</h2><p class="section-note">${events.length} total</p></div>
      ${events.length ? renderEventsTable() : empty('No events yet', 'Create an event and choose its check-in point value.', 'Create an event', '#events')}
    </section>
  </div>`;
}

function renderEventsTable() {
  return `<div class="table-wrap"><table><thead><tr><th>Event</th><th>When</th><th>Location</th><th>Checked in</th><th>Points</th><th>Status</th></tr></thead><tbody>
    ${events.map((event) => `<tr><td class="td-primary">${esc(event.title)}</td><td>${fmtDate(event.starts_at)}</td><td>${esc(event.location || '—')}</td><td class="td-number">${fmtNumber(event.checked_in_count)}</td><td class="td-number">${fmtNumber(event.points_value)}</td><td><span class="pill ${event.status === 'cancelled' ? 'pill-danger' : event.status === 'draft' ? 'pill-muted' : ''}">${esc(event.status)}</span></td></tr>`).join('')}
  </tbody></table></div>`;
}

function renderCheckInPage() {
  return `<div class="page-stack">${renderCheckInConsole()}<section class="panel"><h2>Check-in scanner</h2><p class="muted">Connect an external QR scanner as keyboard input, or paste a member QR payload. Both <code>M-0001</code> and <code>OGPOINTS:MEMBER:M-0001</code> work. Choose the event, scan, then press Enter.</p><div class="quiet-panel event-note"><strong>Correct a check-in</strong><p class="muted small inner-note">Open an attendee and cancel an incorrect check-in. Cancellation adds a reversal; it never rewrites history.</p></div></section></div>`;
}

function renderPoints() {
  const positive = points.reduce((sum, point) => sum + (point.delta > 0 ? point.delta : 0), 0);
  const negative = points.reduce((sum, point) => sum + (point.delta < 0 ? point.delta : 0), 0);
  return `<div class="page-stack">
    <section class="metric-rail"><div class="metric"><span class="metric-value">${fmtNumber(positive)}</span><span class="metric-label">Positive entries</span></div><div class="metric"><span class="metric-value">${fmtNumber(negative)}</span><span class="metric-label">Reversals / reductions</span></div><div class="metric"><span class="metric-value">${fmtNumber(points.length)}</span><span class="metric-label">Ledger entries shown</span></div><div class="metric"><span class="metric-value">${fmtNumber(summary?.current_points)}</span><span class="metric-label">Total outstanding</span></div></section>
    <section><div class="section-head"><h2>Point entries</h2><div class="button-row"><a class="button button-small" href="/api/export/points" download>Export points CSV</a><a class="button button-small" href="/api/export/attendees" download>Export attendees</a></div></div>
      <form class="inline-form point-search" id="point-search-form" data-form="point-search"><div class="field"><label for="point-search">Search point history</label><input id="point-search" type="search" name="q" value="${attr(searchText)}" placeholder="Member, reason, or event"></div><button class="button" type="submit">Search</button></form>
      ${renderPointsTable(points)}
    </section>
  </div>`;
}

function renderPointsTable(rows) {
  if (!rows.length) return empty('No point entries', 'Attendance awards and manual adjustments will appear here.', 'Check in', '#check-in');
  return `<div class="table-wrap"><table><thead><tr><th>When</th><th>Member</th><th>Change</th><th>Type</th><th>Reason / event</th><th>Recorded by</th></tr></thead><tbody>
    ${rows.map((point) => `<tr><td class="td-muted">${fmtDate(point.created_at)}</td><td><a class="name-link" href="#attendee/${attr(point.attendee_id)}">${esc(point.attendee_name)}</a><div class="td-muted small">${esc(point.member_number)}</div></td><td class="td-number ${point.delta > 0 ? 'positive' : 'negative'}">${point.delta > 0 ? '+' : ''}${fmtNumber(point.delta)}</td><td><span class="pill">${esc(point.type)}</span></td><td>${esc(point.reason)}${point.event_title ? `<div class="td-muted small">${esc(point.event_title)}</div>` : ''}</td><td>${esc(point.created_by || 'admin')}</td></tr>`).join('')}
  </tbody></table></div>`;
}

function renderAttendee() {
  if (!attendeeDetail) return empty('Attendee not found', 'Return to the directory and choose another member.', 'Attendees', '#attendees');
  const attendee = attendeeDetail;
  const checkinEventOptions = events.map((event) => `<option value="${attr(event.id)}">${esc(event.title)} · ${event.points_value} points</option>`).join('');
  return `<div class="page-stack">
    <a href="#attendees" class="small">← All attendees</a>
    <section class="attendee-hero"><div class="attendee-identity"><span class="avatar">${esc(initials(attendee.name))}</span><div><h2>${esc(attendee.name)}</h2><p class="member-meta">${esc(attendee.member_number)}${attendee.email ? ` · ${esc(attendee.email)}` : ''}</p><p class="member-meta">Member since ${fmtDate(attendee.created_at, false)}</p></div></div><span class="pill">${esc(attendee.member_number)}</span></section>
    <section class="points-panel">
      <div class="metric"><span class="metric-value">${fmtNumber(attendee.points_balance)}</span><span class="metric-label">Current points</span></div>
      <div class="metric"><span class="metric-value">${fmtNumber(attendee.attendance_count)}</span><span class="metric-label">Check-ins</span></div>
      <div class="metric"><span class="metric-value small-value">${attendee.last_check_in ? esc(fmtDate(attendee.last_check_in)) : '—'}</span><span class="metric-label">Last check-in</span></div>
    </section>
    <div class="two-column">
      <section class="panel"><h2>Check in to an event</h2><p class="muted panel-copy">One check-in per event; points come from the event.</p>${events.length ? `<form id="event-checkin-form" data-form="event-checkin" class="form-grid"><div class="field span-2"><label for="event-checkin-select">Event</label><select id="event-checkin-select" name="eventId" required>${checkinEventOptions}</select></div><div class="form-actions"><button class="button button-primary" type="submit">Check in ${esc(attendee.name)}</button></div></form>` : empty('No events yet', 'Create an event to check in.', 'Create event', '#events')}</section>
      <section class="panel"><h2>Add points correction</h2><p class="muted panel-copy">Positive additions and negative corrections are new entries. Balance cannot go below zero.</p><form id="point-form" data-form="points" class="form-grid"><div class="field"><label for="point-delta">Change</label><input id="point-delta" name="delta" type="number" step="1" required placeholder="5 or -5"></div><div class="field"><label for="point-reason">Reason</label><input id="point-reason" name="reason" required maxlength="500" placeholder="Volunteer bonus"></div><div class="form-actions"><button class="button" type="submit">Add point entry</button></div></form></section>
    </div>
    <section class="panel">
      <div class="section-head"><h2>QR codes</h2><p class="section-note">Check-in for staff; add-to-wallet for the member.</p></div>
      <div class="two-column">
        <div class="qr-panel">
          <img class="qr-image" id="attendee-qr" alt="Member check-in QR code" ${attendeeQr?.dataUrl ? `src="${attr(attendeeQr.dataUrl)}"` : ''}>
          <div><h3>Check in</h3><p class="small muted">Scan with event check-in. Payload <code>${esc(attendeeQr?.payload || memberCheckInPayload(attendee.member_number))}</code></p></div>
        </div>
        <div class="qr-panel">
          <img class="qr-image" id="add-wallet-qr" alt="Add member to Apple Wallet or Google Wallet QR code" ${attendeeQr?.walletQr ? `src="${attr(attendeeQr.walletQr)}"` : ''}>
          <div>
            <h3>Add my wallet card</h3><p class="small muted">Scan to open a personal page, then choose Apple Wallet or Google Wallet.</p>
            ${attendeeQr?.walletUrl ? `<a class="button button-small" href="${attr(attendeeQr.walletUrl)}" target="_blank" rel="noopener">Open wallet link</a><span class="code-value">${esc(attendeeQr.walletUrl)}</span>` : ''}
          </div>
        </div>
      </div>
    </section>
    <section class="panel"><h2>Wallet passes</h2><p class="muted panel-copy">Personal card with current points, check-ins, member number, and QR. Points update automatically after committed check-ins and corrections.</p><div class="button-row"><button class="button button-primary" type="button" data-action="apple-wallet" data-attendee-id="${attr(attendee.id)}">Add to Apple Wallet</button><button class="button" type="button" data-action="google-wallet" data-attendee-id="${attr(attendee.id)}">Add to Google Wallet</button><button class="button button-quiet" type="button" data-action="sync-wallet" data-attendee-id="${attr(attendee.id)}">Sync wallets</button></div>${renderAttendeeWalletStatus(attendee)}</section>
    <div class="two-column"><section class="panel"><div class="section-head"><h2>Attendance</h2><p class="section-note">${attendee.attendance.length} shown</p></div>${renderAttendeeAttendance(attendee.attendance)}</section><section class="panel"><div class="section-head"><h2>Points & corrections</h2><p class="section-note">${attendee.point_entries.length} shown</p></div>${renderPointsTable(attendee.point_entries.map((point) => ({ ...point, attendee_name: attendee.name, member_number: attendee.member_number })))}</section></div>
  </div>`;
}

function memberCheckInPayload(memberNumber) { return `OGPOINTS:MEMBER:${memberNumber}`; }

function renderAttendeeWalletStatus(attendee) {
  const providers = attendee.wallet_passes || [];
  if (!providers.length) return '<p class="small muted provider-note">No wallet pass issued yet.</p>';
  return `<div class="config-list">${providers.map((provider) => `<span class="pill ${provider.status === 'failed' ? 'pill-danger' : provider.status === 'synced' ? '' : 'pill-warning'}">${esc(provider.provider)}: ${esc(provider.status)}</span>`).join('')}</div>`;
}

function renderAttendeeAttendance(rows) {
  if (!rows.length) return empty('No attendance', 'Check in for an event to add attendance.', 'Check in', '#check-in');
  return `<div class="list-stack">${rows.map((record) => `<div class="list-row"><div><strong>${esc(record.event_title)}</strong><p>${fmtDate(record.checked_in_at)}</p><p>${esc(record.event_location || 'No location')}</p></div>${record.status === 'attended' ? `<button class="button button-small button-danger" type="button" data-action="cancel-checkin" data-checkin-id="${attr(record.id)}">Cancel</button>` : '<span class="pill pill-muted">Cancelled</span>'}</div>`).join('')}</div>`;
}

function renderWallet() {
  const apple = walletStatus?.apple || {};
  const google = walletStatus?.google || {};
  return `<div class="page-stack"><section class="panel"><div class="section-head"><h2>Provider status</h2><p class="section-note">Credentials are read from server environment variables.</p></div><div class="two-column">
    ${renderProvider('Apple Wallet', apple, 'Pass Type ID, Team ID, PassKit signing certificate + key, WWDR certificate', 'APPLE_')}
    ${renderProvider('Google Wallet', google, 'Issuer ID + Wallet Object Issuer service account; class + loyalty objects', 'GOOGLE_WALLET_')}
  </div><div class="button-row button-row-space"><button class="button button-primary" type="button" data-action="sync-all-wallets">Sync wallets</button><a class="button" href="#attendees">Choose attendee</a></div></section>
  <section class="panel"><h2>Update model</h2><p class="muted panel-copy">Attendance, check-in cancellations, profile changes, and point adjustments commit to SQLite first. A transactional outbox then sends current totals to both providers. Provider failures are shown separately and retried; they never roll back points.</p><ul class="muted"><li><strong>Apple:</strong> updated signed <code>.pkpass</code>, registered-device APNs empty payload, then Wallet requests changed serial numbers.</li><li><strong>Google:</strong> <code>loyaltyPoints.balance.int</code> patch with current total and member details.</li><li><strong>Recovery:</strong> retry pending updates or run Sync wallets to reconcile every attendee.</li></ul></section>
  <section class="panel"><h2>Add a personal pass</h2><p class="muted panel-copy">Choose an attendee, then Add to Apple Wallet or Add to Google Wallet. The barcode contains only that member’s check-in identifier.</p><a class="button" href="#attendees">Attendees</a></section></div>`;
}

function renderProvider(title, provider, description, prefix) {
  const missing = provider.missing || [];
  return `<section class="wallet-provider"><div class="section-head"><h3>${esc(title)}</h3><span class="pill ${provider.configured ? '' : 'pill-warning'}">${provider.configured ? 'Connected' : 'Needs setup'}</span></div><p>${esc(description)}</p>${provider.class_id ? `<p class="small muted">Class: ${esc(provider.class_id)}</p>` : ''}${provider.pass_type_identifier ? `<p class="small muted">Pass type: ${esc(provider.pass_type_identifier)}</p>` : ''}${missing.length ? `<div class="config-list">${missing.map((name) => `<code>${esc(name.replace(prefix, ''))}</code>`).join('')}</div>` : ''}${title.includes('Apple') && provider.configured && !provider.https_web_service_url ? '<div class="alert alert-info provider-note">Set PUBLIC_BASE_URL to HTTPS to include Apple update callbacks.</div>' : ''}</section>`;
}

function renderPrivacy() {
  return `<div class="panel privacy-copy"><h2>Privacy</h2><p>OG Points stores attendance, points, member name, member number, optional email, event details, correction reasons, and wallet synchronization status in the server database. Personal wallet passes include member name, member number, current points, check-in count, and QR check-in data.</p><p>Admins can correct point entries, reverse check-ins, export CSV, and create or sync passes. Point history is append-only. Provider wallet services receive the minimum fields needed to render and update a personal loyalty pass. No wallet update is sent unless Apple or Google credentials are configured.</p><p>Admin access is protected by a server token when ADMIN_TOKEN is set. Per-pass Apple authentication tokens are encrypted at rest. Production deployments should review retention, backup, access-control, and privacy-policy requirements.</p></div>`;
}

function bindForms() {
  const login = document.querySelector('[data-form="login"]');
  if (login) login.addEventListener('submit', (event) => { event.preventDefault(); const value = new FormData(login).get('token')?.toString().trim(); if (value) { adminToken = value; sessionStorage.setItem(sessionKey, value); authRequired = false; routeError = ''; void loadRoute(); } });

  document.querySelectorAll('[data-form="checkin"]').forEach((form) => form.addEventListener('submit', async (event) => { event.preventDefault(); await checkIn(form); }));
  document.querySelectorAll('[data-form="create-attendee"]').forEach((form) => form.addEventListener('submit', async (event) => { event.preventDefault(); await createAttendee(form); }));
  document.querySelectorAll('[data-form="create-event"]').forEach((form) => form.addEventListener('submit', async (event) => { event.preventDefault(); await createEvent(form); }));
  document.querySelectorAll('[data-form="event-checkin"]').forEach((form) => form.addEventListener('submit', async (event) => { event.preventDefault(); await eventCheckIn(form); }));
  document.querySelectorAll('[data-form="points"]').forEach((form) => form.addEventListener('submit', async (event) => { event.preventDefault(); await addPoints(form); }));
  document.querySelectorAll('[data-form="point-search"]').forEach((form) => form.addEventListener('submit', async (event) => { event.preventDefault(); const formData = new FormData(form); searchText = formData.get('q')?.toString() || ''; await loadRoute(); }));

  const search = document.getElementById('attendee-search');
  if (search) search.addEventListener('input', () => { searchText = search.value; const scroll = window.scrollY; render(); const next = document.getElementById('attendee-search'); if (next) { next.focus(); next.setSelectionRange(next.value.length, next.value.length); window.scrollTo(0, scroll); } });
}

function bindActions() {
  document.querySelectorAll('[data-action="retry"]').forEach((button) => button.addEventListener('click', () => void loadRoute()));
  document.querySelectorAll('[data-action="apply-attendee-search"]').forEach((button) => button.addEventListener('click', () => render()));
  document.querySelectorAll('[data-action="logout"]').forEach((button) => button.addEventListener('click', () => { adminToken = ''; sessionStorage.removeItem(sessionKey); authRequired = true; render(); }));
  document.querySelectorAll('[data-action="cancel-checkin"]').forEach((button) => button.addEventListener('click', async () => { await cancelCheckIn(button.dataset.checkinId); }));
  document.querySelectorAll('[data-action="apple-wallet"]').forEach((button) => button.addEventListener('click', () => void downloadApple(button.dataset.attendeeId)));
  document.querySelectorAll('[data-action="google-wallet"]').forEach((button) => button.addEventListener('click', () => void addToGoogle(button.dataset.attendeeId)));
  document.querySelectorAll('[data-action="sync-wallet"]').forEach((button) => button.addEventListener('click', () => void syncWallet(button.dataset.attendeeId)));
  document.querySelectorAll('[data-action="sync-all-wallets"]').forEach((button) => button.addEventListener('click', () => void syncAllWallets()));
}

async function checkIn(form) {
  try {
    const formData = new FormData(form);
    const memberNumber = formData.get('memberNumber')?.toString().trim() || '';
    const eventId = formData.get('eventId')?.toString() || '';
    checkinMember = memberNumber;
    selectedEventId = eventId;
    const result = await api('/api/check-in/by-member', { method: 'POST', body: { memberNumber, eventId, source: 'dashboard', idempotencyKey: `checkin-${randomId()}` } });
    showToast(result.status === 'already_checked_in' ? `${result.attendeeName || 'Member'} was already checked in. No points added.` : `Checked in. ${result.pointsAwarded || 0} points added.`);
    form.reset(); checkinMember = '';
    await loadRoute();
  } catch (error) { showToast(error.message, true); }
}

async function createAttendee(form) {
  try {
    const formData = new FormData(form);
    const body = { name: formData.get('name'), email: formData.get('email') || undefined, memberNumber: formData.get('memberNumber') || undefined };
    const result = await api('/api/attendees', { method: 'POST', body });
    showToast(`Added ${result.attendee.name} (${result.attendee.member_number}).`);
    form.reset(); await loadRoute(); navigate(`attendee/${result.attendee.id}`);
  } catch (error) { showToast(error.message, true); }
}

async function createEvent(form) {
  try {
    const formData = new FormData(form);
    const startsAtRaw = formData.get('startsAt')?.toString();
    const endsAtRaw = formData.get('endsAt')?.toString();
    const body = {
      title: formData.get('title'), location: formData.get('location') || undefined,
      startsAt: startsAtRaw ? new Date(startsAtRaw).toISOString() : undefined,
      endsAt: endsAtRaw ? new Date(endsAtRaw).toISOString() : undefined,
      pointsValue: Number(formData.get('pointsValue') || 0), status: formData.get('status'),
    };
    await api('/api/events', { method: 'POST', body });
    showToast('Event created.'); form.reset(); await loadRoute();
  } catch (error) { showToast(error.message, true); }
}

async function eventCheckIn(form) {
  const attendeeId = routeAttendeeId();
  try {
    const eventId = new FormData(form).get('eventId')?.toString();
    const result = await api('/api/check-in', { method: 'POST', body: { attendeeId, eventId, source: 'attendee-detail' } });
    showToast(result.status === 'already_checked_in' ? 'Already checked in; no points added.' : `Checked in; ${result.pointsAwarded || 0} points added.`);
    await loadRoute();
  } catch (error) { showToast(error.message, true); }
}

async function addPoints(form) {
  const attendeeId = routeAttendeeId();
  try {
    const formData = new FormData(form);
    const result = await api(`/api/attendees/${encodeURIComponent(attendeeId)}/points`, { method: 'POST', body: { delta: Number(formData.get('delta')), reason: formData.get('reason'), idempotencyKey: `adjustment-${randomId()}` } });
    showToast(`Points updated. Current balance: ${result.balance}.`); form.reset(); await loadRoute();
  } catch (error) { showToast(error.message, true); }
}

async function cancelCheckIn(checkInId) {
  try { await api(`/api/check-ins/${encodeURIComponent(checkInId)}/cancel`, { method: 'POST', body: {} }); showToast('Check-in cancelled; a reversal was added.'); await loadRoute(); }
  catch (error) { showToast(error.message, true); }
}

async function downloadApple(attendeeId) {
  try {
    const response = await fetch(`/api/attendees/${encodeURIComponent(attendeeId)}/wallet/apple`, { headers: adminToken ? { Authorization: `Bearer ${adminToken}` } : {} });
    if (!response.ok) { const body = await response.json().catch(() => null); throw apiError(body?.error || `Apple Wallet failed (${response.status})`, response.status); }
    const blob = await response.blob(); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = 'OG-Points.pkpass'; document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); showToast('Apple Wallet pass downloaded.');
  } catch (error) { showToast(error.message, true); }
}

async function addToGoogle(attendeeId) {
  try { const result = await api(`/api/attendees/${encodeURIComponent(attendeeId)}/wallet/google`, { method: 'POST', body: {} }); window.open(result.url, '_blank', 'noopener'); showToast('Opening Google Wallet.'); }
  catch (error) { showToast(error.message, true); }
}

async function syncWallet(attendeeId) { try { await api(`/api/attendees/${encodeURIComponent(attendeeId)}/wallet/sync`, { method: 'POST', body: {} }); showToast('Wallet sync requested.'); await loadRoute(); } catch (error) { showToast(error.message, true); } }
async function syncAllWallets() { try { const result = await api('/api/wallet/sync', { method: 'POST', body: {} }); showToast(`Reconciliation complete. ${result.failures?.length || 0} failures.`, Boolean(result.failures?.length)); await loadRoute(); } catch (error) { showToast(error.message, true); } }

async function loadRoute() {
  loading = true; routeError = ''; render();
  const attendeeId = routeAttendeeId();
  try {
    const summaryPromise = api('/api/summary');
    const eventsPromise = api('/api/events');
    const attendeesPromise = route === 'attendees' || route === 'overview' || route === 'check-in' || attendeeId ? api('/api/attendees') : Promise.resolve({ attendees: [] });
    const [summaryResult, eventsResult, attendeesResult] = await Promise.all([summaryPromise, eventsPromise, attendeesPromise]);
    summary = summaryResult; events = eventsResult.events || []; attendees = attendeesResult.attendees || [];
    if (!selectedEventId || !events.some((event) => event.id === selectedEventId)) selectedEventId = events[0]?.id || '';
    attendeeDetail = null; attendeeQr = null; eventDetail = null;

    if (attendeeId) {
      const attendeeResult = await api(`/api/attendees/${encodeURIComponent(attendeeId)}`);
      attendeeDetail = attendeeResult.attendee;
      attendeeQr = await api(`/api/attendees/${encodeURIComponent(attendeeId)}/qr?origin=${encodeURIComponent(window.location.origin)}`);
    }
    if (route === 'points') {
      const pointResult = await api(`/api/points?q=${encodeURIComponent(searchText)}`); points = pointResult.point_entries || [];
    } else points = [];
    if (route === 'wallet') walletStatus = await api('/api/wallet/status');
    if (authRequired) return;
  } catch (error) {
    if (error.status === 401) { authRequired = true; render(); return; }
    routeError = error.message;
  } finally { loading = false; render(); }
}

window.addEventListener('hashchange', () => { route = parseRoute(); searchText = ''; checkinMember = ''; void loadRoute(); });

// The token is checked by the server; this only controls whether to show login.
let authProbe;
try { authProbe = await api('/api/auth/status'); authRequired = Boolean(authProbe.auth_required); }
catch { authRequired = false; }
if (authRequired && !adminToken) { loading = false; render(); } else { await loadRoute(); }
