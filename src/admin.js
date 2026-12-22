import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const SESSION_MS = 8 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_FAILS = 10;
const MAX_SESSIONS = 64;
const MAX_RATE_KEYS = 1000;

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

export function constantEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}

export function readCookie(req, name) {
  const header = req.headers?.cookie;
  if (!header || typeof header !== 'string') return '';
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0 || part.slice(0, at).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(at + 1).trim()); } catch { return ''; }
  }
  return '';
}

export function isSecureRequest(req) {
  if (req.socket?.encrypted) return true;
  const proto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

export function readJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Żądanie jest zbyt duże.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('Oczekiwano obiektu JSON.'), { status: 400 }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Niepoprawny JSON.'), { status: 400 }));
      }
    });
    req.on('error', () => reject(Object.assign(new Error('Błąd odczytu żądania.'), { status: 400 })));
  });
}

export function createAdminAuth(env = process.env) {
  const sessions = new Map();
  const attempts = new Map();

  function getConfig() {
    const adminToken = (env.ADMIN_TOKEN || '').trim();
    const adminPassword = typeof env.ADMIN_PASSWORD === 'string' ? env.ADMIN_PASSWORD : '';
    const adminUsername = String(env.ADMIN_USERNAME || 'admin').trim() || 'admin';
    const hasPassword = adminPassword.length >= 12 && adminPassword.length <= 128;
    const hasToken = adminToken.length > 0;
    return {
      adminToken,
      adminPassword,
      adminUsername,
      hasPassword,
      hasToken,
      configured: hasPassword || hasToken,
      mode: hasPassword && hasToken ? 'both' : hasPassword ? 'password' : hasToken ? 'token' : 'none',
    };
  }

  function clientKey(req) {
    const forwarded = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
    return forwarded || req.socket?.remoteAddress || 'unknown';
  }

  function pruneAttempts(now) {
    for (const [key, entry] of attempts) {
      if (now >= entry.resetAt) attempts.delete(key);
    }
    while (attempts.size > MAX_RATE_KEYS) attempts.delete(attempts.keys().next().value);
  }

  function isRateLimited(req) {
    const now = Date.now();
    pruneAttempts(now);
    const entry = attempts.get(clientKey(req));
    return Boolean(entry && now < entry.resetAt && entry.count >= RATE_MAX_FAILS);
  }

  function recordFailure(req) {
    const now = Date.now();
    const key = clientKey(req);
    const prev = attempts.get(key);
    if (!prev || now >= prev.resetAt) {
      attempts.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    } else {
      prev.count += 1;
    }
  }

  function clearFailures(req) {
    attempts.delete(clientKey(req));
  }

  function pruneSessions(now) {
    for (const [hash, s] of sessions) {
      if (now >= s.expiresAt) sessions.delete(hash);
    }
    while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  }

  function cookieName(req) {
    return isSecureRequest(req) ? '__Host-ex_admin' : 'ex_admin';
  }

  function cookieHeader(req, value, maxAgeSec) {
    const parts = [
      `${cookieName(req)}=${encodeURIComponent(value)}`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      `Max-Age=${maxAgeSec}`,
    ];
    if (isSecureRequest(req)) parts.push('Secure');
    return parts.join('; ');
  }

  function readSession(req) {
    const now = Date.now();
    pruneSessions(now);
    const token = readCookie(req, cookieName(req));
    if (!/^[a-f0-9]{64}$/.test(token)) return null;
    const tokenHash = sha256(token);
    const session = sessions.get(tokenHash);
    if (!session || now >= session.expiresAt) {
      sessions.delete(tokenHash);
      return null;
    }
    const cfg = getConfig();
    if (!cfg.configured || session.credFingerprint !== sha256(`${cfg.adminUsername}|${cfg.adminPassword}|${cfg.adminToken}`)) {
      sessions.delete(tokenHash);
      return null;
    }
    return {
      tokenHash,
      username: session.username,
      expiresAt: session.expiresAt,
      csrfToken: sha256('ex-admin-csrf:' + token),
    };
  }

  function isBearerValid(req) {
    const cfg = getConfig();
    if (!cfg.hasToken) return false;
    const auth = req.headers?.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return false;
    return constantEqual(auth.slice(7), cfg.adminToken);
  }

  function authorize(req, { requireCsrf = false } = {}) {
    const cfg = getConfig();
    if (!cfg.configured) {
      return { ok: false, status: 503, error: 'Panel administratora nie jest skonfigurowany. Ustaw ADMIN_TOKEN lub ADMIN_PASSWORD.' };
    }
    if (isBearerValid(req)) {
      return { ok: true, via: 'bearer', username: 'api-token', session: null };
    }
    const session = readSession(req);
    if (!session) {
      return { ok: false, status: 401, error: 'Zaloguj się jako administrator.' };
    }
    if (requireCsrf) {
      const supplied = String(req.headers?.['x-csrf-token'] || '');
      if (!constantEqual(supplied, session.csrfToken)) {
        return { ok: false, status: 403, error: 'Odśwież panel administratora i spróbuj ponownie.' };
      }
    }
    return { ok: true, via: 'session', username: session.username, session };
  }

  function login(req, body) {
    const cfg = getConfig();
    if (!cfg.configured) {
      return { ok: false, status: 503, error: 'Ustaw ADMIN_TOKEN lub ADMIN_PASSWORD w zmiennych środowiskowych serwera.' };
    }
    if (isRateLimited(req)) {
      return { ok: false, status: 429, error: 'Za dużo prób logowania. Spróbuj ponownie za kilkanaście minut.' };
    }
    const username = typeof body?.username === 'string' ? body.username.trim() : '';
    const secret = typeof body?.password === 'string'
      ? body.password
      : typeof body?.token === 'string' ? body.token : '';

    if (!secret || secret.length > 256 || username.length > 64) {
      recordFailure(req);
      return { ok: false, status: 401, error: 'Nieprawidłowe dane logowania.' };
    }

    const passwordMatch = cfg.hasPassword &&
      constantEqual(username, cfg.adminUsername) &&
      constantEqual(secret, cfg.adminPassword);
    const tokenMatch = cfg.hasToken && constantEqual(secret.trim(), cfg.adminToken);

    if (!passwordMatch && !tokenMatch) {
      recordFailure(req);
      return { ok: false, status: 401, error: 'Nieprawidłowy login, hasło lub token administratora.' };
    }

    clearFailures(req);
    const prev = readCookie(req, cookieName(req));
    if (/^[a-f0-9]{64}$/.test(prev)) sessions.delete(sha256(prev));

    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    const expiresAt = now + SESSION_MS;
    const displayUser = passwordMatch ? cfg.adminUsername : 'Administrator';
    sessions.set(sha256(token), {
      username: displayUser,
      expiresAt,
      credFingerprint: sha256(`${cfg.adminUsername}|${cfg.adminPassword}|${cfg.adminToken}`),
    });
    pruneSessions(now);

    return {
      ok: true,
      status: 200,
      cookie: cookieHeader(req, token, Math.floor(SESSION_MS / 1000)),
      payload: {
        ok: true,
        username: displayUser,
        expiresAt,
        csrfToken: sha256('ex-admin-csrf:' + token),
      },
    };
  }

  function logout(req) {
    const session = readSession(req);
    if (session) sessions.delete(session.tokenHash);
    return cookieHeader(req, '', 0);
  }

  return {
    getConfig,
    readSession,
    authorize,
    login,
    logout,
  };
}
