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

function hourlySeries(snapshots, code, base) {
  return snapshots.reverse().flatMap(({ fetchedAt, effectiveDate, rates }) => {
    const mid = rates[code] / rates[base];
    return Number.isFinite(mid) && mid > 0
      ? [{ effectiveDate, fetchedAt, mid: Number(mid.toPrecision(12)) }] : [];
  });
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
        mid: Number((codeMid / baseMid).toPrecision(12)),
      });
    }
  }
  return points.slice(-Math.max(1, Math.min(366, days)));
}

export async function createStore(env = process.env) {
  if ((env.RENDER === 'true' || env.RENDER_EXTERNAL_URL) && !env.DATABASE_URL?.trim()) {
    throw new Error('Na Render ustaw DATABASE_URL z osobnego projektu Neon.');
  }
  if (env.DATABASE_URL?.trim()) {
    const { Pool } = await import('pg');
    const pool = new Pool(pgConfig(env.DATABASE_URL));
    pool.on('error', (err) => console.error('PostgreSQL:', err.code || 'connection_error'));
    await pool.query(`
      CREATE TABLE IF NOT EXISTS currency_snapshots (
        id BIGSERIAL PRIMARY KEY,
        fetched_at BIGINT NOT NULL,
        effective_date TEXT NOT NULL,
        source TEXT NOT NULL,
        rates JSONB NOT NULL
      );
      ALTER TABLE currency_snapshots ADD COLUMN IF NOT EXISTS source_at BIGINT;
      ALTER TABLE currency_snapshots ADD COLUMN IF NOT EXISTS quote_meta JSONB;
      CREATE TABLE IF NOT EXISTS currency_sync (
        singleton INTEGER PRIMARY KEY CHECK (singleton=1), attempted_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS currency_archive (effective_date TEXT PRIMARY KEY, rates JSONB NOT NULL);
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
      sourceAt: r.source_at == null ? null : Number(r.source_at),
      effectiveDate: r.effective_date,
      source: r.source,
      rates: r.rates,
      meta: r.quote_meta ?? {},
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
      backend: 'postgresql',
      async lastAttempt() {
        const { rows } = await pool.query('SELECT attempted_at FROM currency_sync WHERE singleton=1');
        return Number(rows[0]?.attempted_at || 0);
      },
      async claimAttempt(now, interval) {
        const result = await pool.query(
          `INSERT INTO currency_sync(singleton, attempted_at) VALUES (1,$1)
           ON CONFLICT(singleton) DO UPDATE SET attempted_at=EXCLUDED.attempted_at
           WHERE currency_sync.attempted_at <= $2`, [now, now - interval]);
        return result.rowCount === 1;
      },
      async saveSnapshot(snap) {
        const conn = await pool.connect();
        try {
          await conn.query('BEGIN');
          await conn.query(
            'INSERT INTO currency_snapshots (fetched_at, effective_date, source, source_at, rates, quote_meta) VALUES ($1,$2,$3,$4,$5,$6)',
            [snap.fetchedAt, snap.effectiveDate, snap.source, snap.sourceAt ?? null, snap.rates, snap.meta ?? {}]);
          await conn.query(
            `INSERT INTO currency_archive(effective_date, rates) VALUES ($1, $2)
             ON CONFLICT(effective_date) DO UPDATE SET rates = EXCLUDED.rates`,
            [snap.effectiveDate, snap.rates]);
          if (snap.history?.length) {
            await conn.query(`INSERT INTO currency_archive(effective_date,rates)
              SELECT entry->>'effectiveDate', entry->'rates' FROM jsonb_array_elements($1::jsonb) entry
              ON CONFLICT DO NOTHING`, [JSON.stringify(snap.history)]);
          }
          await conn.query('COMMIT');
        } catch (e) {
          await conn.query('ROLLBACK');
          throw e;
        } finally { conn.release(); }
      },
      async getLatestSnapshot() {
        const { rows } = await pool.query('SELECT * FROM currency_snapshots ORDER BY fetched_at DESC LIMIT 1');
        return rowToSnap(rows[0]);
      },
      async getSnapshotCount() {
        const { rows } = await pool.query('SELECT COUNT(*)::int AS cnt FROM currency_snapshots');
        return rows[0]?.cnt ?? 0;
      },
      async getAlertStats() {
        const { rows } = await pool.query(
          `SELECT COUNT(*)::int AS total,
                  COALESCE(SUM(CASE WHEN pushed THEN 1 ELSE 0 END), 0)::int AS pushed
           FROM currency_alerts`,
        );
        return {
          total: rows[0]?.total ?? 0,
          pushed: rows[0]?.pushed ?? 0,
        };
      },
      async getBaselineSnapshot(targetMs, source) {
        const { rows } = await pool.query(
          `SELECT * FROM currency_snapshots WHERE fetched_at BETWEEN $1 AND $2 AND source=$3
           ORDER BY ABS(fetched_at - $4::bigint) LIMIT 1`,
          [targetMs - 1800000, targetMs + 1800000, source, targetMs]);
        return rowToSnap(rows[0]);
      },
      async getHourlySeries(code, base, endMs) {
        const { rows } = await pool.query(
          'SELECT * FROM currency_snapshots WHERE fetched_at BETWEEN $1 AND $2 ORDER BY fetched_at DESC LIMIT 25',
          [endMs - 86400000, endMs]);
        return hourlySeries(rows.map(rowToSnap), code, base);
      },
      async getHistorySeries(code, base, days = 14) {
        const { rows } = await pool.query(
          `SELECT DISTINCT ON (effective_date) effective_date, fetched_at, rates FROM (
             SELECT effective_date, fetched_at, rates FROM currency_snapshots
             UNION ALL SELECT effective_date, 0, rates FROM currency_archive
           ) all_rates ORDER BY effective_date DESC, fetched_at DESC LIMIT $1`, [days]);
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
      async prune(snapshotsBeforeMs, alertsBeforeMs, archiveBeforeMs = snapshotsBeforeMs) {
        await pool.query('DELETE FROM currency_snapshots WHERE fetched_at < $1', [snapshotsBeforeMs]);
        await pool.query('DELETE FROM currency_archive WHERE effective_date < $1', [new Date(archiveBeforeMs).toISOString().slice(0,10)]);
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
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS currency_sync (
      singleton INTEGER PRIMARY KEY CHECK (singleton=1), attempted_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS currency_archive (effective_date TEXT PRIMARY KEY, rates TEXT NOT NULL);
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

  if (!db.prepare('PRAGMA table_info(currency_snapshots)').all().some(col => col.name === 'source_at')) {
    db.exec('ALTER TABLE currency_snapshots ADD COLUMN source_at INTEGER');
  }
  if (!db.prepare('PRAGMA table_info(currency_snapshots)').all().some(col => col.name === 'quote_meta')) {
    db.exec('ALTER TABLE currency_snapshots ADD COLUMN quote_meta TEXT');
  }
  const attempt = db.prepare('SELECT attempted_at FROM currency_sync WHERE singleton=1');
  const claim = db.prepare(`INSERT INTO currency_sync(singleton,attempted_at) VALUES (1,?)
    ON CONFLICT(singleton) DO UPDATE SET attempted_at=excluded.attempted_at WHERE attempted_at <= ?`);
  const insSnap = db.prepare('INSERT INTO currency_snapshots (fetched_at, effective_date, source, source_at, rates, quote_meta) VALUES (?, ?, ?, ?, ?, ?)');
  const insDay = db.prepare('INSERT OR IGNORE INTO currency_archive(effective_date,rates) VALUES (?,?)');
  const upsertDay = db.prepare('INSERT INTO currency_archive(effective_date,rates) VALUES (?,?) ON CONFLICT(effective_date) DO UPDATE SET rates=excluded.rates');
  const selLatest = db.prepare('SELECT * FROM currency_snapshots ORDER BY fetched_at DESC LIMIT 1');
  const selCount = db.prepare('SELECT COUNT(*) AS cnt FROM currency_snapshots');
  const selBase = db.prepare('SELECT * FROM currency_snapshots WHERE fetched_at BETWEEN ? AND ? AND source=? ORDER BY ABS(fetched_at - ?) LIMIT 1');
  const selHistory = db.prepare(`SELECT effective_date, fetched_at, rates FROM (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY effective_date ORDER BY fetched_at DESC) AS rank FROM (
      SELECT effective_date, fetched_at, rates FROM currency_snapshots
      UNION ALL SELECT effective_date, 0 AS fetched_at, rates FROM currency_archive
    )
  ) WHERE rank=1 ORDER BY effective_date DESC LIMIT ?`);
  const selLastAlerts = db.prepare('SELECT code, direction, MAX(detected_at) AS last_at FROM currency_alerts GROUP BY code, direction');
  const insAlert = db.prepare('INSERT OR IGNORE INTO currency_alerts (id, code, direction, previous_mid, current_mid, change_pct, base, detected_at, pushed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const delSnaps = db.prepare('DELETE FROM currency_snapshots WHERE fetched_at < ?');
  const delAlerts = db.prepare('DELETE FROM currency_alerts WHERE detected_at < ?');

  const rowToSnap = (r) => r ? ({
    fetchedAt: Number(r.fetched_at),
    effectiveDate: r.effective_date,
    source: r.source,
    sourceAt: r.source_at == null ? null : Number(r.source_at),
    rates: JSON.parse(r.rates),
    meta: JSON.parse(r.quote_meta ?? '{}'),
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
    backend: 'sqlite',
    lastAttempt() { return Number(attempt.get()?.attempted_at ?? 0); },
    claimAttempt(now, interval) { return claim.run(now, now - interval).changes === 1; },
    saveSnapshot(snap) {
      db.exec('BEGIN IMMEDIATE');
      try {
        insSnap.run(snap.fetchedAt, snap.effectiveDate, snap.source, snap.sourceAt ?? null, JSON.stringify(snap.rates), JSON.stringify(snap.meta ?? {}));
        upsertDay.run(snap.effectiveDate, JSON.stringify(snap.rates));
        for (const day of snap.history || []) insDay.run(day.effectiveDate, JSON.stringify(day.rates));
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    getLatestSnapshot() { return rowToSnap(selLatest.get()); },
    getSnapshotCount() { return Number(selCount.get()?.cnt ?? 0); },
    getAlertStats() {
      const r = db.prepare(
        'SELECT COUNT(*) AS total, COALESCE(SUM(pushed), 0) AS pushed FROM currency_alerts',
      ).get();
      return { total: Number(r?.total ?? 0), pushed: Number(r?.pushed ?? 0) };
    },
    getBaselineSnapshot(targetMs, source) {
      return rowToSnap(selBase.get(targetMs - 1800000, targetMs + 1800000, source, targetMs));
    },
    getHourlySeries(code, base, endMs) {
      const rows = db.prepare('SELECT * FROM currency_snapshots WHERE fetched_at BETWEEN ? AND ? ORDER BY fetched_at DESC LIMIT 25')
        .all(endMs - 86400000, endMs);
      return hourlySeries(rows.map(rowToSnap), code, base);
    },
    getHistorySeries(code, base, days = 14) {
      return buildDailySeries(selHistory.all(days).map(rowToSnap), code, base, days);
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
    prune(snapshotsBeforeMs, alertsBeforeMs, archiveBeforeMs = snapshotsBeforeMs) {
      delSnaps.run(snapshotsBeforeMs);
      db.prepare('DELETE FROM currency_archive WHERE effective_date < ?').run(new Date(archiveBeforeMs).toISOString().slice(0,10));
      delAlerts.run(alertsBeforeMs);
    },
    close() {
      db.close();
    },
  };
}
