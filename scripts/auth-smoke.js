import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const audience = 'https://api.tomato-live.test';
const roleClaim = 'https://tomato-live.example/role';
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'local-test-key', alg: 'RS256', use: 'sig' };
const jwksServer = http.createServer((req, res) => {
  if (req.url !== '/.well-known/jwks.json') {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=60' });
  res.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise(resolve => jwksServer.listen(0, '127.0.0.1', resolve));
const jwksAddress = jwksServer.address();
const issuer = `http://127.0.0.1:${jwksAddress.port}/`;
const port = 3103;
const base = `http://127.0.0.1:${port}`;
let child;

async function tokenFor(role, tokenAudience = audience) {
  return new SignJWT(role ? { [roleClaim]: role } : {})
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .setIssuer(issuer)
    .setAudience(tokenAudience)
    .setSubject(`auth0|smoke-${role || 'no-role'}`)
    .setExpirationTime('5m')
    .sign(privateKey);
}

async function request(path, token, options = {}) {
  const response = await fetch(base + path, { ...options, headers: { ...options.headers, authorization: `Bearer ${token}` } });
  return { status: response.status, body: await response.json() };
}

try {
  child = spawn(process.execPath, ['src/server.js'], {
    env: { ...process.env, PORT: String(port), AUTH0_ISSUER: issuer, AUTH0_AUDIENCE: audience, AUTH0_ROLE_CLAIM: roleClaim, ENABLE_EVAL_ACTORS: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk.toString(); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not start: ${errors}`)), 10_000);
    child.stdout.on('data', chunk => {
      if (chunk.toString().includes('Tomato Live listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Server exited during startup (${code}): ${errors}`));
    });
  });

  const customerToken = await tokenFor('customer');
  assert.equal((await request('/api/orders/order_missing', customerToken)).status, 404);
  const restaurantToken = await tokenFor('restaurant');
  assert.equal((await request('/api/orders', restaurantToken, { method: 'POST' })).status, 403);
  const wrongAudience = await tokenFor('customer', 'https://wrong-audience.test');
  assert.equal((await request('/api/orders/order_missing', wrongAudience)).status, 401);
  const missingRole = await tokenFor(null);
  assert.equal((await request('/api/orders/order_missing', missingRole)).status, 403);
  console.log('Auth0 smoke test passed: JWKS signature, issuer, audience, and role authorization.');
} finally {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await once(child, 'exit');
  }
  await new Promise((resolve, reject) => jwksServer.close(error => error ? reject(error) : resolve()));
}
