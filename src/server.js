import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

import { TRACKED_CURRENCIES, TRACKED_SET } from './currencies.js';
import { createSyncController, startScheduler } from './sync.js';
export { createSyncController } from './sync.js';
import { initFcm, isFcmConfigured } from './fcm.js';
import { createStore } from './store.js';

const STATIC_FILES = new Map([
  ['/OFL-DMSans.txt', 'text/plain; charset=utf-8'],
  ['/DMSans.ttf', 'font/ttf'],
  ['/icon.webp', 'image/webp'],
  ...TRACKED_CURRENCIES.map(code => [`/flags/${code}.png`, 'image/png']),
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
      'Cache-Control': rel.startsWith('/flags/') || rel.endsWith('.ttf') || rel.endsWith('.webp')
        ? 'public, max-age=86400' : 'no-cache',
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

export function createServer({
  store,
  sync,
  env = process.env,
}) {
  const histories = new Map();
  let snapshotId = null;
  const sendJson = (res, status, payload, { cors = true, cacheControl = 'no-store' } = {}) => {
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      ...(cors
        ? {
            'Access-Control-Allow-Origin': 'https://exchangerates.passionateprogrammers.pl',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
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
          'Access-Control-Allow-Origin': 'https://exchangerates.passionateprogrammers.pl',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        });
        return res.end();
      }

      if (['GET','HEAD'].includes(req.method) && path === '/ping') {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        return res.end('OK');
      }

      if (await serveStatic(req, res, path)) return;

      if (req.method === 'GET' && path === '/health') {
        const { status } = await sync.read();
        return sendJson(res, status.currencyCount ? 200 : 503, {
          ...status, name: 'Exchange Rates', database: store.backend, fcmEnabled: isFcmConfigured(env),
        });
      }

      if (req.method === 'GET' && path === '/api/rates') {
        const { data, status } = await sync.read();
        return data ? sendJson(res, 200, data)
          : sendJson(res, 503, { ...status, error: 'Kursy nie są jeszcze dostępne.' });
      }

      const historyMatch = /^\/api\/history\/([A-Za-z]{3})$/.exec(path);
      if (req.method === 'GET' && historyMatch) {
        const code = historyMatch[1].toUpperCase();
        const base = (url.searchParams.get('base') || 'PLN').toUpperCase();
        const days = Math.max(1, Math.min(45, Math.trunc(Number(url.searchParams.get('days'))) || 14));
        if (!TRACKED_SET.has(code) || !TRACKED_SET.has(base)) {
          return sendJson(res, 400, { error: 'Unsupported currency code.' });
        }
        if (code === base) {
          return sendJson(res, 200, { code, base, points: [] });
        }
        const { status } = await sync.read();
        if (snapshotId !== status.lastFetchedAt) {
          histories.clear();
          snapshotId = status.lastFetchedAt;
        }
        const hourly = url.searchParams.get('interval') === 'hourly';
        const key = code + base + (hourly ? ':h' : ':d');
        if (!histories.has(key)) {
          if (histories.size >= 128) histories.delete(histories.keys().next().value);
          histories.set(key, hourly
            ? store.getHourlySeries(code, base, status.lastFetchedAt ?? 0)
            : store.getHistorySeries(code, base, 45));
        }
        let points;
        try { points = (await histories.get(key)).slice(hourly ? -25 : -days); }
        catch (err) { histories.delete(key); throw err; }
        return sendJson(
          res,
          200,
          { code, base, points, interval: hourly ? 'hourly' : 'daily', stale: status.stale },
          { cacheControl: 'public, max-age=60' },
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
        const since = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(Number(url.searchParams.get('since'))) || 0));
        const limit = Math.max(1, Math.min(200, Math.trunc(Number(url.searchParams.get('limit'))) || 50));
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
        let result;
        try { result = await sync.syncNow(); }
        catch { return sendJson(res, 502, { ok: false, nextFetchAt: sync.getNextFetchAt() }, { cors: false }); }
        const { status } = await sync.read();
        return sendJson(
          res,
          status.ok ? 200 : 503,
          {
            ...status, skipped: result.skipped,
            fetchedAt: result.snapshot?.fetchedAt ?? null,
            alertsTriggered: result.alerts.length,
            alerts: result.alerts,
          },
          { cors: false },
        );
      }

      return sendJson(res, 404, { error: 'Not found.' });
    } catch (err) {
      console.error('Server error:', err.code || err.name);
      return sendJson(res, 500, { error: 'Internal server error.' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const store = await createStore(process.env);
  await initFcm(process.env);
  const sync = createSyncController({ store });
  const server = createServer({ store, sync });
  const stop = startScheduler(sync);
  server.listen(Number(process.env.PORT || 3000), '0.0.0.0', () => {
    console.log('Exchange Rates uruchomiony na porcie', server.address().port);
  });
  const shutdown = () => {
    stop();
    server.close(async () => {
      await sync.settled();
      await store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 25000).unref();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
