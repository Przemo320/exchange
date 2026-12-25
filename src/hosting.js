export function publicOrigin(env = process.env) {
  const url = URL.parse(
    env.PUBLIC_URL ||
      env.RENDER_EXTERNAL_URL ||
      'https://exchange.passionateprogrammers.pl',
  );
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))
    )
  ) {
    throw new Error('PUBLIC_URL musi być adresem HTTPS bez ścieżki.');
  }
  return url.origin;
}

export function startSelfPing(origin, env = process.env, send = fetch) {
  const host = new URL(origin).hostname;
  const enabled =
    env.SELF_PING ??
    String(Boolean(env.RENDER || env.RENDER_EXTERNAL_URL || host.endsWith('.onrender.com')));
  if (enabled !== 'true' || !origin.startsWith('https://')) return () => {};
  const endpoint = new URL('/ping', origin);
  let pending;
  let healthy = false;
  async function ping() {
    if (pending) return;
    pending = new AbortController();
    try {
      const response = await send(endpoint, {
        signal: AbortSignal.any([pending.signal, AbortSignal.timeout(15000)]),
        redirect: 'error',
        cache: 'no-store',
      });
      if (response.status !== 200 || (await response.text()) !== 'OK') {
        throw new Error('ping');
      }
      if (!healthy) console.log('Self-ping OK');
      healthy = true;
    } catch {
      healthy = false;
      if (!pending?.signal.aborted) {
        console.warn('Self-ping failed. Check PUBLIC_URL and Render logs.');
      }
    } finally {
      pending = null;
    }
  }
  console.log('Self-ping enabled (5 min)');
  const first = setTimeout(ping, 30000);
  const timer = setInterval(ping, 5 * 60000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
    pending?.abort();
  };
}
