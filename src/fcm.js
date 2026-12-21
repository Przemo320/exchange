let fcmModule = null;
let fcmReady = false;
let initAttempted = false;

export function isFcmConfigured(env = process.env) {
  return Boolean(env.FIREBASE_SERVICE_ACCOUNT && env.FIREBASE_SERVICE_ACCOUNT.trim());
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

  try {
    const mod = await import('firebase-admin');
    const admin = mod.default || mod;
    const serviceAccount = JSON.parse(rawJson);
    if (!admin.apps?.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
    }
    fcmModule = admin;
    fcmReady = true;
    console.log('FCM: Połączono z Firebase Cloud Messaging.');
    return true;
  } catch (err) {
    console.error('FCM: Błąd inicjalizacji Firebase:', err.message);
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
