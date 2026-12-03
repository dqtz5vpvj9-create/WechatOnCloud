import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import {
  buildTrustedProxyList,
  isHttpsFromRequest,
  resolveClientIpWithTrusted,
} from '../src/proxyTrust.js';

test('isHttpsFromRequest ignores spoofed X-Forwarded-Proto from untrusted peers', () => {
  const trusted = buildTrustedProxyList(['172.18.0.0/16', '10.0.0.10']);
  assert.equal(
    isHttpsFromRequest({ remoteAddress: '203.0.113.5' }, { 'x-forwarded-proto': 'https' }, trusted),
    false,
  );
  assert.equal(
    isHttpsFromRequest({ remoteAddress: '::ffff:192.168.1.50' }, { 'x-forwarded-proto': 'https' }, trusted),
    false,
  );
  // Direct TLS is always HTTPS regardless of peer
  assert.equal(
    isHttpsFromRequest({ remoteAddress: '203.0.113.5', encrypted: true }, {}, trusted),
    true,
  );
});

test('isHttpsFromRequest honors rightmost X-Forwarded-Proto hop from trusted proxies', () => {
  const trusted = buildTrustedProxyList(['172.18.0.0/16']);
  // Loopback proxy (e.g., Tailscale Serve / local nginx)
  assert.equal(
    isHttpsFromRequest({ remoteAddress: '127.0.0.1' }, { 'x-forwarded-proto': 'https' }, trusted),
    true,
  );
  assert.equal(
    isHttpsFromRequest({ remoteAddress: '::ffff:127.0.0.1' }, { 'x-forwarded-proto': 'http' }, trusted),
    false,
  );
  // Trusted Docker subnet proxy
  assert.equal(
    isHttpsFromRequest({ remoteAddress: '::ffff:172.18.0.2' }, { 'x-forwarded-proto': 'https' }, trusted),
    true,
  );
  // Multi-hop: client spoofed 'https', nearest trusted proxy appended 'http' -> must be false
  assert.equal(
    isHttpsFromRequest({ remoteAddress: '172.18.0.2' }, { 'x-forwarded-proto': 'https, http' }, trusted),
    false,
  );
  // Multi-hop: nearest trusted proxy terminated TLS -> rightmost is 'https' -> true
  assert.equal(
    isHttpsFromRequest({ remoteAddress: '172.18.0.2' }, { 'x-forwarded-proto': 'http, https' }, trusted),
    true,
  );
});

test('resolveClientIpWithTrusted matches proxy trust rules consistently', () => {
  const trusted = buildTrustedProxyList(['172.18.0.0/16']);
  assert.deepEqual(
    resolveClientIpWithTrusted({ remoteAddress: '203.0.113.5' }, { 'x-forwarded-for': '1.2.3.4' }, trusted),
    { ip: '203.0.113.5', peer: '203.0.113.5', viaProxy: false },
  );
  assert.deepEqual(
    resolveClientIpWithTrusted({ remoteAddress: '127.0.0.1' }, { 'x-forwarded-for': '9.9.9.9, 100.64.0.14' }, trusted),
    { ip: '100.64.0.14', peer: '127.0.0.1', viaProxy: true },
  );
});

test('Fastify Set-Cookie sets Secure only for trusted HTTPS (login + sliding renewal) even with trustProxy: true', async () => {
  const trusted = buildTrustedProxyList(['172.18.0.0/16']);
  const app = Fastify({ trustProxy: true });
  await app.register(cookie);

  const issueCookie = (req: any, reply: any, value: string) => {
    reply.setCookie('woc_session', value, {
      httpOnly: true,
      secure: isHttpsFromRequest(req.raw.socket as any, req.headers as Record<string, any>, trusted),
      sameSite: 'lax',
      path: '/',
      maxAge: 3600,
    });
  };

  app.post('/login', async (req, reply) => {
    issueCookie(req, reply, 'tok-login');
    return { ok: true };
  });
  app.get('/renew', async (req, reply) => {
    issueCookie(req, reply, 'tok-renew');
    return { ok: true };
  });

  // 1. Trusted loopback proxy with HTTPS -> Secure present on both login and renewal
  const rLoginHttps = await app.inject({
    method: 'POST',
    url: '/login',
    remoteAddress: '127.0.0.1',
    headers: { 'x-forwarded-proto': 'https' },
  });
  assert.match(String(rLoginHttps.headers['set-cookie']), /;\s*Secure\b/i);

  const rRenewHttps = await app.inject({
    method: 'GET',
    url: '/renew',
    remoteAddress: '172.18.0.3',
    headers: { 'x-forwarded-proto': 'https' },
  });
  assert.match(String(rRenewHttps.headers['set-cookie']), /;\s*Secure\b/i);

  // 2. Direct HTTP (no proxy HTTPS) -> Secure absent on both login and renewal
  const rLoginHttp = await app.inject({
    method: 'POST',
    url: '/login',
    remoteAddress: '127.0.0.1',
    headers: { 'x-forwarded-proto': 'http' },
  });
  assert.doesNotMatch(String(rLoginHttp.headers['set-cookie']), /;\s*Secure\b/i);

  // 3. Untrusted direct peer spoofing X-Forwarded-Proto: https -> Secure MUST remain absent
  //    even though Fastify trustProxy: true sets req.protocol === 'https'!
  const rSpoofLogin = await app.inject({
    method: 'POST',
    url: '/login',
    remoteAddress: '203.0.113.9',
    headers: { 'x-forwarded-proto': 'https' },
  });
  assert.doesNotMatch(String(rSpoofLogin.headers['set-cookie']), /;\s*Secure\b/i);

  const rSpoofRenew = await app.inject({
    method: 'GET',
    url: '/renew',
    remoteAddress: '203.0.113.9',
    headers: { 'x-forwarded-proto': 'https' },
  });
  assert.doesNotMatch(String(rSpoofRenew.headers['set-cookie']), /;\s*Secure\b/i);

  await app.close();
});
