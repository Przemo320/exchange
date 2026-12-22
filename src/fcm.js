let fcmModule = null;
let fcmReady = false;
let initAttempted = false;
let fcmProjectId = null;
let fcmError = null;

export function isFcmConfigured(env = process.env) {
  return Boolean(env.FIREBASE_SERVICE_ACCOUNT && env.FIREBASE_SERVICE_ACCOUNT.trim());
}

export function getFcmStatus(env = process.env) {
  const configured = isFcmConfigured(env);
  if (configured && !fcmProjectId) {
    try {
      const parsed = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
      if (parsed && typeof parsed.project_id === 'string' && parsed.project_id.trim()) {
        fcmProjectId = parsed.project_id.trim();
      }
    } catch {
      if (!fcmError) fcmError = 'Niepoprawny format JSON w FIREBASE_SERVICE_ACCOUNT.';
    }
  }
  return {
    configured,
    ready: fcmReady,
    projectId: fcmProjectId,
    error: configured ? fcmError : null,
  };
}

export async function initFcm(env = process.env) {
  if (fcmReady) return true;
  if (initAttempted) return false;
  initAttempted = true;

  const rawJson = env.FIREBASE_SERVICE_ACCOUNT;
  if (!rawJson || !rawJson.trim()) {
    console.warn('FCM: Brak FIREBASE_SERVICE_ACCOUNT — powiadomienia push wyłączone (endpoint /api/alerts nadal działa).');
    return false;
  }

  let serviceAccount;
  try {
    serviceAccount = JSON.parse(rawJson);
  } catch {
    fcmError = 'Niepoprawny format JSON w FIREBASE_SERVICE_ACCOUNT.';
    console.error('FCM: Błąd inicjalizacji Firebase:', fcmError);
    return false;
  }

  if (!serviceAccount || typeof serviceAccount !== 'object' ||
      typeof serviceAccount.project_id !== 'string' ||
      typeof serviceAccount.client_email !== 'string' ||
      typeof serviceAccount.private_key !== 'string') {
    fcmError = 'Brakuje wymaganych pól w JSON (project_id, client_email, private_key). Użyj klucza konta usługi, nie google-services.json.';
    console.error('FCM: Błąd inicjalizacji Firebase:', fcmError);
    return false;
  }

  fcmProjectId = serviceAccount.project_id.trim();
  try {
    const mod = await import('firebase-admin');
    const admin = mod.default || mod;
    if (!admin.apps?.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
    }
    fcmModule = admin;
    fcmReady = true;
    fcmError = null;
    console.log('FCM: Połączono z Firebase Cloud Messaging.');
    return true;
  } catch (err) {
    fcmError = 'Nie udało się zainicjować Firebase Admin SDK.';
    console.error('FCM: Błąd inicjalizacji Firebase:', err.code || err.name);
    return false;
  }
}

export function topicForCurrency(code) {
  return `currency_${String(code).toUpperCase()}`;
}

/**
 * Sends a single server-side FCM notification to topic `currency_<CODE>`.
 * All users who favorited that currency receive it with zero PII stored on the server.
 */
export async function sendCurrencyAlertPush(alert, env = process.env) {
  const ready = fcmReady || (await initFcm(env));
  if (!ready || !fcmModule) return false;

  const arrow = alert.direction === 'up' ? '↑' : '↓';
  const sign = alert.changePct >= 0 ? '+' : '';
  const title = `${alert.code} ${arrow} ${sign}${alert.changePct.toFixed(2)}%`;
  const body = `1 ${alert.code} = ${alert.currentMid.toFixed(4)} ${alert.base} (prev: ${alert.previousMid.toFixed(4)})`;

  try {
    await fcmModule.messaging().send({
      topic: topicForCurrency(alert.code),
      notification: { title, body },
      data: {
        type: 'rate_alert',
        id: String(alert.id),
        code: String(alert.code),
        direction: String(alert.direction),
        changePct: String(alert.changePct),
        previousMid: String(alert.previousMid),
        currentMid: String(alert.currentMid),
        base: String(alert.base),
        detectedAt: String(alert.detectedAt),
      },
      android: {
        priority: 'high',
        notification: {
          channelId: 'currency_alerts_channel',
          sound: 'default',
        },
      },
    });
    return true;
  } catch (err) {
    console.error(`FCM send error (${alert.code}):`, err.message);
    return false;
  }
}

/**
 * Sends a test notification from the admin panel to `currency_<CODE>`.
 * Returns structured diagnostics so the admin panel can confirm delivery or show a safe error.
 */
export async function sendTestCurrencyPush({
  code,
  direction = 'up',
  title,
  body,
  currentMid = null,
  env = process.env,
}) {
  const upper = String(code || '').toUpperCase();
  const topic = topicForCurrency(upper);
  const ready = fcmReady || (await initFcm(env));
  if (!ready || !fcmModule) {
    return {
      ok: false,
      topic,
      code: 'fcm/not-configured',
      error: getFcmStatus(env).error || 'Brak skonfigurowanej zmiennej FIREBASE_SERVICE_ACCOUNT.',
    };
  }

  const arrow = direction === 'down' ? '↓' : '↑';
  const safeTitle = (typeof title === 'string' && title.trim())
    ? title.trim().slice(0, 80)
    : `[TEST] ${upper} ${arrow} ${direction === 'down' ? '-1,25%' : '+1,25%'}`;
  const ratePart = Number.isFinite(currentMid) && currentMid > 0
    ? `1 ${upper} = ${currentMid.toFixed(4)} PLN · `
    : '';
  const safeBody = (typeof body === 'string' && body.trim())
    ? body.trim().slice(0, 200)
    : `${ratePart}Test powiadomienia z panelu administratora`;

  const now = Date.now();
  try {
    const messageId = await fcmModule.messaging().send({
      topic,
      notification: { title: safeTitle, body: safeBody },
      data: {
        type: 'test_alert',
        id: `test_${upper}_${now}`,
        code: upper,
        direction: direction === 'down' ? 'down' : 'up',
        title: safeTitle,
        body: safeBody,
        detectedAt: String(now),
      },
      android: {
        priority: 'high',
        notification: {
          channelId: 'currency_alerts_channel',
          sound: 'default',
        },
      },
    });
    return { ok: true, topic, messageId, title: safeTitle, body: safeBody };
  } catch (err) {
    const safeMsg = typeof err?.message === 'string' ? err.message.slice(0, 200) : 'Nieznany błąd FCM.';
    return {
      ok: false,
      topic,
      code: err?.code || 'fcm/send-error',
      error: safeMsg,
    };
  }
}
