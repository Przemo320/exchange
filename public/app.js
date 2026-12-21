'use strict';

const byId = (id) => document.getElementById(id);

function fmtRate(v) {
  if (!Number.isFinite(v) || v <= 0) return '-.----';
  if (v >= 1000) return v.toFixed(2);
  return v.toFixed(4);
}

function fmtPct(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(2)}%`;
}

function fmtTime(ms) {
  if (!ms) return '—';
  return new Date(Number(ms)).toLocaleString('pl-PL', {
    hour: '2-digit',
    minute: '2-digit',
    day: '2-digit',
    month: '2-digit',
  });
}

async function loadDashboard() {
  try {
    const [healthRes, ratesRes, alertsRes] = await Promise.all([
      fetch('/health', { cache: 'no-store' }),
      fetch('/api/rates', { cache: 'no-store' }),
      fetch('/api/alerts?limit=20', { cache: 'no-store' }),
    ]);

    const health = await healthRes.json();
    byId('serverStatus').textContent = health.ok ? 'Online' : 'Offline';
    byId('sourceVal').textContent = health.source || '—';
    byId('countVal').textContent = String(health.currencyCount ?? 0);
    byId('thresholdVal').textContent = `±${Number(health.alertThresholdPct || 1).toFixed(1)}%`;
    byId('fcmVal').textContent = health.fcmEnabled ? 'Aktywny' : 'Polling';
    byId('nextSyncVal').textContent = health.nextFetchAt
      ? `Następne pobranie: ${fmtTime(health.nextFetchAt)}`
      : '';

    if (ratesRes.ok) {
      const ratesData = await ratesRes.json();
      byId('dateVal').textContent = `Tabela: ${ratesData.effectiveDate || '—'}`;
      const body = byId('ratesBody');
      body.replaceChildren();
      for (const item of ratesData.rates || []) {
        if (item.code === 'PLN') continue;
        const tr = document.createElement('tr');
        const tdCode = document.createElement('td');
        tdCode.textContent = item.code;
        tdCode.style.fontWeight = '700';

        const tdMid = document.createElement('td');
        tdMid.className = 'num';
        tdMid.textContent = fmtRate(Number(item.mid));

        const tdChg = document.createElement('td');
        tdChg.className = 'num';
        if (item.change24hPct !== null && item.change24hPct !== undefined) {
          const n = Number(item.change24hPct);
          tdChg.classList.add(n >= 0 ? 'up' : 'down');
        }
        tdChg.textContent = fmtPct(item.change24hPct);

        tr.append(tdCode, tdMid, tdChg);
        body.appendChild(tr);
      }
    }

    if (alertsRes.ok) {
      const alertsData = await alertsRes.json();
      const list = byId('alertsList');
      list.replaceChildren();
      if (!alertsData.alerts?.length) {
        const li = document.createElement('li');
        li.className = 'muted';
        li.textContent = 'Brak wykrytych dużych wahań.';
        list.appendChild(li);
      } else {
        for (const a of alertsData.alerts) {
          const li = document.createElement('li');
          li.className = 'alert-item';
          const left = document.createElement('div');
          const strong = document.createElement('strong');
          strong.textContent = `${a.code} · ${fmtRate(a.currentMid)} ${a.base}`;
          const small = document.createElement('small');
          small.textContent = `poprzednio ${fmtRate(a.previousMid)} · ${fmtTime(a.detectedAt)}`;
          left.append(strong, small);

          const right = document.createElement('span');
          right.className = a.direction === 'up' ? 'up' : 'down';
          right.textContent = `${a.direction === 'up' ? '↑' : '↓'} ${fmtPct(a.changePct)}`;

          li.append(left, right);
          list.appendChild(li);
        }
      }
    }
  } catch {
    byId('serverStatus').textContent = 'Błąd połączenia';
  }
}

loadDashboard();
setInterval(loadDashboard, 60000);
