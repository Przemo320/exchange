import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TRACKED_CURRENCIES } from '../src/currencies.js';
import { evaluateRateAlerts } from '../src/alerts.js';
import { HOUR, fetchLatestRates, parseLive } from '../src/rates.js';
import { getFcmStatus } from '../src/fcm.js';
import { createStore } from '../src/store.js';
import { createServer, createSyncController } from '../src/server.js';
import { publicOrigin, startSelfPing } from '../src/hosting.js';

const start = Date.UTC(2026, 11, 18, 12);
const key = 'example-key-for-tests';
const env = { EXCHANGERATES_API_KEY: key, ADMIN_TOKEN: 'test-secret', FETCH_INTERVAL_MS: '1' };
function live(now = start, eur = 0.8) {
  return { success: true, data: { as_of: new Date(now).toISOString(), base: 'USD', freshness: 'current',
    rates: { ...Object.fromEntries(TRACKED_CURRENCIES.filter(c => c !== 'USD').map(code => [code, 1])),
      EUR: eur, PLN: 4, JPY: 160, IDR: 16500, XDR: 0.9 } } };
}

function daily(stamp = start) {
  return { success: true, data: { as_of: new Date(stamp).toISOString().slice(0,10)+'T00:00:00Z',
    base: 'PLN', rates: { UAH: 10, ISK: 33, EUR: 9 }, fallback_dates: { ISK: '2026-12-17' } } };
}
async function memory(t) {
  const store = await createStore({ SQLITE_PATH: ':memory:' });
  t.after(() => store.close());
  return store;
}
async function serve(t, store, sync, config = env) {
  const server = createServer({ store, sync, env: config });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return (path, init) => fetch('http://127.0.0.1:' + server.address().port + path, init);
}
const post = { method: 'POST', headers: { authorization: 'Bearer test-secret' } };

test('USD quotes convert to PLN with precision, no untracked symbols', () => {
  const snap = parseLive(live(), start);
  assert.equal(snap.sourceAt, start);
  assert.equal(Object.keys(snap.rates).length, 32);
  assert.equal(snap.rates.PLN, 1);
  assert.equal(snap.rates.USD, 4);
  assert.equal(snap.rates.EUR, 5);
  assert.equal(snap.rates.JPY, 0.025);
  assert.ok(Math.abs(snap.rates.IDR - 4/16500) < 1e-12);
  assert.equal(snap.rates.XDR, undefined);
});

test('reject incomplete tables, negative, zero, non-numeric and wrong base', () => {
  for (const bad of [0, -1, null, NaN, Infinity, '0.89', undefined]) {
    const payload = live();
    payload.data.rates.EUR = bad;
    assert.throws(() => parseLive(payload, start));
  }
  for (const patch of [{base:'EUR'}, {as_of:'bad'}, {as_of:new Date(start+HOUR).toISOString()},
      {freshness:'unknown'}, {rates:{}}]) {
    const payload = live();
    Object.assign(payload.data,patch);
    assert.throws(() => parseLive(payload, start));
  }
  assert.throws(() => parseLive({...live(),success:false},start));
});

test('missing key never contacts a different provider or claims an hour',async t=>{
  const store=await memory(t);
  let count=0;
  const sync=createSyncController({env:{}, store, now:()=>start, fetchImpl:async()=>{count++}});
  await assert.rejects(sync.syncNow(),/EXCHANGERATES_API_KEY/);
  assert.equal(count,0);
  assert.equal(await store.lastAttempt(),0);
  assert.equal((await sync.read()).data,null);
});

test('one combined daily request for omitted symbols, persisted dates, no mixing of bases',async t=>{
  const store=await memory(t);
  const calls=[];
  let stamp=start;
  const params={store,env,now:()=>stamp,fetchImpl:async(url,options)=>{
    const u=new URL(url);
    calls.push({url:u,key:options.headers['X-API-Key']});
    if (u.pathname.includes('/live/')) {
      const fx=live(stamp);
      delete fx.data.rates.UAH;
      delete fx.data.rates.ISK;
      return Response.json(fx);
    }
    const fallback=daily(stamp);
    if(stamp>start) delete fallback.data.rates.ISK;
    return Response.json(fallback);
  }};
  const sync=createSyncController(params);
  await Promise.all([sync.syncNow(),sync.syncNow()]);
  const restart=createSyncController(params);
  assert.equal((await restart.syncNow()).skipped,true);
  const {data}=await restart.read();
  assert.equal(calls.length,2);
  assert.ok(calls.every(c=>c.key===key && c.url.origin==='https://api.exchangerates.dev'));
  assert.equal(calls[1].url.pathname,'/v1/rates/latest/PLN');
  assert.equal(calls[1].url.searchParams.get('symbols'),'UAH,ISK');
  assert.equal(data.source,'exchangerates.dev');
  assert.equal(data.rates.length,32);
  assert.equal(data.rates.find(r=>r.code==='UAH').mid,.1);
  assert.equal(data.rates.find(r=>r.code==='EUR').mid,5);
  assert.equal(data.rates.find(r=>r.code==='ISK').dailyDate,'2026-12-17');
  assert.deepEqual(data.dailyDates,{UAH:'2026-12-18',ISK:'2026-12-17'});
  stamp+=HOUR;
  await assert.rejects(restart.syncNow(),/ISK/);
  assert.equal((await restart.read()).data.fetchedAt,start);
  assert.equal((await restart.read()).data.stale,true);
  assert.equal((await restart.syncNow()).skipped,true);
  assert.equal(calls.length,4);
});

test('delayed feed remains marked as stale after restart',async t=>{
  const store=await memory(t);
  const body=live(start-HOUR);
  body.data.freshness='delayed';
  const params={env,store,now:()=>start,fetchImpl:async()=>Response.json(body)};
  await createSyncController(params).syncNow();
  const {data}=await createSyncController(params).read();
  assert.equal(data.stale,true);
  assert.equal(data.delayed,true);
  assert.equal(data.sourceAt,start-HOUR);
});

test('no URL with secret in errors, no redirects or automatic retry', async () => {
  let count = 0;
  await assert.rejects(() => fetchLatestRates({ env, fetchImpl: async (url, opts) => {
    count++;
    assert.equal(opts.redirect,'error');
    throw new Error(url);
  }}), err => !String(err).includes(key));
  assert.equal(count, 1);
});

test('alerts respect cooldown and direction', () => {
  const result = evaluateRateAlerts({ currentRates: { PLN:1, USD:4, GBP:5.2, EUR:4.7 },
    baselineRates: { PLN:1, USD:4.2, GBP:5.1, EUR:4.4 }, now:start,
    lastAlertByKey: new Map([['GBP_up',start-1]]) });
  assert.deepEqual(result.map(a => a.direction), ['down','up']);
});

test('30 simultaneous requests, public reads and admin calls never bypass a full hour', async t => {
  const store = await memory(t);
  let stamp = start, count = 0;
  const sync = createSyncController({ store, env, now:() => stamp, fetchImpl: async (url, opts) => {
    count++;
    assert.equal(url,'https://api.exchangerates.dev/v1/rates/live/USD?decimal_places=12');
    assert.equal(opts.headers['X-API-Key'],key);
    assert.equal(opts.redirect,'error');
    return Response.json(live(stamp));
  }});
  await Promise.all(Array.from({length:30}, () => sync.syncNow()));
  const get = await serve(t,store,sync);
  assert.equal((await get('/api/admin/fetch',{method:'POST'})).status,401);
  assert.equal((await get('/api/admin/fetch',post)).status,200);
  assert.equal((await (await get('/api/admin/fetch',post)).json()).skipped,true);
  assert.equal((await get('/api/history/XXX')).status,400);
  assert.equal((await get('/.env')).status,404);
  assert.equal(await (await get('/ping')).text(), 'OK');
  for(const path of ['/','/flags/EUR.png','/app.js','/style.css','/icon.webp','/icon.png'])
    assert.equal((await get(path,{method:'HEAD'})).status,200);
  for(const path of ['/api/rates','/api/alerts','/health','/api/history/PLN?base=EUR']) {
    const res = await get(path);
    assert.equal(res.status,200);
    assert.ok(!(await res.text()).includes(key));
  }
  stamp += HOUR - 1;
  await sync.syncNow({force:true});
  assert.equal(count, 1);
  stamp++;
  await sync.syncNow();
  assert.equal(count, 2);
  const hourly = await (await get('/api/history/EUR?base=USD&interval=hourly')).json();
  assert.equal(hourly.interval, 'hourly');
  assert.equal(hourly.points.length, 2);
  assert.equal(hourly.points[0].fetchedAt, start);
  assert.equal(hourly.points[1].mid, 1.25);
  assert.equal(count, 2);
  assert.equal((await sync.read()).data.rates.find(r=>r.code==='EUR').change24hPct,null);
});

test('429 preserves last good snapshot and lock after a restart', async t => {
  const store=await memory(t);
  let stamp=start, count=0;
  const params={store, env, now:()=>stamp, fetchImpl:async()=>++count===1 ? Response.json(live(stamp)) : new Response('',{status:429})};
  const first=createSyncController(params);
  await first.syncNow();
  stamp+=HOUR;
  await assert.rejects(first.syncNow(), /429/);
  const later=createSyncController(params);
  assert.equal((await later.syncNow()).skipped,true);
  const {data}=await later.read();
  assert.equal(data.stale,true);
  assert.equal(data.fetchedAt,start);
  assert.equal(data.nextFetchAt,stamp+HOUR);
  assert.equal(count,2);
});

test('no invented data after failed first attempt, unavailable until next interval', async t => {
  const store=await memory(t);
  const sync=createSyncController({store,env,now:()=>start,fetchImpl:async()=>Response.json({})});
  await assert.rejects(sync.syncNow());
  const get=await serve(t,store,sync);
  assert.equal((await get('/api/rates')).status,503);
  assert.equal((await get('/health')).status,503);
  assert.equal((await get('/api/admin/fetch',post)).status,503);
  assert.equal(await store.getSnapshotCount(),0);
});

test('24h comparison uses the right baseline, filtered alerts and historical cross-rates', async t => {
  const store=await memory(t);
  let stamp=start;
  const sent=[];
  const sync=createSyncController({store,env,now:()=>stamp,sendPush:async a=>sent.push(a.code)>0,
    fetchImpl:async()=>Response.json(live(stamp,stamp===start ? 0.8 : 0.9))});
  await sync.syncNow();
  stamp+=24*HOUR;
  await sync.syncNow();
  assert.deepEqual(sent,['EUR']);
  const get=await serve(t,store,sync);
  const read=async p=>(await get(p)).json();
  assert.equal((await read('/api/rates')).rates.find(r=>r.code==='EUR').change24hPct,-11.11);
  assert.equal((await read('/api/alerts?codes=EUR&limit=1.5')).alerts[0].direction,'down');
  assert.equal((await read('/api/alerts?codes=USD')).alerts.length,0);
  const series=await read('/api/history/EUR?base=USD&days=14');
  assert.equal(series.points.length,2);
  assert.equal(series.points[0].mid,1.25);
  assert.equal((await read('/api/history/PLN?base=USD')).points[0].mid,0.25);
  assert.equal((await read('/api/history/EUR?base=USD&days=1')).points.length,1);
});

test('daily archive keeps history up to 365 days after hourly snapshots are pruned', async t => {
  const store = await memory(t);
  let stamp = start;
  const sync = createSyncController({ store, env, now: () => stamp, fetchImpl: async () => Response.json(live(stamp, stamp === start ? 0.8 : 1)) });
  await sync.syncNow();
  // Advance 60 days so day-1 snapshot is pruned from hourly snapshots (45d) but kept in currency_archive (400d).
  stamp += 60 * 24 * HOUR;
  await sync.syncNow();
  assert.equal(await store.getSnapshotCount(), 1);
  const get = await serve(t, store, sync);
  const series = await (await get('/api/history/EUR?base=PLN&days=365')).json();
  assert.equal(series.points.length, 2);
  assert.equal(series.points[0].mid, 5);
  assert.equal(series.points[1].mid, 4);
});

test('Render refuses transient SQLite database',async()=> {
  await assert.rejects(createStore({RENDER:'true'}), /DATABASE_URL/);
});

async function twoWorkers(t, config) {
  const a=await createStore(config), b=await createStore(config);
  t.after(async()=>{ await a.close(); await b.close(); });
  const urls=[];
  let stamp=start;
  const params={env, now:()=>stamp, fetchImpl:async url=>{
    urls.push(url);
    return Response.json(live(stamp,stamp===start ? 0.8 : 1));
  }};
  const one=createSyncController({...params,store:a}), two=createSyncController({...params,store:b});
  await Promise.all([one.syncNow(),two.syncNow()]);
  assert.equal(urls.length,1);
  assert.ok(urls[0].includes('/live/USD'));
  assert.equal(await b.getSnapshotCount(),1);
  assert.equal((await b.getHistorySeries('EUR','PLN',14)).length,1);
  assert.equal((await a.getLatestSnapshot()).rates.EUR,5);
  assert.deepEqual((await b.getLatestSnapshot()).meta,{delayed:false,dailyDates:{}});
  stamp+=HOUR;
  await Promise.all([one.syncNow(),two.syncNow()]);
  assert.equal(urls.length,2);
  assert.equal(urls[0],urls[1]);
  assert.equal((await a.getHistorySeries('EUR','PLN',14)).at(-1).mid,4);
  assert.equal((await b.getHistorySeries('EUR','PLN',14)).length,1);
  assert.equal(await b.getSnapshotCount(),2);
  assert.equal((await a.getHourlySeries('EUR','PLN',stamp)).length, 2);
}

test('two SQLite connections share the hourly lock, one call stores a full live table', async t => {
  const dir=await mkdtemp(join(tmpdir(),'ex-test-'));
  try {
    await twoWorkers(t, {SQLITE_PATH:join(dir,'test.sqlite')});
  } finally {
    t.after(()=>rm(dir,{recursive:true,force:true}));
  }
});

if(process.env.TEST_DATABASE_URL) test('PostgreSQL workers share a reservation on an empty test database',async t=>{
  const config={DATABASE_URL:process.env.TEST_DATABASE_URL};
  const url = new URL(config.DATABASE_URL);
  assert.ok(['localhost','127.0.0.1'].includes(url.hostname) && url.pathname === '/exchange_test',
    'Only localhost/exchange_test is accepted');
  const db=await createStore(config);
  assert.equal(await db.getSnapshotCount(),0);
  await db.close();
  await twoWorkers(t,config);
});

test('31 simulated days with cold starts and repeated reads cost exactly 744 upstream calls', async t => {
  const store=await memory(t);
  let stamp=start, count=0;
  const config={store,env,now:()=>stamp,fetchImpl:async()=>{
    count++;
    return Response.json(live(stamp));
  }};
  for(let n=0;n<31*24;n++){
    stamp=start+n*HOUR;
    const sync=createSyncController(config);
    await sync.syncNow();
    assert.equal((await sync.read()).status.currencyCount,32);
    stamp+=HOUR-1;
    const restart=createSyncController(config);
    assert.equal((await restart.syncNow()).skipped,true);
    await Promise.all([restart.read(),restart.read()]);
  }
  assert.equal(count,744);
  assert.equal(await store.getSnapshotCount(),744);
});

test('24 hourly cycles with missing live quotes, 48 total calls even across restarts',async t=>{
  const store=await memory(t);
  let stamp=start, count=0;
  const config={store,env,now:()=>stamp,fetchImpl:async url=>{
    count++;
    if (url.includes('/latest/')) return Response.json(daily(stamp));
    const fx=live(stamp);
    delete fx.data.rates.UAH;
    delete fx.data.rates.ISK;
    return Response.json(fx);
  }};
  for(let n=0;n<24;n++){
    stamp=start+n*HOUR;
    const sync=createSyncController(config);
    await Promise.all([sync.syncNow(),sync.syncNow()]);
    assert.equal((await sync.read()).status.currencyCount,32);
    stamp+=HOUR-1;
    const restart=createSyncController(config);
    assert.equal((await restart.syncNow()).skipped,true);
    assert.equal((await restart.read()).data.dailyDates.UAH,new Date(stamp-HOUR+1).toISOString().slice(0,10));
  }
  assert.equal(count,48);
  assert.equal(await store.getSnapshotCount(),24);
});

test('admin panel static assets, cookie session login, CSRF protection, overview, fetch and logout', async t => {
  const store = await memory(t);
  let stamp = start;
  const sync = createSyncController({
    store,
    env,
    now: () => stamp,
    fetchImpl: async () => Response.json(live(stamp)),
  });
  await sync.syncNow();
  const get = await serve(t, store, sync, {
    ...env,
    ADMIN_USERNAME: 'boss',
    ADMIN_PASSWORD: 'super-secret-password-123',
  });

  for (const path of ['/admin', '/admin/', '/admin-assets/admin.css', '/admin-assets/admin.js']) {
    const res = await get(path, { method: 'HEAD' });
    assert.equal(res.status, 200, path);
  }
  assert.equal((await get('/api/admin/overview')).status, 401);
  assert.equal((await get('/api/admin/test-push', { method: 'POST' })).status, 401);
  assert.equal((await get('/api/admin/session')).status, 401);

  const badLogin = await get('/api/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'boss', password: 'wrong' }),
  });
  assert.equal(badLogin.status, 401);

  // Login with ADMIN_TOKEN works
  const tokenLogin = await get('/api/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'test-secret' }),
  });
  assert.equal(tokenLogin.status, 200);
  const cookie = tokenLogin.headers.get('set-cookie').split(';')[0];
  assert.match(tokenLogin.headers.get('set-cookie'), /HttpOnly/i);
  assert.match(tokenLogin.headers.get('set-cookie'), /SameSite=Strict/i);
  const { csrfToken } = await tokenLogin.json();
  assert.ok(csrfToken);

  // Overview works with cookie and never leaks secrets
  const overviewRes = await get('/api/admin/overview', { headers: { cookie } });
  assert.equal(overviewRes.status, 200);
  const overviewText = await overviewRes.text();
  assert.ok(!overviewText.includes('test-secret'));
  assert.ok(!overviewText.includes('super-secret-password-123'));
  assert.ok(!overviewText.includes(key));
  const overview = JSON.parse(overviewText);
  assert.equal(overview.stats.snapshotCount, 1);
  assert.equal(overview.rates.length, 32);

  // CSRF required for session POST routes
  const noCsrf = await get('/api/admin/test-push', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'EUR', direction: 'up' }),
  });
  assert.equal(noCsrf.status, 403);

  // PLN rejected on test-push
  const plnPush = await get('/api/admin/test-push', {
    method: 'POST',
    headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'PLN', direction: 'up' }),
  });
  assert.equal(plnPush.status, 400);

  // Valid currency reports clean fcm/not-configured when no key is set
  const eurPush = await get('/api/admin/test-push', {
    method: 'POST',
    headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'EUR', direction: 'down' }),
  });
  assert.equal(eurPush.status, 502);
  assert.equal((await eurPush.json()).code, 'fcm/not-configured');

  // Session fetch works with CSRF and respects hourly lock
  const fetchRes = await get('/api/admin/fetch', {
    method: 'POST',
    headers: { cookie, 'x-csrf-token': csrfToken },
  });
  assert.equal(fetchRes.status, 200);
  assert.equal((await fetchRes.json()).skipped, true);

  // Logout invalidates session
  const logoutRes = await get('/api/admin/logout', {
    method: 'POST',
    headers: { cookie, 'x-csrf-token': csrfToken },
  });
  assert.equal(logoutRes.status, 200);
  assert.equal((await get('/api/admin/overview', { headers: { cookie } })).status, 401);

  // Username + password login also works
  const pwLogin = await get('/api/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'boss', password: 'super-secret-password-123' }),
  });
  assert.equal(pwLogin.status, 200);
});

test('getFcmStatus safely flags malformed JSON without leaking contents', () => {
  const status = getFcmStatus({ FIREBASE_SERVICE_ACCOUNT: '{invalid-secret-xyz' });
  assert.equal(status.configured, true);
  assert.equal(status.ready, false);
  assert.ok(status.error);
  assert.ok(!status.error.includes('invalid-secret-xyz'));
});

test('publicOrigin validates HTTPS URLs and startSelfPing skips disabled/HTTP origins', () => {
  assert.equal(publicOrigin({}), 'https://exchange.passionateprogrammers.pl');
  assert.equal(publicOrigin({ PUBLIC_URL: 'https://exchange.example.com/' }), 'https://exchange.example.com');
  assert.throws(() => publicOrigin({ PUBLIC_URL: 'http://exchange.example.com' }));
  assert.throws(() => publicOrigin({ PUBLIC_URL: 'https://exchange.example.com/sub' }));
  let calls = 0;
  const stopHttp = startSelfPing('http://localhost:3000', { SELF_PING: 'true' }, async () => { calls++; });
  const stopOff = startSelfPing('https://exchange.passionateprogrammers.pl', { SELF_PING: 'false' }, async () => { calls++; });
  stopHttp();
  stopOff();
  assert.equal(calls, 0);
});
