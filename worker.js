const BACKEND_PATHS = ['/api/', '/healthz', '/ws', '/media/', '/cover/', '/r/'];

function isBackendRequest(url) {
  return BACKEND_PATHS.some((path) => url.pathname === path || url.pathname.startsWith(path));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!isBackendRequest(url)) return env.ASSETS.fetch(request);

    const origin = String(env.BACKEND_ORIGIN || '').replace(/\/+$/, '');
    if (!origin) {
      return new Response('BACKEND_ORIGIN is not configured', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }

    const upstream = new URL(`${origin}${url.pathname}${url.search}`);
    const headers = new Headers(request.headers);
    headers.set('x-forwarded-host', url.host);
    return fetch(new Request(upstream, { method: request.method, headers, body: request.body, redirect: 'manual' }));
  },
};
