'use strict';

const $ = id => document.getElementById(id);
const icons = {
  chart: 'M3 4v16h18M6 14l5-5 4 3 6-7m-5 0h5v5',
  shield: 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5z M8.7 11.6l2.2 2.2 4.7-5',
  logout: 'M10 3H4v18h6M9 12h12m-5-5 5 5-5 5',
  bell: 'M5 10a7 7 0 1 1 14 0c0 3 1 5 2 7H3c1-2 2-4 2-7m5 10q2 2.5 4 0',
  refresh: 'M20 11a8 8 0 1 0-2 6M20 4v7h-7',
  server: 'M3 4h18v6H3zM3 14h18v6H3zM6 7h1m-1 10h1',
  user: 'M8 8a4 4 0 1 0 8 0 4 4 0 1 0-8 0M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2',
  lock: 'M6 10V7a6 6 0 1 1 12 0v3 M5 10h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z M12 15v2',
  eye: 'M2 12Q12 -3 22 12 12 27 2 12Z M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  arrowRight: 'M3 12h17M14 5l7 7-7 7',
  chevronRight: 'M9 5l7 7-7 7',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  arrow: 'm6 9 6 6 6-6',
  send: 'M22 2 11 13M22 2l-7 20-4-9-9-4Z',
  list: 'M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  star: 'm12 3 2.85 5.85 6.45.95-4.65 4.55 1.1 6.35L12 17.65 6.25 20.7l1.1-6.35L2.7 9.8l6.45-.95Z',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  close: 'M6 6l12 12M18 6 6 18',
};

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', icons[name]);
  svg.append(path);
  return svg;
}
document.querySelectorAll('[data-icon]').forEach(el => el.append(icon(el.dataset.icon)));

const names = new Intl.DisplayNames('pl', { type: 'currency' });
const priority = ['EUR', 'USD', 'GBP', 'CHF', 'CZK', 'UAH', 'JPY', 'NOK', 'SEK'];
const FALLBACK_CODES = [
  'EUR','USD','GBP','CHF','CZK','UAH','JPY','NOK','SEK',
  'AUD','BRL','CAD','CLP','CNY','DKK','HKD','HUF','IDR','ILS','INR',
  'ISK','KRW','MXN','MYR','NZD','PHP','RON','SGD','THB','TRY','ZAR',
];
const zone = 'Europe/Warsaw';
const dateTime = ms => ms
  ? new Date(ms).toLocaleString('pl-PL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: zone })
  : '—';
const quote = n => !Number.isFinite(n) ? '—'
  : n.toLocaleString('pl-PL', { minimumFractionDigits: 4, maximumFractionDigits: n < 0.01 ? 8 : n < 0.1 ? 6 : 4 });
const pct = n => !Number.isFinite(n) ? '—'
  : n.toLocaleString('pl-PL', { signDisplay: 'exceptZero', minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '%';
const node = (tag, text, cls) => {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
};

let csrfToken = '';
let authMode = 'token';
let ratesMap = {};
let currencyRows = FALLBACK_CODES.map(code => ({ code, name: names.of(code) }));
let selectedCode = 'EUR';
let direction = 'up';
let menuOpen = false;
let focusedIdx = -1;
let favs = new Set();
try {
  const saved = JSON.parse(localStorage.getItem('fx-stars') || '[]');
  if (Array.isArray(saved)) favs = new Set(saved.filter(c => typeof c === 'string'));
} catch {}

function setStatus(id, message, kind = '') {
  const el = $(id);
  el.textContent = message;
  el.className = 'form-status' + (id === 'globalStatus' ? ' global-status' : '') + (kind ? ' ' + kind : '');
}

function updateClock() {
  $('localTime').textContent = new Date().toLocaleTimeString('pl-PL', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: zone,
  });
}
updateClock();
setInterval(updateClock, 15000);

$('revealBtn').onclick = () => {
  const input = $('adminSecret');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  $('revealBtn').setAttribute('aria-pressed', String(show));
  $('revealBtn').setAttribute('aria-label', show ? 'Ukryj hasło' : 'Pokaż hasło');
};

function configureLoginForm(mode, configured) {
  authMode = mode || 'token';
  const showUser = authMode === 'password' || authMode === 'both';
  $('usernameGroup').hidden = !showUser;
  $('adminUsername').required = authMode === 'password';
  if (!configured) {
    $('secretLabel').textContent = 'Hasło / token administratora';
    $('adminSecret').placeholder = 'Nie skonfigurowano na serwerze';
    $('loginHint').textContent = 'Ustaw zmienną ADMIN_TOKEN lub ADMIN_PASSWORD w panelu Render i uruchom serwer ponownie.';
    $('loginBtn').disabled = true;
    return;
  }
  $('loginBtn').disabled = false;
  if (authMode === 'password') {
    $('secretLabel').textContent = 'Hasło administratora';
    $('adminSecret').placeholder = 'Wpisz hasło';
    $('loginHint').textContent = 'Zaloguj się za pomocą ADMIN_USERNAME i ADMIN_PASSWORD.';
  } else if (authMode === 'both') {
    $('secretLabel').textContent = 'Hasło lub ADMIN_TOKEN';
    $('adminSecret').placeholder = 'Wpisz hasło lub token';
    $('loginHint').textContent = 'Możesz podać login i ADMIN_PASSWORD albo sam ADMIN_TOKEN.';
  } else {
    $('secretLabel').textContent = 'Token administratora';
    $('adminSecret').placeholder = 'Wpisz ADMIN_TOKEN';
    $('loginHint').textContent = 'Użyj wartości zmiennej ADMIN_TOKEN ustawionej na Render.';
  }
}

function showLogin(message = '', mode = authMode, configured = true) {
  csrfToken = '';
  closeMenu(false);
  $('sessionNotice').hidden = true;
  $('adminPanel').hidden = true;
  $('logoutBtn').hidden = true;
  $('loginSection').hidden = false;
  $('adminSecret').value = '';
  configureLoginForm(mode, configured);
  setStatus('loginStatus', message, message ? 'error' : '');
}

function showDashboard(username) {
  $('sessionNotice').hidden = true;
  $('loginSection').hidden = true;
  $('adminPanel').hidden = false;
  $('logoutBtn').hidden = false;
  $('adminUser').textContent = username || 'Administrator';
  setStatus('loginStatus', '');
  updatePushPreview();
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && csrfToken) headers['X-CSRF-Token'] = csrfToken;
  const res = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function updatePushPreview() {
  const topic = 'currency_' + selectedCode;
  $('pushFlag').src = '/flags/' + selectedCode + '.png';
  $('pushCodeText').textContent = selectedCode;
  $('pushNameText').textContent = names.of(selectedCode) || selectedCode;
  $('topicPreview').textContent = topic;
  $('previewTopic').textContent = topic;

  const arrow = direction === 'down' ? '↓' : '↑';
  const defaultTitle = `[TEST] ${selectedCode} ${arrow} ${direction === 'down' ? '-1,25%' : '+1,25%'}`;
  const mid = ratesMap[selectedCode];
  const defaultBody = Number.isFinite(mid) && mid > 0
    ? `1 ${selectedCode} = ${mid.toFixed(4)} PLN · Test powiadomienia z panelu administratora`
    : 'Test powiadomienia z panelu administratora';

  $('pushTitle').placeholder = 'Domyślnie: ' + defaultTitle;
  $('pushBody').placeholder = 'Domyślnie: aktualny kurs i podpis testowy';
  $('previewTitle').textContent = $('pushTitle').value.trim() || defaultTitle;
  $('previewBody').textContent = $('pushBody').value.trim() || defaultBody;
}

$('dirUp').onclick = () => {
  direction = 'up';
  $('dirUp').setAttribute('aria-pressed', 'true');
  $('dirDown').setAttribute('aria-pressed', 'false');
  updatePushPreview();
};
$('dirDown').onclick = () => {
  direction = 'down';
  $('dirUp').setAttribute('aria-pressed', 'false');
  $('dirDown').setAttribute('aria-pressed', 'true');
  updatePushPreview();
};
$('pushTitle').oninput = updatePushPreview;
$('pushBody').oninput = updatePushPreview;

/* Fancy currency picker */
function positionMenu() {
  if (!menuOpen || window.matchMedia('(max-width:760px)').matches) return;
  const trigger = $('pushCurrencyBtn');
  const menu = $('currencyMenu');
  const rect = trigger.getBoundingClientRect();
  const margin = 12;
  const width = menu.offsetWidth || 320;
  const left = Math.max(margin, Math.min(window.innerWidth - width - margin, rect.left));
  const spaceBelow = window.innerHeight - rect.bottom - margin;
  const spaceAbove = rect.top - margin;
  const height = Math.min(menu.offsetHeight || 360, window.innerHeight - margin * 2);
  let top = rect.bottom + 8;
  if (spaceBelow < Math.min(height, 260) && spaceAbove > spaceBelow) {
    top = Math.max(margin, rect.top - height - 8);
    menu.style.transformOrigin = 'bottom center';
  } else {
    top = Math.max(margin, Math.min(window.innerHeight - height - margin, top));
    menu.style.transformOrigin = 'top center';
  }
  menu.style.left = Math.round(left) + 'px';
  menu.style.top = Math.round(top) + 'px';
}

function getOptionButtons() {
  return [...$('currencyOptions').querySelectorAll('.menu-option')];
}

function setFocused(idx, shouldScroll = true) {
  const buttons = getOptionButtons();
  buttons.forEach((b, i) => b.classList.toggle('is-focused', i === idx));
  focusedIdx = idx;
  if (shouldScroll && idx >= 0 && buttons[idx]) buttons[idx].scrollIntoView({ block: 'nearest' });
}

function renderOptions() {
  const q = $('currencySearch').value.toLocaleLowerCase('pl').trim();
  const list = $('currencyOptions');
  list.replaceChildren();
  const filtered = currencyRows
    .filter(r => (r.code + ' ' + r.name).toLocaleLowerCase('pl').includes(q))
    .sort((a, b) => Number(favs.has(b.code)) - Number(favs.has(a.code)));

  $('currencyNoMatch').hidden = filtered.length > 0;
  if (!filtered.length) { focusedIdx = -1; return; }

  const favItems = filtered.filter(r => favs.has(r.code));
  const rest = filtered.filter(r => !favs.has(r.code));
  const append = (r) => {
    const btn = node('button', undefined, 'menu-option');
    btn.type = 'button';
    btn.setAttribute('role', 'option');
    const isSel = r.code === selectedCode;
    btn.setAttribute('aria-selected', String(isSel));
    const img = node('img'); img.alt = ''; img.src = '/flags/' + r.code + '.png';
    const copy = node('span', undefined, 'opt-copy');
    copy.append(node('span', r.code, 'opt-code'), node('span', r.name, 'opt-name'));
    const iconsWrap = node('span', undefined, 'opt-icons');
    if (favs.has(r.code)) {
      const s = node('i', undefined, 'opt-star'); s.append(icon('star')); iconsWrap.append(s);
    }
    if (isSel) {
      const c = node('i', undefined, 'opt-check'); c.append(icon('check')); iconsWrap.append(c);
    }
    btn.append(img, copy, iconsWrap);
    btn.onclick = () => {
      selectedCode = r.code;
      closeMenu();
      updatePushPreview();
    };
    list.append(btn);
  };
  if (favItems.length) {
    list.append(node('div', 'Ulubione', 'menu-group-label fav-label'));
    favItems.forEach(append);
    if (rest.length) list.append(node('div', 'Pozostałe waluty', 'menu-group-label'));
  }
  rest.forEach(append);

  const buttons = getOptionButtons();
  const sel = buttons.findIndex(b => b.getAttribute('aria-selected') === 'true');
  setFocused(sel >= 0 ? sel : 0, Boolean(q));
  if (!q) list.scrollTop = 0;
  positionMenu();
}

function openMenu() {
  if (menuOpen) return closeMenu();
  menuOpen = true;
  $('pushCurrencyBtn').setAttribute('aria-expanded', 'true');
  $('currencySearch').value = '';
  $('currencyBackdrop').hidden = false;
  $('currencyMenu').hidden = false;
  renderOptions();
  if (!window.matchMedia('(max-width:760px)').matches) {
    $('currencySearch').focus({ preventScroll: true });
  }
}

function closeMenu(restoreFocus = true) {
  if (!menuOpen) return;
  menuOpen = false;
  focusedIdx = -1;
  $('pushCurrencyBtn').setAttribute('aria-expanded', 'false');
  $('currencyBackdrop').hidden = true;
  $('currencyMenu').hidden = true;
  if (restoreFocus) $('pushCurrencyBtn').focus({ preventScroll: true });
}

$('pushCurrencyBtn').onclick = openMenu;
$('currencyBackdrop').onclick = () => closeMenu();
$('currencyMenuClose').onclick = () => closeMenu();
$('currencySearch').oninput = renderOptions;
$('currencyMenu').addEventListener('keydown', e => {
  const buttons = getOptionButtons();
  if (e.key === 'Escape') { e.preventDefault(); closeMenu(); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); if (buttons.length) setFocused((focusedIdx + 1) % buttons.length); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); if (buttons.length) setFocused((focusedIdx - 1 + buttons.length) % buttons.length); }
  else if (e.key === 'Enter' && focusedIdx >= 0 && buttons[focusedIdx]) { e.preventDefault(); buttons[focusedIdx].click(); }
});
window.addEventListener('resize', () => { if (menuOpen) positionMenu(); });
window.addEventListener('scroll', e => {
  if (menuOpen && !$('currencyMenu').contains(e.target) && !window.matchMedia('(max-width:760px)').matches) {
    closeMenu(false);
  }
}, true);

function renderOverview(data) {
  const { status, fcm, stats, rates, alerts } = data;
  ratesMap = {};
  for (const r of rates || []) ratesMap[r.code] = r.mid;
  if (rates?.length) {
    const rank = code => priority.includes(code) ? priority.indexOf(code) : 100;
    currencyRows = rates
      .filter(r => r.code !== 'PLN')
      .map(r => ({ code: r.code, name: names.of(r.code) || r.code }))
      .sort((a, b) => rank(a.code) - rank(b.code) || a.code.localeCompare(b.code));
  }
  updatePushPreview();

  $('fcmBadge').classList.toggle('is-off', !status.ok);
  $('statDb').textContent = status.database === 'postgresql' ? 'PostgreSQL' : 'SQLite';
  $('statSnaps').textContent = 'Snapshotów: ' + (stats?.snapshotCount ?? 0);

  if (fcm?.ready) {
    $('statFcm').textContent = 'Gotowy';
    $('statFcm').className = 'ok';
    $('statProject').textContent = fcm.projectId || 'Połączono';
  } else if (fcm?.configured && fcm?.error) {
    $('statFcm').textContent = 'Błąd';
    $('statFcm').className = 'err';
    $('statProject').textContent = fcm.error;
  } else if (fcm?.configured) {
    $('statFcm').textContent = 'Skonfigurowano';
    $('statFcm').className = 'warn';
    $('statProject').textContent = fcm.projectId || 'Oczekuje na inicjalizację';
  } else {
    $('statFcm').textContent = 'Wyłączony';
    $('statFcm').className = 'warn';
    $('statProject').textContent = 'Brak klucza w Render';
  }

  $('statAlerts').textContent = String(stats?.alertCount ?? 0);
  $('statPushed').textContent = 'Wysłanych FCM: ' + (stats?.pushedAlertCount ?? 0);
  $('statThreshold').textContent = '±' + status.alertThresholdPct + '%';
  $('statCurrencies').textContent = 'Waluty: ' + (status.currencyCount ?? 0);

  const diag = $('diagList');
  diag.replaceChildren();
  const rows = [
    ['Status tabeli', status.stale ? 'Archiwum / opóźniona' : 'Online', status.stale ? 'warn' : 'ok'],
    ['Dostawca', status.provider || '—', ''],
    ['Źródło zapisu', status.source || '—', ''],
    ['Notowanie', status.sourceAt ? dateTime(status.sourceAt) : (status.effectiveDate || '—'), ''],
    ['Ostatnie pobranie', dateTime(status.lastFetchedAt), ''],
    ['Ostatnia próba', dateTime(status.lastAttemptAt), ''],
    ['Następna próba', dateTime(status.nextFetchAt), ''],
    ['Kursy dzienne', Object.keys(status.dailyDates || {}).join(', ') || 'Brak (pełne live)', ''],
    ['Projekt Firebase', fcm?.projectId || '—', ''],
    ['Stan FCM', fcm?.error ? fcm.error : (fcm?.ready ? 'Połączono i gotowy do wysyłki' : (fcm?.configured ? 'Skonfigurowano' : 'Wyłączony')), fcm?.error ? 'err' : (fcm?.ready ? 'ok' : 'warn')],
  ];
  for (const [k, v, cls] of rows) {
    const div = node('div');
    const dd = node('dd', v, cls);
    div.append(node('dt', k), dd);
    diag.append(div);
  }

  const tbody = $('alertsBody');
  tbody.replaceChildren();
  const list = alerts || [];
  $('alertsCount').textContent = String(list.length);
  $('alertsEmpty').hidden = list.length > 0;
  for (const a of list) {
    const tr = node('tr');
    const curTd = node('td');
    const cur = node('div', undefined, 'cur-cell');
    const img = node('img'); img.alt = ''; img.src = '/flags/' + a.code + '.png';
    cur.append(img, node('span', a.code));
    curTd.append(cur);

    const deltaTd = node('td');
    const arrow = a.direction === 'down' ? '↓ ' : '↑ ';
    deltaTd.append(node('span', arrow + pct(a.changePct), 'pill ' + (a.direction === 'down' ? 'down' : 'up')));

    const fcmTd = node('td');
    fcmTd.append(node('span', a.pushed ? 'Wysłano' : 'Nie wysłano', 'pill ' + (a.pushed ? 'up' : 'warn')));

    tr.append(
      curTd,
      deltaTd,
      node('td', quote(a.currentMid) + ' ' + a.base),
      node('td', quote(a.previousMid) + ' ' + a.base),
      node('td', dateTime(a.detectedAt)),
      fcmTd,
    );
    tbody.append(tr);
  }
}

async function loadOverview() {
  setStatus('globalStatus', '');
  const { ok, status, data } = await api('/api/admin/overview');
  if (status === 401) {
    showLogin('Sesja wygasła. Zaloguj się ponownie.');
    return;
  }
  if (!ok) {
    setStatus('globalStatus', data.error || 'Nie udało się odczytać stanu serwera.', 'error');
    return;
  }
  renderOverview(data);
}

$('loginForm').onsubmit = async e => {
  e.preventDefault();
  $('loginBtn').disabled = true;
  setStatus('loginStatus', 'Logowanie…', 'warn');
  try {
    const { ok, data } = await api('/api/admin/login', {
      method: 'POST',
      body: {
        username: $('adminUsername').value.trim(),
        password: $('adminSecret').value,
      },
    });
    if (!ok) {
      setStatus('loginStatus', data.error || 'Logowanie nie powiodło się.', 'error');
      return;
    }
    csrfToken = data.csrfToken || '';
    showDashboard(data.username);
    await loadOverview();
  } catch {
    setStatus('loginStatus', 'Błąd połączenia z serwerem.', 'error');
  } finally {
    $('loginBtn').disabled = false;
  }
};

$('logoutBtn').onclick = async () => {
  await api('/api/admin/logout', { method: 'POST', body: {} }).catch(() => {});
  showLogin('Wylogowano z panelu administratora.');
};

$('pushForm').onsubmit = async e => {
  e.preventDefault();
  $('sendPushBtn').disabled = true;
  setStatus('pushStatus', 'Wysyłanie testowego powiadomienia…', 'warn');
  try {
    const { ok, status, data } = await api('/api/admin/test-push', {
      method: 'POST',
      body: {
        code: selectedCode,
        direction,
        title: $('pushTitle').value.trim(),
        body: $('pushBody').value.trim(),
      },
    });
    if (status === 401) {
      showLogin('Sesja wygasła. Zaloguj się ponownie.');
      return;
    }
    if (!ok) {
      setStatus('pushStatus', `Błąd (${data.code || status}): ${data.error || 'Nie udało się wysłać.'}`, 'error');
      return;
    }
    setStatus('pushStatus', `Wysłano na temat ${data.topic} · ID: ${data.messageId}`);
  } catch {
    setStatus('pushStatus', 'Błąd połączenia z serwerem.', 'error');
  } finally {
    $('sendPushBtn').disabled = false;
  }
};

$('syncBtn').onclick = async () => {
  $('syncBtn').disabled = true;
  setStatus('syncStatus', 'Sprawdzanie terminu synchronizacji…', 'warn');
  try {
    const { ok, status, data } = await api('/api/admin/fetch', { method: 'POST', body: {} });
    if (status === 401) {
      showLogin('Sesja wygasła. Zaloguj się ponownie.');
      return;
    }
    if (!ok) {
      setStatus('syncStatus', data.error || 'Synchronizacja nie powiodła się. Kolejna próba: ' + dateTime(data.nextFetchAt), 'error');
      return;
    }
    if (data.skipped) {
      setStatus('syncStatus', 'Pominięto — blokada 1 h jest aktywna. Następna próba: ' + dateTime(data.nextFetchAt), 'warn');
    } else {
      setStatus('syncStatus', `Zapisano nową tabelę. Wykryto alertów: ${data.alertsTriggered ?? 0}.`);
    }
    await loadOverview();
  } catch {
    setStatus('syncStatus', 'Błąd połączenia z serwerem.', 'error');
  } finally {
    $('syncBtn').disabled = false;
  }
};

$('reloadBtn').onclick = loadOverview;

(async () => {
  try {
    const { ok, data } = await api('/api/admin/session');
    if (ok && data.csrfToken) {
      csrfToken = data.csrfToken;
      showDashboard(data.username);
      await loadOverview();
    } else {
      showLogin('', data.mode, data.configured !== false);
    }
  } catch {
    showLogin('Nie udało się połączyć z serwerem.', 'token', true);
  }
})();
