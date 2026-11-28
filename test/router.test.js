// npm test (node --test test/*.test.js) - the router's rules, and the router itself in front of
// make-believe bridges that answer the way server.js does. No WhatsApp, no network but localhost.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { ROUTES } from '../watchdog.js';
import {
  parseShards, makeShardMap, findRoute, plan, elsewhere,
  mergeHealth, mergeDiag, mergeRetryMode, pickLogoutAnswer,
} from '../router.js';
import { createRouter } from '../routerServer.js';

const KEY = 'test-key';
const route = (key) => ROUTES.find((r) => r.key === key);
const two = () => makeShardMap({ shards: [{ name: 'a', url: 'http://a' }, { name: 'b', url: 'http://b' }] });

// ---- the rules ---------------------------------------------------------------
test('ROUTER_SHARDS: named, bare, and the mistakes it refuses', () => {
  assert.deepEqual(parseShards('a=https://one.example/, b=http://two.internal:8080'), [
    { name: 'a', url: 'https://one.example' },
    { name: 'b', url: 'http://two.internal:8080' },
  ]);
  assert.deepEqual(parseShards('https://one.example,https://two.example'), [
    { name: 's1', url: 'https://one.example' },
    { name: 's2', url: 'https://two.example' },
  ]);
  assert.throws(() => parseShards(''), /empty/);
  assert.throws(() => parseShards('a=ftp://x'), /bad shard address/);
  assert.throws(() => parseShards('a=not a url'), /bad shard address/);
  assert.throws(() => parseShards('a=https://x.example,a=https://y.example'), /named twice/);
  assert.throws(() => parseShards('a=https://x.example,b=https://x.example/'), /given twice/);
});

test('the map: learned from each bridge, a silent bridge keeps its numbers', () => {
  const m = two();
  assert.deepEqual(m.unheard(), ['a', 'b']);
  assert.equal(m.learn('a', ['972500000001', '972500000002'], 1_000), true);
  assert.equal(m.learn('b', ['972500000003'], 1_000), true);
  assert.equal(m.learn('b', ['972500000003'], 2_000), false);
  assert.equal(m.shardOf('972500000001'), 'a');
  assert.equal(m.shardOf('972500000003'), 'b');
  assert.equal(m.shardOf('972500000009'), null);
  assert.deepEqual(m.unheard(), []);
  // b stops answering: its number is still its number.
  assert.equal(m.fail('b', 'shard_unreachable', 3_000), true);
  assert.equal(m.fail('b', 'shard_unreachable', 4_000), false);
  assert.equal(m.shardOf('972500000003'), 'b');
  assert.deepEqual(m.unheard(), ['b']);
  // a number a bridge no longer lists is gone from the map.
  m.learn('a', ['972500000001'], 5_000);
  assert.equal(m.shardOf('972500000002'), null);
});

test('the map: a number paired a moment ago survives a list taken before it', () => {
  const m = two();
  m.learn('a', [], 0);
  m.learn('b', [], 0);
  m.add('972500000007', 'b', 10_000);
  m.learn('b', [], 11_000); // an answer from before the pairing
  assert.equal(m.shardOf('972500000007'), 'b');
  m.learn('b', [], 80_000); // a minute on and still not listed: it is not there
  assert.equal(m.shardOf('972500000007'), null);
});

test('a new number goes to the emptiest bridge that answers and has room', () => {
  const m = makeShardMap({ shards: [{ name: 'a', url: 'x' }, { name: 'b', url: 'y' }, { name: 'c', url: 'z' }], maxPerShard: 2 });
  m.learn('a', ['1', '2'], 0);
  m.learn('b', ['3'], 0);
  assert.equal(m.pickForNew(), 'b'); // c never answered, a is full
  m.learn('c', [], 0);
  assert.equal(m.pickForNew(), 'c');
  m.hold('9', 'c');
  m.hold('8', 'c');
  assert.equal(m.pickForNew(), 'b'); // two pairings in flight fill c
  m.hold('7', 'b');
  assert.equal(m.pickForNew(), null);
  const only = makeShardMap({ shards: [{ name: 'a', url: 'x' }, { name: 'b', url: 'y' }], newOn: ['b'] });
  only.learn('a', [], 0);
  only.learn('b', ['1', '2', '3'], 0);
  assert.equal(only.pickForNew(), 'b');
});

test('one number on two bridges is flagged and stays where it was routed', () => {
  const m = two();
  m.learn('a', ['5'], 0);
  m.learn('b', ['5'], 0);
  assert.deepEqual(m.conflicts(), [{ phone: '5', on: ['a', 'b'], routedTo: 'a' }]);
  m.learn('a', [], 1);
  assert.deepEqual(m.conflicts(), []);
  assert.equal(m.shardOf('5'), 'b');
});

test('every route of the bridge is found by its method and path', () => {
  for (const r of ROUTES) {
    const hit = findRoute(r.method, r.path.replace(':phone', '972500000001'));
    assert.equal(hit?.route.key, r.key);
  }
  assert.deepEqual(findRoute('POST', '/session/972500000001/logout').params, { phone: '972500000001' });
  assert.equal(findRoute('GET', '/send'), null);
  assert.equal(findRoute('POST', '/nothing'), null);
});

test('plan: the 400 first, a known number to its bridge, an unknown one never guessed', () => {
  const m = two();
  m.learn('a', ['972500000001'], 0);
  m.learn('b', ['972500000002'], 0);
  const send = route('POST /send');
  assert.deepEqual(plan(send, { body: { session: '972500000001', jid: 'x' } }, m), { reply: { code: 400, body: { error: 'jid, text, session required' } } });
  assert.deepEqual(plan(send, { body: { session: '', jid: 'x', text: 'y' } }, m), { reply: { code: 400, body: { error: 'jid, text, session required' } } });
  assert.deepEqual(plan(send, { body: { session: '972500000002', jid: 'x', text: 'y' } }, m), { phone: '972500000002', to: ['b'] });
  // nobody lists it and everybody answers: the first bridge says so itself.
  assert.deepEqual(plan(send, { body: { session: '972500000009', jid: 'x', text: 'y' } }, m), { phone: '972500000009', to: ['a'], unknown: true });
  // a new number: the emptier bridge, remembered when the pairing answers.
  m.learn('a', ['972500000001', '972500000003'], 1);
  assert.deepEqual(plan(route('POST /pair'), { body: { phone: '972500000009' } }, m), { phone: '972500000009', to: ['b'], learn: true, hold: true, unknown: true });
  // a logout of a number nobody lists reaches every bridge.
  assert.deepEqual(plan(route('DELETE /session/:phone'), { params: { phone: '972500000009' } }, m), { phone: '972500000009', to: ['a', 'b'], all: true, forget: true, unknown: true });
  assert.deepEqual(plan(route('POST /logout'), { body: { session: '972500000002' } }, m), { phone: '972500000002', to: ['b'], forget: true });
  // a bridge is silent: the number may be its own - no 409, no pairing elsewhere.
  m.fail('b', 'shard_unreachable', 2);
  assert.equal(plan(send, { body: { session: '972500000009', jid: 'x', text: 'y' } }, m).reply.code, 503);
  assert.deepEqual(plan(route('POST /pair'), { body: { phone: '972500000009' } }, m).reply, { code: 503, body: { ok: false, error: 'shard_unreachable', shards: ['b'] } });
  assert.deepEqual(elsewhere(m).reply.body.shards, ['b']);
  // ... while the silent bridge's own number still goes to it.
  assert.deepEqual(plan(send, { body: { session: '972500000002', jid: 'x', text: 'y' } }, m), { phone: '972500000002', to: ['b'] });
});

test('plan with one bridge: everything goes to it, heard or not', () => {
  const m = makeShardMap({ shards: [{ name: 'only', url: 'x' }] });
  assert.deepEqual(plan(route('POST /send'), { body: { session: '1', jid: 'x', text: 'y' } }, m), { phone: '1', to: ['only'], unknown: true });
  assert.deepEqual(plan(route('POST /pair'), { body: { phone: '1' } }, m), { phone: '1', to: ['only'], learn: true, hold: true, unknown: true });
  assert.deepEqual(elsewhere(m), { to: ['only'] });
});

test('health of several bridges is one list - and never a partial list served as a good one', () => {
  const good = mergeHealth([
    { name: 'a', ok: true, body: { ok: true, sessions: ['1', '2'], deaf: ['2'], uptimeSec: 900 } },
    { name: 'b', ok: true, body: { ok: true, sessions: ['3'], deaf: [], uptimeSec: 40 } },
  ], 7);
  assert.equal(good.code, 200);
  assert.deepEqual(good.body.sessions, ['1', '2', '3']);
  assert.deepEqual(good.body.deaf, ['2']);
  assert.equal(good.body.ok, true);
  assert.equal(good.body.uptimeSec, 40);
  const part = mergeHealth([
    { name: 'a', ok: true, body: { ok: true, sessions: ['1'], deaf: [], uptimeSec: 900 } },
    { name: 'b', ok: false, error: 'shard_unreachable' },
  ]);
  assert.equal(part.code, 503);
  assert.equal(part.body.ok, false);
  assert.deepEqual(part.body.shards_down, ['b']);
});

test('diag, retry-mode and logout answers put together', () => {
  const d = mergeDiag([
    { name: 'a', ok: true, body: { ok: true, bridge_build: 'x', sessions: [{ phone: '1' }], workers: [{ phone: '1', rssMb: 90 }] } },
    { name: 'b', ok: true, body: { ok: true, bridge_build: 'x', sessions: [{ phone: '2' }], workers: [{ phone: '2', rssMb: 300 }] } },
    { name: 'c', ok: false, error: 'shard_timeout' },
  ], { build: 'r' });
  assert.equal(d.code, 200);
  assert.equal(d.body.ok, false);
  assert.equal(d.body.bridge_build, 'x');
  assert.deepEqual(d.body.sessions, [{ phone: '1', shard: 'a' }, { phone: '2', shard: 'b' }]);
  assert.deepEqual(d.body.workers.map((w) => w.shard), ['a', 'b']);
  assert.deepEqual(d.body.shards.c, { ok: false, error: 'shard_timeout' });
  assert.equal(d.body.shards.a.sessions, 1);
  assert.equal(mergeDiag([{ name: 'a', ok: false, error: 'shard_unreachable' }]).code, 502);

  const r = mergeRetryMode([
    { name: 'a', ok: true, body: { ok: true, mode: { keep: true }, told: ['1', '2'] } },
    { name: 'b', ok: true, body: { ok: true, mode: { keep: true }, told: ['3'] } },
  ]);
  assert.equal(r.code, 200);
  assert.deepEqual(r.body.told, ['1', '2', '3']);
  assert.deepEqual(r.body.mode, { keep: true });
  assert.equal(mergeRetryMode([{ name: 'a', ok: true, body: { ok: true, told: [] } }, { name: 'b', ok: false, error: 'shard_unreachable' }]).code, 502);

  assert.equal(pickLogoutAnswer([{ name: 'a', error: 'shard_unreachable' }, { name: 'b', code: 200 }]).name, 'b');
  assert.equal(pickLogoutAnswer([{ name: 'a', code: 500 }, { name: 'b', error: 'shard_timeout' }]).name, 'a');
});

test('the bridge does not load the router, and the router changes none of its files', () => {
  const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.equal(/router(Server)?\.js/.test(server), false);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts.start, 'node server.js');
  assert.equal(pkg.scripts.router, 'node routerServer.js');
});

// ---- the router in front of make-believe bridges ---------------------------
const listen = (handler) => new Promise((resolve) => {
  const s = http.createServer(handler);
  s.listen(0, '127.0.0.1', () => resolve({ server: s, url: `http://127.0.0.1:${s.address().port}` }));
});
const close = (s) => new Promise((resolve) => { s.closeAllConnections?.(); s.close(() => resolve()); });

/** A bridge as the router sees it: the answers of server.js, a list of numbers, and a record of what it was asked. */
async function fakeBridge(name, phones = [], { slowMs = 0 } = {}) {
  const b = { name, phones: new Set(phones), calls: [], slowMs };
  const { server, url } = await listen((req, res) => {
    const u = new URL(req.url, 'http://x');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const body = text ? JSON.parse(text) : {};
      const say = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
      const p = u.pathname;
      if (p !== '/health') b.calls.push({ method: req.method, path: p, search: u.search, body, key: req.headers['x-api-key'] });
      if (p === '/health') return say(200, { ok: true, sessions: [...b.phones], deaf: [], uptimeSec: 100 });
      if (req.headers['x-api-key'] !== KEY) return say(401, { error: 'bad api key' });
      if (b.slowMs) await new Promise((r) => setTimeout(r, b.slowMs));
      if (p === '/diag') return say(200, { ok: true, bridge_build: 'fake', sessions: [...b.phones].map((phone) => ({ phone, status: 'connected' })), workers: [...b.phones].map((phone) => ({ phone, rssMb: 90 })) });
      if (p.startsWith('/status/')) {
        const phone = p.split('/')[2];
        return b.phones.has(phone) ? say(200, { phone, status: 'connected', from: name }) : say(200, { status: 'not_started', phone });
      }
      if (p === '/retry-mode') return say(200, { ok: true, patch: 'applied', mode: body.mode, told: [...b.phones] });
      if (p === '/pair') { b.phones.add(String(body.phone)); return say(200, { ok: true, phone: String(body.phone), code: 'ABCD-1234', from: name }); }
      if (p === '/logout' || p === '/reset' || p.startsWith('/session/')) {
        const phone = p.startsWith('/session/') ? p.split('/')[2] : String(body.session || '');
        b.phones.delete(phone);
        return say(200, { ok: true, phone });
      }
      const session = String(body.session || u.searchParams.get('session') || '');
      if (!b.phones.has(session)) return say(409, { error: 'session_missing', status: 'not_started' });
      if (p === '/groups') return say(200, { ok: true, groups: [{ jid: '1@g.us' }], from: name });
      return say(200, { ok: true, id: 'MSG1', from: name });
    });
  });
  b.url = url;
  b.server = server;
  b.asked = (path) => b.calls.filter((c) => c.path === path);
  return b;
}

async function setup(bridges, opts = {}) {
  const logs = [];
  const router = createRouter({
    shards: bridges.map((b) => ({ name: b.name, url: b.url })),
    apiKey: KEY,
    log: (level, msg, extra) => logs.push({ level, msg, ...extra }),
    ...opts,
  });
  const { server, url } = await listen(router.handler);
  const call = async (method, path, body, key = KEY) => {
    const r = await fetch(url + path, {
      method,
      headers: { ...(key ? { 'x-api-key': key } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { code: r.status, body: await r.json() };
  };
  const end = async () => { router.stop(); await close(server); for (const b of bridges) if (b.server.listening) await close(b.server); };
  return { router, call, end, logs };
}

test('one bridge behind the router: every answer is the bridge\'s own', async () => {
  const a = await fakeBridge('a', ['972500000001']);
  const t = await setup([a]);
  try {
    // the key is checked as the bridge checks it; /health needs none.
    assert.deepEqual(await t.call('POST', '/send', { session: '972500000001', jid: 'x', text: 'y' }, ''), { code: 401, body: { error: 'bad api key' } });
    const h = await t.call('GET', '/health', undefined, '');
    assert.equal(h.code, 200);
    assert.deepEqual(h.body.sessions, ['972500000001']);
    assert.deepEqual(h.body.deaf, []);
    // a send reaches the bridge with its body and the key.
    const s = await t.call('POST', '/send', { session: '972500000001', jid: '972@s.whatsapp.net', text: 'שלום' });
    assert.deepEqual(s, { code: 200, body: { ok: true, id: 'MSG1', from: 'a' } });
    assert.deepEqual(a.asked('/send')[0].body, { session: '972500000001', jid: '972@s.whatsapp.net', text: 'שלום' });
    assert.equal(a.asked('/send')[0].key, KEY);
    // the route's own 400 never reaches the bridge.
    assert.deepEqual(await t.call('POST', '/send', { session: '972500000001', jid: 'x' }), { code: 400, body: { error: 'jid, text, session required' } });
    assert.equal(a.asked('/send').length, 1);
    // a number the bridge does not hold: the bridge itself says so.
    assert.deepEqual(await t.call('POST', '/send', { session: '972500000009', jid: 'x', text: 'y' }), { code: 409, body: { error: 'session_missing', status: 'not_started' } });
    assert.equal(a.asked('/send').length, 2);
    assert.deepEqual(await t.call('GET', '/status/972500000009'), { code: 200, body: { status: 'not_started', phone: '972500000009' } });
    assert.equal((await t.call('GET', '/status/972500000001')).body.status, 'connected');
    // the query string goes on as it came.
    assert.equal((await t.call('GET', '/groups?session=972500000001')).body.from, 'a');
    assert.equal(a.asked('/groups')[0].search, '?session=972500000001');
    // a path that is nobody's.
    assert.equal((await t.call('POST', '/nothing', { a: 1 })).code, 404);
    assert.equal((await t.call('GET', '/router/health', undefined, '')).body.ok, true);
  } finally { await t.end(); }
});

test('two bridges: each number\'s requests reach only its own bridge', async () => {
  const a = await fakeBridge('a', ['972500000001', '972500000002']);
  const b = await fakeBridge('b', ['972500000003']);
  const t = await setup([a, b]);
  try {
    assert.equal((await t.call('POST', '/send', { session: '972500000003', jid: 'x', text: 'y' })).body.from, 'b');
    assert.equal((await t.call('POST', '/send-reply', { session: '972500000001', jid: 'x', text: 'y' })).body.from, 'a');
    assert.equal(a.asked('/send').length, 0);
    assert.equal(b.asked('/send-reply').length, 0);
    assert.equal((await t.call('GET', '/status/972500000003')).body.from, 'b');
    assert.equal((await t.call('GET', '/groups?session=972500000003')).body.from, 'b');
    // one list for the app.
    const h = await t.call('GET', '/health', undefined, '');
    assert.deepEqual(h.body.sessions.slice().sort(), ['972500000001', '972500000002', '972500000003']);
    // a new number is paired on the emptier bridge and routed there at once.
    const p = await t.call('POST', '/pair', { phone: '972500000004' });
    assert.equal(p.body.from, 'b');
    assert.equal((await t.call('POST', '/send', { session: '972500000004', jid: 'x', text: 'y' })).body.from, 'b');
    assert.equal(a.asked('/pair').length, 0);
    // pairing a number again goes where it already is, however full.
    assert.equal((await t.call('POST', '/pair', { phone: '972500000001' })).body.from, 'a');
    // a logout reaches its bridge only, and the number is forgotten.
    assert.equal((await t.call('POST', '/session/972500000002/logout')).code, 200);
    assert.equal(a.asked('/session/972500000002/logout').length, 1);
    assert.equal(b.asked('/session/972500000002/logout').length, 0);
    assert.equal(t.router.map.shardOf('972500000002'), null);
    // a logout of a number nobody lists is sent to both.
    assert.deepEqual(await t.call('DELETE', '/session/972500000099'), { code: 200, body: { ok: true, phone: '972500000099' } });
    assert.equal(a.asked('/session/972500000099').length, 1);
    assert.equal(b.asked('/session/972500000099').length, 1);
    // the mode is told to everybody.
    const r = await t.call('POST', '/retry-mode', { mode: 'keep' });
    assert.equal(r.code, 200);
    assert.deepEqual(r.body.told.slice().sort(), ['972500000001', '972500000003', '972500000004']);
    // one report of all.
    const d = await t.call('GET', '/diag');
    assert.equal(d.body.sessions.length, 3);
    assert.equal(d.body.router.numbers, 3);
    assert.deepEqual(d.body.sessions.find((s) => s.phone === '972500000003').shard, 'b');
    const m = await t.call('GET', '/router/map');
    assert.deepEqual(m.body.where.b.slice().sort(), ['972500000003', '972500000004']);
    assert.equal((await t.call('GET', '/router/map', undefined, '')).code, 401);
  } finally { await t.end(); }
});

test('a bridge goes silent: its numbers wait for it, the others go on, nothing is paired twice', async () => {
  const a = await fakeBridge('a', ['972500000001']);
  const b = await fakeBridge('b', ['972500000003']);
  const t = await setup([a, b]);
  try {
    await t.router.refresh();
    await close(b.server);
    // the other bridge's number is not touched.
    assert.equal((await t.call('POST', '/send', { session: '972500000001', jid: 'x', text: 'y' })).body.from, 'a');
    // the silent bridge's number is still its own: an error, not "no such session".
    const s = await t.call('POST', '/send', { session: '972500000003', jid: 'x', text: 'y' });
    assert.equal(s.code, 502);
    assert.deepEqual(s.body, { ok: false, error: 'shard_unreachable', shard: 'b' });
    // the app's health check sees a bridge down - as it does today.
    const h = await t.call('GET', '/health', undefined, '');
    assert.equal(h.code, 503);
    assert.deepEqual(h.body.shards_down, ['b']);
    assert.equal(t.router.map.shardOf('972500000003'), 'b');
    // a number nobody lists may live on the silent bridge: not paired on the other one.
    const p = await t.call('POST', '/pair', { phone: '972500000009' });
    assert.equal(p.code, 503);
    assert.equal(a.asked('/pair').length, 0);
    assert.equal((await t.call('POST', '/send', { session: '972500000009', jid: 'x', text: 'y' })).code, 503);
    assert.equal(a.asked('/send').length, 1);
    assert.equal(t.logs.some((l) => l.msg === 'router_shard_down' && l.shard === 'b'), true);
    // the router's own liveness does not depend on a bridge.
    assert.equal((await t.call('GET', '/router/health', undefined, '')).code, 200);
  } finally { await t.end(); }
});

test('a bridge slower than its route\'s limit: 504, and the router stays up', async () => {
  const a = await fakeBridge('a', ['972500000001'], { slowMs: 400 });
  const t = await setup([a], { graceMs: -119_900 }); // /send: 120 s on the bridge; 100 ms here
  try {
    const s = await t.call('POST', '/send', { session: '972500000001', jid: 'x', text: 'y' });
    assert.equal(s.code, 504);
    assert.equal(s.body.error, 'shard_timeout');
    assert.equal((await t.call('GET', '/router/health', undefined, '')).code, 200);
  } finally { await t.end(); }
});

test('limits: a full bridge takes no new number; a body too large or not JSON is refused here', async () => {
  const a = await fakeBridge('a', ['1', '2']);
  const b = await fakeBridge('b', ['3', '4']);
  const t = await setup([a, b], { maxPerShard: 2, bodyLimit: 200 });
  try {
    assert.deepEqual(await t.call('POST', '/pair', { phone: '972500000009' }), { code: 503, body: { ok: false, error: 'no_capacity' } });
    assert.equal(a.asked('/pair').length + b.asked('/pair').length, 0);
    assert.equal((await t.call('POST', '/send', { session: '1', jid: 'x', text: 'y'.repeat(500) })).code, 413);
    assert.equal(a.asked('/send').length, 0);
  } finally { await t.end(); }
});
