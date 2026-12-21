import { TRACKED_CURRENCIES } from './currencies.js';

export const DEFAULT_THRESHOLD_PCT = 1.0;
export const DEFAULT_COOLDOWN_MS = 6 * 3600 * 1000;

/**
 * Compares every tracked currency (except base PLN) against a baseline snapshot.
 * Emits at most one alert per currency+direction per cooldown window.
 */
export function evaluateRateAlerts({
  currentRates,
  baselineRates,
  lastAlertByKey = new Map(),
  now = Date.now(),
  thresholdPct = DEFAULT_THRESHOLD_PCT,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  base = 'PLN',
}) {
  if (!currentRates || !baselineRates) return [];
  const safeThreshold = Number.isFinite(thresholdPct) && thresholdPct > 0
    ? thresholdPct
    : DEFAULT_THRESHOLD_PCT;
  const safeCooldown = Number.isFinite(cooldownMs) && cooldownMs >= 0
    ? cooldownMs
    : DEFAULT_COOLDOWN_MS;

  const alerts = [];
  for (const code of TRACKED_CURRENCIES) {
    if (code === base) continue;
    const currentMid = Number(currentRates[code]);
    const previousMid = Number(baselineRates[code]);
    if (!Number.isFinite(currentMid) || !Number.isFinite(previousMid) || previousMid <= 0 || currentMid <= 0) {
      continue;
    }

    const changePct = ((currentMid - previousMid) / previousMid) * 100;
    if (Math.abs(changePct) < safeThreshold) continue;

    const direction = changePct >= 0 ? 'up' : 'down';
    const key = `${code}_${direction}`;
    const lastDetectedAt = Number(lastAlertByKey.get(key) || 0);
    if (lastDetectedAt > 0 && now - lastDetectedAt < safeCooldown) {
      continue;
    }

    alerts.push({
      id: `${code}_${direction}_${now}`,
      code,
      direction,
      previousMid: Number(previousMid.toFixed(6)),
      currentMid: Number(currentMid.toFixed(6)),
      changePct: Number(changePct.toFixed(2)),
      base,
      detectedAt: now,
    });
  }
  return alerts;
}

/**
 * Computes 24h percentage change map from a baseline snapshot.
 */
export function computeChangesMap(currentRates, baselineRates) {
  const changes = {};
  if (!currentRates) return changes;
  for (const code of TRACKED_CURRENCIES) {
    if (code === 'PLN') {
      changes[code] = 0;
      continue;
    }
    const cur = Number(currentRates[code]);
    const prev = baselineRates ? Number(baselineRates[code]) : 0;
    if (Number.isFinite(cur) && Number.isFinite(prev) && prev > 0) {
      changes[code] = Number((((cur - prev) / prev) * 100).toFixed(2));
    } else {
      changes[code] = null;
    }
  }
  return changes;
}
