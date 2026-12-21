import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

import { evaluateRateAlerts } from '../src/alerts.js';
import { fetchLatestRates, invertRatesToPlnMid } from '../src/rates.js';
import { createStore } from '../src/store.js';
import { createServer, createSyncController } from '../src/server.js';

test('invertRatesToPlnMid inverts foreign-per-PLN values and keeps PLN=1', () => {
  const inverted = invertRatesToPlnMid({
    EUR: 0.25,
    USD: 0.2,
    UNKNOWN: 99,
  });
  assert.equal(inverted.PLN, 1.0);
  assert.equal(inverted.EUR, 4.0);
  assert.equal(inverted.USD, 5.0);
  assert.equal(inverted.UNKNOWN, undefined);
});

test('fetchLatestRates uses open.er-api.com and falls back to Frankfurter on error', async () => {
  const mockPrimary = async () =>
    new Response(
      JSON.stringify({
        result: 'success',
        time_last_update_unix: 1797890000,
        rates: {
          EUR: 0.25, USD: 0.25, GBP: 0.2, CHF: 0.22, JPY: 40,
          CAD: 0.35, AUD: 0.4, CZK: 6, SEK: 2.5, NOK: 2.7, UAH: 10,
        },
      }),
      { status: 200 },
    );
  const res1 = await fetchLatestRates({ fetchImpl: mockPrimary });
  assert.equal(res1.source, 'open.er-api.com');
  assert.equal(res1.rates.EUR, 4.0);
  assert.equal(res1.rates.UAH, 0.1);

  const mockFallback = async (url) => {
    if (String(url).includes('open.er-api.com')) {
      return new Response('rate limit', { status: 429 });
    }
    return new Response(
      JSON.stringify({
        date: '2026-12-21',
        rates: {
          EUR: 0.24, USD: 0.26, GBP: 0.2, CHF: 0.22, JPY: 40,
          CAD: 0.35, AUD: 0.4, CZK: 6, SEK: 2.5, NOK: 2.7,
        },
      }),
      { status: 200 },
    );
  };
  const res2 = await fetchLatestRates({
    fetchImpl: mockFallback,
    previousRates: res1.rates,
  });
  assert.equal(res2.source, 'api.frankfurter.dev');
  assert.equal(res2.effectiveDate, '2026-12-21');
  assert.ok(res2.rates.UAH === 0.1, 'missing currency preserved from previousRates');
});

test('evaluateRateAlerts triggers rises/drops, skips PLN, and respects cooldown', () => {
  const now = 10_000_000;
  const baseline = { PLN: 1.0, EUR: 4.0, USD: 3.5, GBP: 5.0, CHF: 4.5 };
  const current = { PLN: 1.0, EUR: 4.1, USD: 3.4, GBP: 5.02, CHF: 4.6 };

  const last = new Map([['CHF_up', now - 1000]]);
  const alerts = evaluateRateAlerts({
    currentRates: current,
    baselineRates: baseline,
    lastAlertByKey: last,
    now,
    thresholdPct: 1.5,
    cooldownMs: 3600_000,
  });

  const codes = alerts.map((a) => `${a.code}:${a.direction}`);
  assert.deepEqual(codes.sort(), ['EUR:up', 'USD:down']);
  assert.equal(alerts.find((a) => a.code === 'EUR').changePct, 2.5);
});

test('hourly sync, REST endpoints, history cross-rates, alerts filtering, and admin auth', async (t) => {
  const store = await createStore({ SQLITE_PATH: ':memory:' });
  t.after(() => store.close());

  const pushed = [];
  let callCount = 0;
  const mockFetch = async () => {
    callCount++;
    const eurPerPln = callCount === 1 ? 0.25 : 0.24; // 4.00 -> 4.1667 (+4.17%)
    const usdPerPln = callCount === 1 ? 0.25 : 0.26; // 4.00 -> 3.8462 (-3.85%)
    return new Response(
      JSON.stringify({
        result: 'success',
        time_last_update_unix: Math.floor(Date.now() / 1000),
        rates: {
          EUR: eurPerPln, USD: usdPerPln, GBP: 0.2, CHF: 0.22, JPY: 40,
          CAD: 0.35, AUD: 0.4, CZK: 6, SEK: 2.5, NOK: 2.7,
        },
      }),
      { status: 200 },
    );
  };

  // Seed baseline snapshot from 24h ago.
  const sync = createSyncController({
    store,
    env: {
      FETCH_INTERVAL_MS: '3600000',
      ALERT_THRESHOLD_PCT: '1.0',
      ALERT_COOLDOWN_MS: '21600000',
      ADMIN_TOKEN: 'secret-token-123',
    },
    fetchImpl: mockFetch,
    sendPush: async (alert) => {
      pushed.push(alert.code);
      return true;
    },
  });

  // First sync stores initial snapshot.
  const first = await sync.syncNow();
  assert.equal(first.skipped, false);
  assert.equal(callCount, 1);

  // Calling syncNow again within 1h MUST skip upstream fetch.
  const skipped = await sync.syncNow();
  assert.equal(skipped.skipped, true);
  assert.equal(callCount, 1);

  const server = createServer({
    store,
    sync,
    env: { ADMIN_TOKEN: 'secret-token-123' },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  assert.equal(await (await fetch(`${base}/ping`)).text(), 'OK');
  assert.equal((await (await fetch(`${base}/health`)).json()).ok, true);
  assert.equal((await fetch(`${base}/`)).status, 200);

  // Unauthorized manual fetch must return 401.
  assert.equal((await fetch(`${base}/api/admin/fetch`, { method: 'POST' })).status, 401);

  // Authorized manual fetch triggers second snapshot & detects EUR/USD alerts.
  const adminRes = await fetch(`${base}/api/admin/fetch`, {
    method: 'POST',
    headers: { Authorization: 'Bearer secret-token-123' },
  });
  assert.equal(adminRes.status, 200);
  const adminJson = await adminRes.json();
  assert.equal(adminJson.alertsTriggered, 2);
  assert.deepEqual(pushed.sort(), ['EUR', 'USD']);

  // /api/rates returns inverted mid + 24h changes.
  const ratesJson = await (await fetch(`${base}/api/rates`)).json();
  assert.equal(ratesJson.base, 'PLN');
  const eur = ratesJson.rates.find((r) => r.code === 'EUR');
  assert.ok(Math.abs(eur.mid - 4.16666667) < 0.0001);
  assert.ok(eur.change24hPct > 4.0);

  // /api/alerts filters by favorite currency codes.
  const alertsEur = await (await fetch(`${base}/api/alerts?codes=EUR`)).json();
  assert.equal(alertsEur.alerts.length, 1);
  assert.equal(alertsEur.alerts[0].code, 'EUR');

  // /api/history computes cross rate.
  const hist = await (await fetch(`${base}/api/history/EUR?base=USD&days=14`)).json();
  assert.equal(hist.code, 'EUR');
  assert.equal(hist.base, 'USD');
  assert.equal(hist.points.length, 1);
  assert.ok(hist.points[0].mid > 1.0);
});
