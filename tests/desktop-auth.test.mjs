import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestRejection } from '../dsh/request-auth.js';
import { registerOnlyOffice } from '../dsh/onlyoffice.js';
import { registerWps } from '../dsh/wps.js';

const home = await mkdtemp(join(tmpdir(), 'contract-auth-'));
const previous = process.env.DSH_HOME;
process.env.DSH_HOME = home;
after(async () => {
  if (previous === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previous;
  await rm(home, { recursive: true, force: true });
});

const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
const viewer = { ...owner, principal: { kind: 'viewer' } };
const revoked = { ...owner, signal: AbortSignal.abort() };

function routes(connection = {}) {
  const list = [];
  const ctx = {
    connection: { fetch: { register() {} }, ...connection },
    webServer: { register: route => list.push(route) },
    effect: fn => fn(),
  };
  registerOnlyOffice(ctx);
  registerWps(ctx);
  return list.filter(r => r.path.startsWith('/api/contract-review-studio/'));
}

async function status(route, peer, method = 'GET') {
  let code;
  const res = { writeHead(value) { code = value; }, setHeader() {}, end() {} };
  await route.handler({ url: route.path, method }, res, peer);
  return code;
}

test('current DSH identity has priority over the obsolete API', () => {
  const connection = { requestRejection: () => 403 };
  assert.equal(requestRejection(connection, {}, owner), undefined);
  assert.equal(requestRejection(connection, {}, null), 401);
  assert.equal(requestRejection(connection, {}, {}), 401);
  assert.equal(requestRejection(connection, {}, revoked), 401);
  assert.equal(requestRejection(connection, {}, viewer), 403);
});

test('preserve legacy decisions, fail closed when authentication is unavailable', () => {
  const req = {};
  for (const value of [undefined, 401, 403]) {
    const connection = { requestRejection(input) { assert.equal(input, req); return value; } };
    assert.equal(requestRejection(connection, req), value);
  }
  assert.equal(requestRejection({}, req), 503);
  assert.equal(requestRejection({requestRejection: () => false}, req), 503);
  assert.equal(requestRejection({requestRejection() { throw Error(); }}, req), 503);
});

test('all six editor endpoints require a valid owner before handling requests', async () => {
  const registered = routes({requestRejection: () => undefined});
  assert.equal(registered.length, 6);
  for (const route of registered) {
    assert.equal(route.auth, 'required', route.path);
    assert.equal(await status(route, revoked, 'POST'), 401, route.path);
    assert.equal(await status(route, viewer, 'POST'), 403, route.path);
  }
  for (const route of routes()) assert.equal(await status(route, undefined), 503, route.path);
});

test('local OnlyOffice handler receives the same owner and enforces its allowed HTTP method', async () => {
  const registered = routes();
  const lookup = suffix => registered.find(r => r.path.endsWith('/' + suffix));
  assert.equal(await status(lookup('onlyoffice/connection'), owner), 200);
  assert.equal(await status(lookup('onlyoffice/session'), owner), 405);
  assert.equal(await status(lookup('wps/status'), owner), 200);
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw Error('offline'); };
  try {
    assert.equal(await status(lookup('onlyoffice/status'), owner), 200);
  } finally {
    globalThis.fetch = previousFetch;
  }
});
