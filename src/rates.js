import { TRACKED_CURRENCIES } from './currencies.js';

export const HOUR = 3_600_000;
export const provider = 'exchangerates.dev';

function positive(n) {
  return Number.isFinite(n) && n > 0;
}

function readTable(payload, base, now) {
  const data = payload?.data;
  const asOf = Date.parse(data?.as_of);
  if (payload?.success !== true || data?.base !== base || !data.rates ||
      typeof data.rates !== 'object' || Array.isArray(data.rates) ||
      typeof data.as_of !== 'string' || !positive(asOf) || asOf > now + 300_000) {
    throw new Error('Niepoprawna tabela kursów.');
  }
  return { ...data, asOf };
}

function toPLN(reference, units, code) {
  if (!positive(units)) throw new Error('Nieprawidłowy kurs ' + code);
  const mid = Number((reference / units).toPrecision(12));
  if (!positive(mid)) throw new Error('Błąd przeliczenia ' + code);
  return mid;
}

export function parseLive(payload, now) {
  const data = readTable(payload, 'USD', now);
  if (!positive(data.rates.PLN) || !['current', 'delayed'].includes(data.freshness)) {
    throw new Error('Brak prawidłowego kursu PLN lub statusu notowań.');
  }
  const rates = {};
  for (const code of TRACKED_CURRENCIES) {
    // Omitted symbols can have daily coverage. Malformed quotes are errors.
    if (code !== 'USD' && !Object.hasOwn(data.rates, code)) continue;
    rates[code] = toPLN(data.rates.PLN, code === 'USD' ? 1 : data.rates[code], code);
  }
  if (!rates.EUR || !rates.GBP) throw new Error('Brak głównych kursów w tabeli.');
  return { source: provider, effectiveDate: new Date(data.asOf).toISOString().slice(0, 10),
    sourceAt: data.asOf, fetchedAt: now, rates,
    meta: { delayed: data.freshness === 'delayed', dailyDates: {} } };
}

function dailyDate(day, latest) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !positive(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day || day > latest) {
    throw new Error('Niepoprawna data kursu dziennego.');
  }
  return day;
}

function supplement(snap, missing, payload, now) {
  // Obtain the daily pair directly against PLN, without mixing it with a live USD rate.
  const data = readTable(payload, 'PLN', now);
  const latest = new Date(data.asOf).toISOString().slice(0, 10);
  const baseDay = dailyDate(data.fallback_dates?.PLN ?? latest, latest);
  for (const code of missing) {
    const day = dailyDate(data.fallback_dates?.[code] ?? latest, latest);
    snap.rates[code] = toPLN(1, data.rates[code], code);
    snap.meta.dailyDates[code] = day < baseDay ? day : baseDay;
  }
}

// A single hourly reservation covers the live table and at most one daily supplement.
export async function fetchLatestRates({
  env = process.env, fetchImpl = fetch, now = Date.now, timeoutMs = 15_000,
} = {}) {
  const key = env.EXCHANGERATES_API_KEY?.trim();
  if (!key) throw new Error('Ustaw EXCHANGERATES_API_KEY w konfiguracji serwera.');
  const signal = AbortSignal.timeout(timeoutMs);
  async function get(path, symbols) {
    const url = new URL('https://api.exchangerates.dev/v1/rates/' + path);
    url.searchParams.set('decimal_places', '12');
    if (symbols) url.searchParams.set('symbols', symbols.join(','));
    let res;
    try {
      res = await fetchImpl(url.toString(), { headers: {
        Accept: 'application/json', 'X-API-Key': key,
      }, redirect: 'error', signal });
    } catch {
      throw new Error('Brak połączenia z dostawcą kursów.');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error('Dostawca kursów zwrócił HTTP ' + res.status);
    }
    try { return await res.json(); } catch { throw new Error('Błędna odpowiedź JSON dostawcy.'); }
  }
  const snap = parseLive(await get('live/USD'), now());
  const missing = TRACKED_CURRENCIES.filter(code => !Object.hasOwn(snap.rates, code));
  if (missing.length) supplement(snap, missing, await get('latest/PLN', missing), now());
  snap.fetchedAt = now();
  return snap;
}
