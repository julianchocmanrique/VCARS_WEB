import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createGateway } from './gateway.mjs';

const key = 'a'.repeat(64), origin = 'https://www.viralcoproducciones.com';
async function setup(t, { accessMode = 'review-link', authenticatedApi = false } = {}) {
  const upstream = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (authenticatedApi && req.url.startsWith('/vcars/api/backend/') && req.headers.authorization !== 'Bearer test-session') {
      res.writeHead(401); res.end(JSON.stringify({ error: 'Session required' })); return;
    }
    res.end(JSON.stringify({ path: req.url, cookie: req.headers.cookie, host: req.headers['x-forwarded-host'] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const gateway = createGateway({ key: accessMode === 'review-link' ? key : undefined, origin, accessMode, upstreamHost: '127.0.0.1', upstreamPort: upstream.address().port });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => { gateway.closeAllConnections(); gateway.close(); upstream.closeAllConnections(); upstream.close(); });
  return 'http://127.0.0.1:' + gateway.address().port;
}
test('requires a strong review key and HTTPS', () => {
  assert.throws(() => createGateway({ key: '1234', origin }));
  assert.throws(() => createGateway({ key, origin: 'http://example.com' }));
  assert.throws(() => createGateway({ origin, accessMode: 'public' }));
  assert.throws(() => createGateway({ origin: 'http://example.com', accessMode: 'app-login' }));
});
test('blocks anonymous access to application and evidence', async t => {
  const base = await setup(t);
  for (const path of ['/vcars/', '/vcars/api/backend/service-orders/assets/test/']) assert.equal((await fetch(base + path)).status, 403);
});
test('private link establishes a VCARS-only secure cookie without expiry of the link', async t => {
  const base = await setup(t);
  const response = await fetch(base + '/vcars/acceso/' + key, { redirect: 'manual' });
  assert.equal(response.status, 303); assert.equal(response.headers.get('location'), '/vcars/');
  assert.match(response.headers.get('set-cookie'), /Path=\/vcars\/; HttpOnly; Secure; SameSite=Lax/);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
});
test('rejects invalid review links', async t => {
  const base = await setup(t);
  assert.equal((await fetch(base + '/vcars/acceso/wrong')).status, 403);
});
test('does not proxy Viralco pages or unrelated applications', async t => {
  const base = await setup(t);
  for (const path of ['/', '/kaptura/', '/vcars-other/']) assert.equal((await fetch(base + path, { headers: { cookie: `__Secure-vcars_preview=${key}` } })).status, 404);
});
test('strips the gateway cookie but preserves the app session and query', async t => {
  const base = await setup(t);
  const response = await fetch(base + '/vcars/orden-servicio/?plate=VCS701&startStep=2', { headers: { cookie: `__Secure-vcars_preview=${key}; api_session=example` } });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.path, '/vcars/orden-servicio/?plate=VCS701&startStep=2');
  assert.doesNotMatch(data.cookie, /vcars_preview/); assert.match(data.cookie, /api_session=example/);
  assert.equal(data.host, 'www.viralcoproducciones.com');
});
test('rejects cross-origin writes even with a review cookie', async t => {
  const base = await setup(t);
  const response = await fetch(base + '/vcars/api/backend/test/', { method: 'POST', headers: { cookie: `__Secure-vcars_preview=${key}`, origin: 'https://unrelated.example' } });
  assert.equal(response.status, 403);
});
test('allows same-origin writes for the existing app authentication to handle', async t => {
  const base = await setup(t);
  const response = await fetch(base + '/vcars/api/backend/test/', { method: 'POST', headers: { cookie: `__Secure-vcars_preview=${key}`, origin } });
  assert.equal(response.status, 200);
});

test('normal links open without a review cookie on a fresh browser', async t => {
  const base = await setup(t, { accessMode: 'app-login' });
  for (const path of ['/vcars/', '/vcars/login/', '/vcars/home/', '/vcars/_next/static/test.js']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
  }
  assert.equal((await fetch(base + '/vcars/login/', { method: 'HEAD' })).status, 200);
});

test('app login mode preserves API authentication and never elevates the old review key to a session', async t => {
  const base = await setup(t, { accessMode: 'app-login', authenticatedApi: true });
  for (const path of ['contracts', 'vehicles', 'service-orders/assets/test']) {
    const url = base + '/vcars/api/backend/' + path;
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { cookie: `__Secure-vcars_preview=${key}` } })).status, 401);
    assert.equal((await fetch(url, { headers: { authorization: 'Bearer test-session' } })).status, 200);
  }
});

test('old shared links redirect to the normal application without setting a review cookie', async t => {
  const base = await setup(t, { accessMode: 'app-login' });
  for (const path of [key, key + '/', 'expired?redirect=https://unrelated.example']) {
    const response = await fetch(base + '/vcars/acceso/' + path, { redirect: 'manual' });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/vcars/');
    assert.equal(response.headers.get('set-cookie'), null);
  }
});

test('missing or stale review cookies cannot block login and do not affect the photo session', async t => {
  const base = await setup(t, { accessMode: 'app-login' });
  const response = await fetch(base + '/vcars/login/', { headers: { cookie: '__Secure-vcars_preview=expired; vcars_asset_session=test-session' } });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.doesNotMatch(data.cookie, /vcars_preview/);
  assert.match(data.cookie, /vcars_asset_session=test-session/);
});

test('app login mode retains origin and routing isolation', async t => {
  const base = await setup(t, { accessMode: 'app-login' });
  const url = base + '/vcars/api/backend/auth/login/';
  for (const headers of [{ origin: 'https://unrelated.example' }, { origin, 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await fetch(url, { method: 'POST', headers })).status, 403);
  }
  assert.equal((await fetch(url, { method: 'POST', headers: { origin } })).status, 200);
  for (const path of ['/', '/kaptura/', '/tornirepuestos/', '/vcars-other/']) assert.equal((await fetch(base + path)).status, 404);
});
