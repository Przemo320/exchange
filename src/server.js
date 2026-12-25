import http from 'node:http';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

import { TRACKED_CURRENCIES, TRACKED_SET } from './currencies.js';
import { createSyncController, startScheduler } from './sync.js';
export { createSyncController } from './sync.js';
import { getFcmStatus, initFcm, isFcmConfigured, sendTestCurrencyPush } from './fcm.js';
import { createAdminAuth, readJsonBody } from './admin.js';
import { createStore } from './store.js';
import { publicOrigin, startSelfPing } from './hosting.js';

const STATIC_FILES = new Map([
  ['/icon.png', ['image/png', '/icon.png']],
  ['/icon.webp', ['image/webp', '/icon.webp']],
  ...TRACKED_CURRENCIES.map(code => [`/flags/${code}.png`, ['image/png', `/flags/${code}.png`]]),
  ['/', ['text/html; charset=utf-8', '/index.html']],
  ['/style.css', ['text/css; charset=utf-8', '/style.css']],
  ['/app.js', ['text/javascript; charset=utf-8', '/app.js']],
  ['/admin', ['text/html; charset=utf-8', '/admin/admin.html']],
  ['/admin/', ['text/html; charset=utf-8', '/admin/admin.html']],
  ['/admin-assets/admin.css', ['text/css; charset=utf-8', '/admin/admin.css']],
  ['/admin-assets/admin.js', ['text/javascript; charset=utf-8', '/admin/admin.js']],
]);

async function serveStatic(req, res, pathname) {
  if (!['GET', 'HEAD'].includes(req.method)) return false;
  const entry = STATIC_FILES.get(pathname);
  if (!entry) return false;
  const [contentType, rel] = entry;
  let file;
  try {
    file = await open(new URL(`../public${rel}`, import.meta.url));
    const { size } = await file.stat();
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': size,
      'Cache-Control': rel.startsWith('/flags/') || rel.endsWith('.webp') || rel.endsWith('.png')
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
  const adminAuth = createAdminAuth(env);
  const histories = new Map();
  let snapshotId = null;

  const sendJson = (res, status, payload, { cors = true, cacheControl = 'no-store', extraHeaders = {} } = {}) => {
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      ...(cors
        ? {
            'Access-Control-Allow-Origin': 'https://exchange.passionateprogrammers.pl',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
          }
        : {}),
      ...extraHeaders,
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
          'Access-Control-Allow-Origin': 'https://exchange.passionateprogrammers.pl',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        });
        return res.end();
      }

      if (['GET', 'HEAD'].includes(req.method) && path === '/ping') {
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
        const days = Math.max(1, Math.min(365, Math.trunc(Number(url.searchParams.get('days'))) || 14));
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
            : store.getHistorySeries(code, base, 365));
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

      // Admin authentication & session routes (HttpOnly cookie + CSRF)
      if (req.method === 'GET' && path === '/api/admin/session') {
        const cfg = adminAuth.getConfig();
        const session = adminAuth.readSession(req);
        if (!session) {
          return sendJson(res, 401, {
            ok: false,
            configured: cfg.configured,
            mode: cfg.mode,
          }, { cors: false });
        }
        return sendJson(res, 200, {
          ok: true,
          username: session.username,
          expiresAt: session.expiresAt,
          csrfToken: session.csrfToken,
        }, { cors: false });
      }

      if (req.method === 'POST' && path === '/api/admin/login') {
        let body;
        try { body = await readJsonBody(req); }
        catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }, { cors: false }); }
        const result = adminAuth.login(req, body);
        if (!result.ok) {
          return sendJson(res, result.status, { ok: false, error: result.error }, { cors: false });
        }
        return sendJson(res, 200, result.payload, {
          cors: false,
          extraHeaders: { 'Set-Cookie': result.cookie },
        });
      }

      if (req.method === 'POST' && path === '/api/admin/logout') {
        const auth = adminAuth.authorize(req, { requireCsrf: true });
        if (!auth.ok) {
          return sendJson(res, auth.status, { ok: false, error: auth.error }, { cors: false });
        }
        const clearCookie = adminAuth.logout(req);
        return sendJson(res, 200, { ok: true }, {
          cors: false,
          extraHeaders: { 'Set-Cookie': clearCookie },
        });
      }

      if (req.method === 'GET' && path === '/api/admin/overview') {
        const auth = adminAuth.authorize(req);
        if (!auth.ok) {
          return sendJson(res, auth.status, { ok: false, error: auth.error }, { cors: false });
        }
        const [{ data, status }, snapshotCount, alertStats, alerts] = await Promise.all([
          sync.read(),
          store.getSnapshotCount(),
          store.getAlertStats(),
          store.getAlerts({ limit: 50 }),
        ]);
        const fcm = getFcmStatus(env);
        return sendJson(res, 200, {
          ok: true,
          status: {
            ...status,
            database: store.backend,
            fcmEnabled: fcm.configured,
          },
          fcm,
          stats: {
            snapshotCount,
            alertCount: alertStats.total,
            pushedAlertCount: alertStats.pushed,
          },
          rates: data?.rates || [],
          alerts,
        }, { cors: false });
      }

      if (req.method === 'POST' && path === '/api/admin/test-push') {
        const auth = adminAuth.authorize(req, { requireCsrf: true });
        if (!auth.ok) {
          return sendJson(res, auth.status, { ok: false, error: auth.error }, { cors: false });
        }
        let body;
        try { body = await readJsonBody(req); }
        catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }, { cors: false }); }

        const code = String(body.code || '').trim().toUpperCase();
        if (!TRACKED_SET.has(code) || code === 'PLN') {
          return sendJson(res, 400, {
            ok: false,
            error: 'Wybierz obsługiwaną walutę obcą (inną niż PLN).',
          }, { cors: false });
        }
        const direction = body.direction === 'down' ? 'down' : 'up';
        const { data } = await sync.read();
        const currentMid = data?.rates?.find(r => r.code === code)?.mid ?? null;
        const result = await sendTestCurrencyPush({
          code,
          direction,
          title: typeof body.title === 'string' ? body.title : '',
          body: typeof body.body === 'string' ? body.body : '',
          currentMid,
          env,
        });
        return sendJson(res, result.ok ? 200 : 502, result, { cors: false });
      }

      if (req.method === 'POST' && path === '/api/admin/fetch') {
        const cfg = adminAuth.getConfig();
        if (!cfg.configured) {
          return sendJson(res, 403, { error: 'ADMIN_TOKEN is not configured on this server.' }, { cors: false });
        }
        const auth = adminAuth.authorize(req, { requireCsrf: true });
        if (!auth.ok) {
          return sendJson(res, auth.status, { error: auth.error }, { cors: false });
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
  let stopPing = () => {};
  const origin = publicOrigin(process.env);
  server.listen(Number(process.env.PORT || 3000), '0.0.0.0', () => {
    console.log('Exchange Rates uruchomiony na porcie', server.address().port);
    stopPing = startSelfPing(origin);
  });
  const shutdown = () => {
    stopPing();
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
