import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

function pgConfig(raw) {
  const url = URL.parse(raw);
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.pathname.length < 2) {
    throw new Error('Niepoprawny adres PostgreSQL w DATABASE_URL.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const secure = !local || ['require', 'verify-ca', 'verify-full'].includes(url.searchParams.get('sslmode'));
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    ssl: secure ? { rejectUnauthorized: true } : false,
    enableChannelBinding: secure,
    max: 5,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 20000,
    application_name: 'exchangerates-server',
  };
}

function buildDailySeries(snapshots, code, base, days) {
  const byDate = new Map();
  for (const snap of snapshots) {
    if (!snap?.effectiveDate || !snap?.rates) continue;
    const prev = byDate.get(snap.effectiveDate);
    if (!prev || snap.fetchedAt >= prev.fetchedAt) {
      byDate.set(snap.effectiveDate, snap);
    }
  }
  const sortedDates = [...byDate.keys()].sort();
  const points = [];
  for (const effectiveDate of sortedDates) {
    const rates = byDate.get(effectiveDate).rates;
    const codeMid = code === 'PLN' ? 1.0 : Number(rates[code]);
    const baseMid = base === 'PLN' ? 1.0 : Number(rates[base]);
    if (Number.isFinite(codeMid) && Number.isFinite(baseMid) && codeMid > 0 && baseMid > 0) {
      points.push({
        effectiveDate,
        mid: Number((codeMid / baseMid).toFixed(6)),
      });
    }
  }
  return points.slice(-Math.max(1, Math.min(90, days)));
}

export async function createStore(env = process.env) {
  if (env.DATABASE_URL) {
    const { Pool } = await import('pg');
    const pool = new Pool(pgConfig(env.DATABASE_URL));
    await pool.query(`
      CREATE TABLE IF NOT EXISTS currency_snapshots (
        id BIGSERIAL PRIMARY KEY,
        fetched_at BIGINT NOT NULL,
        effective_date TEXT NOT NULL,
        source TEXT NOT NULL,
        rates JSONB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_currency_snapshots_fetched_at ON currency_snapshots(fetched_at DESC);
      CREATE TABLE IF NOT EXISTS currency_alerts (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        direction TEXT NOT NULL,
        previous_mid DOUBLE PRECISION NOT NULL,
        current_mid DOUBLE PRECISION NOT NULL,
        change_pct DOUBLE PRECISION NOT NULL,
        base TEXT NOT NULL,
        detected_at BIGINT NOT NULL,
        pushed BOOLEAN NOT NULL DEFAULT FALSE
      );
      CREATE INDEX IF NOT EXISTS idx_currency_alerts_detected_at ON currency_alerts(detected_at DESC);
    `);

    const rowToSnap = (r) => r ? ({
      fetchedAt: Number(r.fetched_at),
      effectiveDate: r.effective_date,
      source: r.source,
      rates: r.rates,
    }) : null;

    const rowToAlert = (r) => ({
      id: r.id,
      code: r.code,
      direction: r.direction,
      previousMid: Number(r.previous_mid),
      currentMid: Number(r.current_mid),
      changePct: Number(r.change_pct),
      base: r.base,
      detectedAt: Number(r.detected_at),
      pushed: Boolean(r.pushed),
    });

    return {
      async saveSnapshot(snap) {
        await pool.query(
          'INSERT INTO currency_snapshots (fetched_at, effective_date, source, rates) VALUES ($1, $2, $3, $4)',
          [snap.fetchedAt, snap.effectiveDate, snap.source, snap.rates],
        );
      },
      async getLatestSnapshot() {
        const { rows } = await pool.query(
          'SELECT fetched_at, effective_date, source, rates FROM currency_snapshots ORDER BY fetched_at DESC LIMIT 1',
        );
        return rowToSnap(rows[0]);
      },
      async getSnapshotCount() {
        const { rows } = await pool.query('SELECT COUNT(*)::int AS cnt FROM currency_snapshots');
        return rows[0]?.cnt ?? 0;
      },
      async getBaselineSnapshot(targetMs, beforeMs) {
        const { rows } = await pool.query(
          'SELECT fetched_at, effective_date, source, rates FROM currency_snapshots WHERE fetched_at <= $1 ORDER BY fetched_at DESC LIMIT 1',
          [targetMs],
        );
        if (rows[0]) return rowToSnap(rows[0]);
        const fallback = await pool.query(
          'SELECT fetched_at, effective_date, source, rates FROM currency_snapshots WHERE fetched_at < $1 ORDER BY fetched_at ASC LIMIT 1',
          [beforeMs],
        );
        return rowToSnap(fallback.rows[0]);
      },
      async getHistorySeries(code, base, days = 14) {
        const sinceMs = Date.now() - Math.max(days + 10, 30) * 86400000;
        const { rows } = await pool.query(
          'SELECT fetched_at, effective_date, source, rates FROM currency_snapshots WHERE fetched_at >= $1 ORDER BY fetched_at ASC',
          [sinceMs],
        );
        return buildDailySeries(rows.map(rowToSnap), code, base, days);
      },
      async getLastAlertTimestamps() {
        const { rows } = await pool.query(
          'SELECT code, direction, MAX(detected_at) AS last_at FROM currency_alerts GROUP BY code, direction',
        );
        const map = new Map();
        for (const r of rows) map.set(`${r.code}_${r.direction}`, Number(r.last_at));
        return map;
      },
      async saveAlert(alert, pushed = false) {
        await pool.query(
          `INSERT INTO currency_alerts (id, code, direction, previous_mid, current_mid, change_pct, base, detected_at, pushed)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
          [alert.id, alert.code, alert.direction, alert.previousMid, alert.currentMid, alert.changePct, alert.base, alert.detectedAt, pushed],
        );
      },
      async getAlerts({ codes = null, since = 0, limit = 50 } = {}) {
        const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
        const params = [Number(since) || 0];
        let sql = 'SELECT * FROM currency_alerts WHERE detected_at > $1';
        if (codes && codes.length > 0) {
          params.push(codes);
          sql += ` AND code = ANY($${params.length})`;
        }
        params.push(safeLimit);
        sql += ` ORDER BY detected_at DESC LIMIT $${params.length}`;
        const { rows } = await pool.query(sql, params);
        return rows.map(rowToAlert);
      },
      async prune(snapshotsBeforeMs, alertsBeforeMs) {
        await pool.query('DELETE FROM currency_snapshots WHERE fetched_at < $1', [snapshotsBeforeMs]);
        await pool.query('DELETE FROM currency_alerts WHERE detected_at < $1', [alertsBeforeMs]);
      },
      close: () => pool.end(),
    };
  }

  // Zero-dependency SQLite backend for local development & tests (Node 22.13+).
  const { DatabaseSync } = await import('node:sqlite');
  const file = env.SQLITE_PATH || 'data/rates.sqlite';
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS currency_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fetched_at INTEGER NOT NULL,
      effective_date TEXT NOT NULL,
      source TEXT NOT NULL,
      rates TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_snapshots_fetched_at ON currency_snapshots(fetched_at DESC);
    CREATE TABLE IF NOT EXISTS currency_alerts (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      direction TEXT NOT NULL,
      previous_mid REAL NOT NULL,
      current_mid REAL NOT NULL,
      change_pct REAL NOT NULL,
      base TEXT NOT NULL,
      detected_at INTEGER NOT NULL,
      pushed INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_alerts_detected_at ON currency_alerts(detected_at DESC);
  `);

  const insSnap = db.prepare('INSERT INTO currency_snapshots (fetched_at, effective_date, source, rates) VALUES (?, ?, ?, ?)');
  const selLatest = db.prepare('SELECT fetched_at, effective_date, source, rates FROM currency_snapshots ORDER BY fetched_at DESC LIMIT 1');
  const selCount = db.prepare('SELECT COUNT(*) AS cnt FROM currency_snapshots');
  const selBaseTarget = db.prepare('SELECT fetched_at, effective_date, source, rates FROM currency_snapshots WHERE fetched_at <= ? ORDER BY fetched_at DESC LIMIT 1');
  const selBaseOldest = db.prepare('SELECT fetched_at, effective_date, source, rates FROM currency_snapshots WHERE fetched_at < ? ORDER BY fetched_at ASC LIMIT 1');
  const selHistory = db.prepare('SELECT fetched_at, effective_date, source, rates FROM currency_snapshots WHERE fetched_at >= ? ORDER BY fetched_at ASC');
  const selLastAlerts = db.prepare('SELECT code, direction, MAX(detected_at) AS last_at FROM currency_alerts GROUP BY code, direction');
  const insAlert = db.prepare('INSERT OR IGNORE INTO currency_alerts (id, code, direction, previous_mid, current_mid, change_pct, base, detected_at, pushed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const delSnaps = db.prepare('DELETE FROM currency_snapshots WHERE fetched_at < ?');
  const delAlerts = db.prepare('DELETE FROM currency_alerts WHERE detected_at < ?');

  const rowToSnap = (r) => r ? ({
    fetchedAt: Number(r.fetched_at),
    effectiveDate: r.effective_date,
    source: r.source,
    rates: JSON.parse(r.rates),
  }) : null;

  const rowToAlert = (r) => ({
    id: r.id,
    code: r.code,
    direction: r.direction,
    previousMid: Number(r.previous_mid),
    currentMid: Number(r.current_mid),
    changePct: Number(r.change_pct),
    base: r.base,
    detectedAt: Number(r.detected_at),
    pushed: Boolean(r.pushed),
  });

  return {
    saveSnapshot(snap) {
      insSnap.run(snap.fetchedAt, snap.effectiveDate, snap.source, JSON.stringify(snap.rates));
    },
    getLatestSnapshot() {
      return rowToSnap(selLatest.get());
    },
    getSnapshotCount() {
      return Number(selCount.get()?.cnt ?? 0);
    },
    getBaselineSnapshot(targetMs, beforeMs) {
      return rowToSnap(selBaseTarget.get(targetMs) || selBaseOldest.get(beforeMs));
    },
    getHistorySeries(code, base, days = 14) {
      const sinceMs = Date.now() - Math.max(days + 10, 30) * 86400000;
      const rows = selHistory.all(sinceMs).map(rowToSnap);
      return buildDailySeries(rows, code, base, days);
    },
    getLastAlertTimestamps() {
      const map = new Map();
      for (const r of selLastAlerts.all()) {
        map.set(`${r.code}_${r.direction}`, Number(r.last_at));
      }
      return map;
    },
    saveAlert(alert, pushed = false) {
      insAlert.run(
        alert.id, alert.code, alert.direction,
        alert.previousMid, alert.currentMid, alert.changePct,
        alert.base, alert.detectedAt, pushed ? 1 : 0,
      );
    },
    getAlerts({ codes = null, since = 0, limit = 50 } = {}) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      const safeSince = Number(since) || 0;
      if (codes && codes.length > 0) {
        const placeholders = codes.map(() => '?').join(',');
        const stmt = db.prepare(
          `SELECT * FROM currency_alerts WHERE detected_at > ? AND code IN (${placeholders}) ORDER BY detected_at DESC LIMIT ?`,
        );
        return stmt.all(safeSince, ...codes, safeLimit).map(rowToAlert);
      }
      const stmt = db.prepare(
        'SELECT * FROM currency_alerts WHERE detected_at > ? ORDER BY detected_at DESC LIMIT ?',
      );
      return stmt.all(safeSince, safeLimit).map(rowToAlert);
    },
    prune(snapshotsBeforeMs, alertsBeforeMs) {
      delSnaps.run(snapshotsBeforeMs);
      delAlerts.run(alertsBeforeMs);
    },
    close() {
      db.close();
    },
  };
}
