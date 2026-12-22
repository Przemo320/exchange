import { HOUR, fetchLatestRates, provider } from './rates.js';
import { DEFAULT_THRESHOLD_PCT, DEFAULT_COOLDOWN_MS, evaluateRateAlerts, computeChangesMap } from './alerts.js';
import { TRACKED_CURRENCIES } from './currencies.js';
import { sendCurrencyAlertPush } from './fcm.js';

function number(raw, fallback, min) {
  const value = Number(raw);
  return raw !== '' && Number.isFinite(value) && value >= min ? value : fallback;
}

export function createSyncController({
  store, env = process.env, fetchImpl = fetch, now = Date.now,
  sendPush = alert => sendCurrencyAlertPush(alert, env),
}) {
  const thresholdPct = number(env.ALERT_THRESHOLD_PCT, DEFAULT_THRESHOLD_PCT, 0.0001);
  const cooldownMs = number(env.ALERT_COOLDOWN_MS, DEFAULT_COOLDOWN_MS, 0);
  let inFlight, nextFetchAt = 0, lastAttemptAt = 0, snapshot = null, changes;
  let loaded = false, reloadAt = 0, reading;
  let storageIssue = false;

  async function remember(snap) {
    const baseline = snap && await store.getBaselineSnapshot(snap.fetchedAt - 24 * HOUR, snap.source);
    changes = computeChangesMap(snap?.rates, baseline?.rates);
    snapshot = snap;
    loaded = true;
    return baseline;
  }

  async function loadState() {
    if (reading) return reading;
    reading = (async () => {
      const [saved, attempt] = await Promise.all([store.getLatestSnapshot(), store.lastAttempt()]);
      await remember(saved?.source === provider ? saved : null);
      // Also honour the last successful fetch from pre-v2 databases on upgrade.
      lastAttemptAt = attempt || saved?.fetchedAt || 0;
      nextFetchAt = lastAttemptAt ? lastAttemptAt + HOUR : 0;
      storageIssue = false;
      // A different worker may have reserved the update and still be fetching.
      reloadAt = lastAttemptAt > (saved?.fetchedAt || 0) && now() - lastAttemptAt < 30_000
        ? now() + 2_000 : nextFetchAt;
    })().finally(() => { reading = null; });
    return reading;
  }

  async function run() {
    await loadState();
    const stamp = now();
    if (!env.EXCHANGERATES_API_KEY?.trim()) {
      throw new Error('Ustaw EXCHANGERATES_API_KEY w konfiguracji serwera.');
    }
    if (stamp < nextFetchAt || !(await store.claimAttempt(stamp, HOUR))) {
      if (stamp >= nextFetchAt) await loadState();
      return { skipped: true, snapshot, alerts: [] };
    }
    // Reserve BEFORE network I/O. Restart, bad payload and HTTP 429 keep the same deadline.
    lastAttemptAt = stamp;
    nextFetchAt = stamp + HOUR;
    reloadAt = nextFetchAt;
    const fresh = await fetchLatestRates({ env, fetchImpl, now });
    if (snapshot?.source === fresh.source && (fresh.effectiveDate < snapshot.effectiveDate ||
        (fresh.sourceAt && snapshot.sourceAt && fresh.sourceAt < snapshot.sourceAt))) {
      throw new Error('Dostawca zwrócił starszą tabelę.');
    }
    const changed = !snapshot || snapshot.source !== fresh.source ||
      TRACKED_CURRENCIES.some(code => snapshot.rates[code] !== fresh.rates[code]);
    await store.saveSnapshot(fresh);
    const baseline = await remember(fresh);
    const alerts = [];
    // Alert delivery and cleanup must never cause another provider request.
    try {
      if (changed && baseline && !fresh.meta.delayed && !baseline.meta?.delayed) {
        const triggered = evaluateRateAlerts({
          currentRates: fresh.rates, baselineRates: baseline.rates,
          lastAlertByKey: await store.getLastAlertTimestamps(),
          now: fresh.fetchedAt, thresholdPct, cooldownMs, base: 'PLN',
        });
        for (const alert of triggered) {
          let pushed = false;
          try { pushed = await sendPush(alert); } catch { console.warn('Błąd wysyłki alertu', alert.code); }
          await store.saveAlert(alert, pushed);
          alerts.push({ ...alert, pushed });
        }
      }
      await store.prune(
        fresh.fetchedAt - 45 * 24 * HOUR,
        fresh.fetchedAt - 30 * 24 * HOUR,
        fresh.fetchedAt - 400 * 24 * HOUR,
      );
    } catch (e) { console.error('Błąd obsługi alertów lub retencji', e.code || e.name); }
    return { skipped: false, snapshot, alerts };
  }

  function syncNow() {
    if (!inFlight) inFlight = run().finally(() => { inFlight = null; });
    return inFlight;
  }

  async function read() {
    if (inFlight && !snapshot) await inFlight.catch(() => {});
    if (!inFlight && (!loaded || now() >= reloadAt)) {
      try { await loadState(); }
      catch (err) {
        if (!snapshot) throw err;
        storageIssue = true;
        reloadAt = now() + 30_000;
      }
    }
    const latest = snapshot;
    const failed = lastAttemptAt > (latest?.fetchedAt || 0);
    const dailyDates = latest?.meta?.dailyDates ?? {};
    const dailyCodes = Object.keys(dailyDates);
    const stale = !latest || !!latest.meta?.delayed || storageIssue || failed || now() - latest.fetchedAt > HOUR + 300_000 ||
      now() - (latest.sourceAt || Date.parse(latest.effectiveDate)) > 96 * HOUR;
    const status = {
      ok: !!latest && !stale, stale, updating: !!inFlight,
      source: latest?.source ?? null, provider, dailyDates, delayed: !!latest?.meta?.delayed,
      effectiveDate: latest?.effectiveDate ?? null, sourceAt: latest?.sourceAt ?? null,
      lastFetchedAt: latest?.fetchedAt ?? null, lastAttemptAt: lastAttemptAt || null,
      nextFetchAt: nextFetchAt || null, fetchIntervalMs: HOUR,
      currencyCount: latest ? Object.keys(latest.rates).length : 0,
      alertThresholdPct: thresholdPct,
    };
    return {
      status,
      data: latest && {
        ...status, base: 'PLN', fetchedAt: latest.fetchedAt,
        attribution: { label: provider + (dailyCodes.length ? ' · dzienne ' + dailyCodes.join(', ') : ''), url: 'https://exchangerates.dev/' },
        rates: TRACKED_CURRENCIES.filter(code => latest.rates[code] > 0).map(code =>
          ({ code, mid: latest.rates[code], dailyDate: dailyDates[code] ?? null, change24hPct: changes[code] ?? null })),
      },
    };
  }

  return { syncNow, read, getThresholdPct: () => thresholdPct,
    getNextFetchAt: () => nextFetchAt, settled: () => inFlight?.catch(() => {}) };
}

// Recalculate the remaining wait after every wake-up, including skipped updates.
export function startScheduler(sync) {
  let timer, stopped = false;
  async function tick() {
    try {
      const result = await sync.syncNow();
      if (!result.skipped) console.log('Zapisano kursy', result.snapshot.source, result.snapshot.effectiveDate);
    } catch (e) {
      console.warn('Nie udało się zaktualizować kursów.', e.code || e.message);
    } finally {
      if (!stopped) {
        // A DB error before a reservation may be retried. The persisted lock still applies.
        const wait = sync.getNextFetchAt() - Date.now();
        timer = setTimeout(tick, wait > 0 ? Math.min(wait, HOUR) : 60_000);
        timer.unref();
      }
    }
  }
  void tick();
  return () => { stopped = true; clearTimeout(timer); };
}
