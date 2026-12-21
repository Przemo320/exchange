import { TRACKED_CURRENCIES } from './currencies.js';

export const PRIMARY_API_URL = 'https://open.er-api.com/v6/latest/PLN';
export const FRANKFURTER_LATEST_URL = 'https://api.frankfurter.dev/v1/latest?base=PLN';
export const ATTRIBUTION = {
  label: 'Rates by ExchangeRate-API',
  url: 'https://www.exchangerate-api.com',
};

/**
 * Converts a `{ base: "PLN", rates: { EUR: 0.237, ... } }` payload
 * (units of foreign currency per 1 PLN) into our app convention:
 * `mid` = PLN per 1 unit of foreign currency (`1 / rate`).
 */
export function invertRatesToPlnMid(rawRates) {
  const result = { PLN: 1.0 };
  if (!rawRates || typeof rawRates !== 'object') return result;
  for (const code of TRACKED_CURRENCIES) {
    if (code === 'PLN') continue;
    const perPln = Number(rawRates[code]);
    if (Number.isFinite(perPln) && perPln > 0) {
      result[code] = Number((1 / perPln).toFixed(8));
    }
  }
  return result;
}

function isoDateFromUnixOrFallback(unixSeconds, fallbackDateStr) {
  if (Number.isFinite(unixSeconds) && unixSeconds > 0) {
    return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
  }
  if (typeof fallbackDateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fallbackDateStr)) {
    return fallbackDateStr;
  }
  return new Date().toISOString().slice(0, 10);
}

/**
 * Fetches latest rates from open.er-api.com (free, no key, covers all 32 currencies),
 * falling back to Frankfurter (ECB data, free, no key) if the primary endpoint fails.
 * Merges with previousRates so no currency disappears on partial fallback responses.
 */
export async function fetchLatestRates({
  fetchImpl = fetch,
  previousRates = null,
  timeoutMs = 10000,
} = {}) {
  // 1) Primary: ExchangeRate-API open endpoint (all 32 currencies, no key).
  try {
    const res = await fetchImpl(PRIMARY_API_URL, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`open.er-api.com HTTP ${res.status}`);
    const data = await res.json();
    if (data?.result !== 'success' || !data?.rates) {
      throw new Error('open.er-api.com invalid payload');
    }
    const rates = invertRatesToPlnMid(data.rates);
    if (Object.keys(rates).length < 10) {
      throw new Error('open.er-api.com returned too few currencies');
    }
    if (previousRates) {
      for (const code of TRACKED_CURRENCIES) {
        if (!rates[code] && previousRates[code] > 0) {
          rates[code] = previousRates[code];
        }
      }
    }
    return {
      source: 'open.er-api.com',
      effectiveDate: isoDateFromUnixOrFallback(data.time_last_update_unix),
      rates,
      fetchedAt: Date.now(),
    };
  } catch (primaryErr) {
    console.warn('Primary API failed, trying Frankfurter fallback:', primaryErr.message);
  }

  // 2) Fallback: Frankfurter (free, no key, ECB official rates).
  const res = await fetchImpl(FRANKFURTER_LATEST_URL, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`frankfurter HTTP ${res.status}`);
  const data = await res.json();
  if (!data?.rates) throw new Error('frankfurter invalid payload');

  const rates = invertRatesToPlnMid(data.rates);
  if (previousRates) {
    for (const code of TRACKED_CURRENCIES) {
      if (!rates[code] && previousRates[code] > 0) {
        rates[code] = previousRates[code];
      }
    }
  }
  if (Object.keys(rates).length < 10) {
    throw new Error('frankfurter returned too few currencies');
  }
  return {
    source: 'api.frankfurter.dev',
    effectiveDate: isoDateFromUnixOrFallback(null, data.date),
    rates,
    fetchedAt: Date.now(),
  };
}

/**
 * Optional one-time backfill of recent daily snapshots from Frankfurter
 * so charts show up to 14 days immediately after deploying a fresh server.
 */
export async function fetchFrankfurterBackfill({
  days = 20,
  fetchImpl = fetch,
  timeoutMs = 12000,
} = {}) {
  const end = new Date();
  const start = new Date(end.getTime() - days * 86400000);
  const startStr = start.toISOString().slice(0, 10);
  const endStr = end.toISOString().slice(0, 10);
  const url = `https://api.frankfurter.dev/v1/${startStr}..${endStr}?base=PLN`;

  const res = await fetchImpl(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`frankfurter backfill HTTP ${res.status}`);
  const data = await res.json();
  const byDate = data?.rates;
  if (!byDate || typeof byDate !== 'object') return [];

  const dates = Object.keys(byDate).sort();
  return dates.map((effectiveDate) => {
    const midRates = invertRatesToPlnMid(byDate[effectiveDate]);
    return {
      effectiveDate,
      fetchedAt: Date.parse(`${effectiveDate}T16:00:00Z`),
      source: 'api.frankfurter.dev',
      rates: midRates,
    };
  });
}
