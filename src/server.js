import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

import { TRACKED_CURRENCIES, TRACKED_SET } from './currencies.js';
import { ATTRIBUTION, fetchFrankfurterBackfill, fetchLatestRates } from './rates.js';
import {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_THRESHOLD_PCT,
  computeChangesMap,
  evaluateRateAlerts,
} from './alerts.js';
import { initFcm, isFcmConfigured, sendCurrencyAlertPush } from './fcm.js';
import { createStore } from './store.js';

const DEFAULT_FETCH_INTERVAL_MS = 3600 * 1000; // 1 hour
const BASELINE_WINDOW_MS = 20 * 3600 * 1000;   // ~24h comparison baseline
const SNAPSHOT_RETENTION_MS = 45 * 86400000;
const ALERT_RETENTION_MS = 30 * 86400000;

const STATIC_FILES = new Map([
  ['/', 'text/html; charset=utf-8'],
  ['/style.css', 'text/css; charset=utf-8'],
  ['/app.js', 'text/javascript; charset=utf-8'],
]);

function safeBearerEquals(authHeader, secret) {
  if (!secret || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(authHeader.slice(7));
  const expected = Buffer.from(secret);
  if (supplied.length !== expected.length) return false;
  return timingSafeEqual(supplied, expected);
}

async function serveStatic(req, res, pathname) {
  if (!['GET', 'HEAD'].includes(req.method)) return false;
  const contentType = STATIC_FILES.get(pathname);
  if (!contentType) return false;
  let file;
  try {
    const rel = pathname === '/' ? '/index.html' : pathname;
    file = await open(new URL(`../public${rel}`, import.meta.url));
    const { size } = await file.stat();
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
    });
    if (req.method === 'HEAD') res.end();
    else await pipeline(file.createReadStream(), res);
    return true;
  } catch (err) {
    if (res.headersSent) res.destroy();
    else if (err.code === 'ENOENT') {
      res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
    } else throw err;
    return true;
  } finally {
    await file?.close();
  }
}

export function createSyncController({
  store,
  env = process.env,
  fetchImpl = fetch,
  sendPush = (alert) => sendCurrencyAlertPush(alert, env),
}) {
  const fetchIntervalMs = Math.max(60000, Number(env.FETCH_INTERVAL_MS || DEFAULT_FETCH_INTERVAL_MS));
  const thresholdPct = Number(env.ALERT_THRESHOLD_PCT || DEFAULT_THRESHOLD_PCT);
  const cooldownMs = Number(env.ALERT_COOLDOWN_MS ?? DEFAULT_COOLDOWN_MS);
  let activeSync = null;
  let nextFetchAt = 0;

  async function syncNow({ force = false } = {}) {
    if (activeSync) return activeSync;
    activeSync = (async () => {
      const now = Date.now();
      const latest = await store.getLatestSnapshot();
      if (!force && latest && now - latest.fetchedAt < fetchIntervalMs) {
        nextFetchAt = latest.fetchedAt + fetchIntervalMs;
        return { skipped: true, snapshot: latest, alerts: [] };
      }

      const fresh = await fetchLatestRates({
        fetchImpl,
        previousRates: latest?.rates || null,
      });

      const baseline = await store.getBaselineSnapshot(
        fresh.fetchedAt - BASELINE_WINDOW_MS,
        fresh.fetchedAt,
      );

      await store.saveSnapshot(fresh);
      nextFetchAt = fresh.fetchedAt + fetchIntervalMs;

      const lastAlertByKey = await store.getLastAlertTimestamps();
      const triggered = evaluateRateAlerts({
        currentRates: fresh.rates,
        baselineRates: baseline?.rates || null,
        lastAlertByKey,
        now: fresh.fetchedAt,
        thresholdPct,
        cooldownMs,
        base: 'PLN',
      });

      const savedAlerts = [];
      for (const alert of triggered) {
        let pushed = false;
        try {
          pushed = await sendPush(alert);
        } catch (err) {
          console.error(`Push error (${alert.code}):`, err.message);
        }
        await store.saveAlert(alert, pushed);
        savedAlerts.push({ ...alert, pushed });
      }

      await store.prune(
        fresh.fetchedAt - SNAPSHOT_RETENTION_MS,
        fresh.fetchedAt - ALERT_RETENTION_MS,
      );

      return { skipped: false, snapshot: fresh, alerts: savedAlerts };
    })().finally(() => {
      activeSync = null;
    });
    return activeSync;
  }

  async function backfillIfEmpty() {
    try {
      const count = await store.getSnapshotCount();
      if (count >= 2) return 0;
      const points = await fetchFrankfurterBackfill({ days: 20, fetchImpl });
      for (const snap of points) {
        await store.saveSnapshot(snap);
      }
      return points.length;
    } catch (err) {
      console.warn('Backfill skipped:', err.message);
      return 0;
    }
  }

  return {
    syncNow,
    backfillIfEmpty,
    getFetchIntervalMs: () => fetchIntervalMs,
    getThresholdPct: () => thresholdPct,
    getNextFetchAt: () => nextFetchAt,
  };
}

export function createServer({
  store,
  sync,
  env = process.env,
}) {
  const sendJson = (res, status, payload, { cors = true, cacheControl = 'no-store' } = {}) => {
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      ...(cors
        ? {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          }
        : {}),
    };
    res.writeHead(status, headers);
    res.end(JSON.stringify(payload));
  };

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const path = url.pathname;

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        });
        return res.end();
      }

      if (req.method === 'GET' && path === '/ping') {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        return res.end('OK');
      }

      if (await serveStatic(req, res, path)) return;

      if (req.method === 'GET' && path === '/health') {
        const latest = await store.getLatestSnapshot();
        return sendJson(res, 200, {
          ok: true,
          name: 'Exchange Rates Server',
          source: latest?.source || null,
          effectiveDate: latest?.effectiveDate || null,
          lastFetchedAt: latest?.fetchedAt || null,
          nextFetchAt: sync.getNextFetchAt() || null,
          fetchIntervalMs: sync.getFetchIntervalMs(),
          currencyCount: latest ? Object.keys(latest.rates).length : 0,
          alertThresholdPct: sync.getThresholdPct(),
          fcmEnabled: isFcmConfigured(env),
        });
      }

      if (req.method === 'GET' && path === '/api/rates') {
        const latest = await store.getLatestSnapshot();
        if (!latest) {
          return sendJson(res, 503, { error: 'Rates are not available yet. Try again shortly.' });
        }
        const baseline = await store.getBaselineSnapshot(
          latest.fetchedAt - BASELINE_WINDOW_MS,
          latest.fetchedAt,
        );
        const changes = computeChangesMap(latest.rates, baseline?.rates || null);
        const rates = TRACKED_CURRENCIES
          .filter((code) => latest.rates[code] > 0)
          .map((code) => ({
            code,
            mid: latest.rates[code],
            change24hPct: changes[code],
          }));

        return sendJson(
          res,
          200,
          {
            base: 'PLN',
            source: latest.source,
            effectiveDate: latest.effectiveDate,
            fetchedAt: latest.fetchedAt,
            nextFetchAt: sync.getNextFetchAt() || latest.fetchedAt + sync.getFetchIntervalMs(),
            fetchIntervalMs: sync.getFetchIntervalMs(),
            alertThresholdPct: sync.getThresholdPct(),
            attribution: ATTRIBUTION,
            rates,
          },
          { cacheControl: 'public, max-age=300' },
        );
      }

      const historyMatch = /^\/api\/history\/([A-Za-z]{3})$/.exec(path);
      if (req.method === 'GET' && historyMatch) {
        const code = historyMatch[1].toUpperCase();
        const base = (url.searchParams.get('base') || 'PLN').toUpperCase();
        const days = Math.max(1, Math.min(90, Number(url.searchParams.get('days')) || 14));
        if (!TRACKED_SET.has(code) || !TRACKED_SET.has(base)) {
          return sendJson(res, 400, { error: 'Unsupported currency code.' });
        }
        if (code === base) {
          return sendJson(res, 200, { code, base, points: [] });
        }
        const points = await store.getHistorySeries(code, base, days);
        return sendJson(
          res,
          200,
          { code, base, points },
          { cacheControl: 'public, max-age=300' },
        );
      }

      if (req.method === 'GET' && path === '/api/alerts') {
        const codesParam = (url.searchParams.get('codes') || '').trim();
        const codes = codesParam
          ? [...new Set(
              codesParam
                .split(',')
                .map((c) => c.trim().toUpperCase())
                .filter((c) => TRACKED_SET.has(c)),
            )]
          : null;
        if (codesParam && (!codes || codes.length === 0)) {
          return sendJson(res, 200, {
            thresholdPct: sync.getThresholdPct(),
            alerts: [],
          });
        }
        const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 50));
        const alerts = await store.getAlerts({ codes, since, limit });
        return sendJson(res, 200, {
          thresholdPct: sync.getThresholdPct(),
          alerts,
        });
      }

      if (req.method === 'POST' && path === '/api/admin/fetch') {
        const adminToken = (env.ADMIN_TOKEN || '').trim();
        if (!adminToken) {
          return sendJson(res, 403, { error: 'ADMIN_TOKEN is not configured on this server.' }, { cors: false });
        }
        if (!safeBearerEquals(req.headers.authorization, adminToken)) {
          return sendJson(res, 401, { error: 'Unauthorized.' }, { cors: false });
        }
        const result = await sync.syncNow({ force: true });
        return sendJson(
          res,
          200,
          {
            ok: true,
            source: result.snapshot.source,
            effectiveDate: result.snapshot.effectiveDate,
            fetchedAt: result.snapshot.fetchedAt,
            alertsTriggered: result.alerts.length,
            alerts: result.alerts,
          },
          { cors: false },
        );
      }

      return sendJson(res, 404, { error: 'Not found.' });
    } catch (err) {
      console.error('Server error:', err.message);
      return sendJson(res, 500, { error: 'Internal server error.' });
    }
  });
}

function startSelfPing(env = process.env) {
  const origin = env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '';
  const enabled = env.SELF_PING ?? String(Boolean(env.RENDER_EXTERNAL_URL));
  if (enabled !== 'true' || !origin.startsWith('https://')) return () => {};
  const target = new URL('/ping', origin);
  const ping = async () => {
    try {
      const r = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(15000) });
      await r.body?.cancel();
    } catch {
      console.warn('Self-ping failed.');
    }
  };
  const first = setTimeout(ping, 30000);
  const timer = setInterval(ping, 5 * 60000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const store = await createStore(process.env);
  await initFcm(process.env);
  const sync = createSyncController({ store, env: process.env });

  await sync.backfillIfEmpty();
  try {
    const initial = await sync.syncNow();
    console.log(
      initial.skipped
        ? `Używam zapisanych kursów z ${initial.snapshot.effectiveDate} (${initial.snapshot.source})`
        : `Pobrano świeże kursy (${initial.snapshot.source}), alertów: ${initial.alerts.length}`,
    );
  } catch (err) {
    console.warn('Pierwsze pobranie nie powiodło się:', err.message);
  }

  const intervalTimer = setInterval(() => {
    sync.syncNow().then((res) => {
      if (!res.skipped) {
        console.log(`Aktualizacja godzinowa OK (${res.snapshot.source}), alertów: ${res.alerts.length}`);
      }
    }).catch((err) => console.warn('Błąd aktualizacji godzinowej:', err.message));
  }, sync.getFetchIntervalMs());
  intervalTimer.unref();

  const stopPing = startSelfPing(process.env);
  const server = createServer({ store, sync, env: process.env });
  const port = Number(process.env.PORT || 3000);
  server.listen(port, '0.0.0.0', () => {
    console.log(`Exchange Rates Server gotowy na porcie ${server.address().port}`);
  });

  const shutdown = () => {
    stopPing();
    clearInterval(intervalTimer);
    server.close(async () => {
      await store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
