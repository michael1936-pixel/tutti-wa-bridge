// ---- The router (2026-11-28) ---------------------------------------------------
// Stands at the address the app calls (its WHATSAPP_VPS_URL) and hands every
// request to the bridge that holds the request's number. The rules are in
// router.js; this file is only HTTP. It has no dependency but Node itself and
// holds no state on disk: the map of numbers is read from the bridges' /health.
//
// It is a service of its own, started with `node routerServer.js` - the bridge
// (`node server.js`) does not load this file and is not changed by it.
//
//   ROUTER_SHARDS         "a=https://bridge-a...,b=http://bridge-b.internal:8080"  (required)
//   API_KEY               the key the app sends (the same one the bridges check)
//   ROUTER_SHARD_KEY      the key sent on to the bridges; API_KEY when not set
//   ROUTER_MAX_PER_SHARD  no new number is paired on a bridge that holds this many (0 = no limit)
//   ROUTER_NEW_ON         "b,c": only these bridges take new numbers (all when not set)
//   ROUTER_POLL_MS        how often the bridges' lists are read again (15000)
//
// Answers of its own: GET /router/health (no key; the service's own liveness)
// and GET /router/map (key; who is where). Every other path is the bridge's.

import http from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  ROUTER_BUILD, digits, parseShards, makeShardMap, findRoute, plan, elsewhere,
  mergeHealth, mergeDiag, mergeRetryMode, pickLogoutAnswer,
} from './router.js';

const jsonOrNull = (text) => { try { return JSON.parse(text); } catch (_) { return null; } };

const defaultLog = (level, msg, extra = {}) => {
  try { console.log(JSON.stringify({ level, time: Date.now(), msg, ...extra })); } catch (_) { /* a log line never breaks a request */ }
};

export function createRouter({
  shards,
  apiKey = '',
  shardKey = apiKey,
  maxPerShard = 0,
  newOn = null,
  fetchImpl = fetch,
  now = Date.now,
  healthTimeoutMs = 5_000,
  // The bridge has its own time limit for each route; the router waits a little longer, so the bridge's answer is the one that arrives.
  graceMs = 15_000,
  bodyLimit = 256 * 1024,
  log = defaultLog,
} = {}) {
  if (!Array.isArray(shards) || shards.length === 0) throw new Error('no shards');
  const map = makeShardMap({ shards, maxPerShard, newOn });
  const names = map.names();
  const urlOf = new Map(shards.map((s) => [s.name, s.url]));
  const lastHealth = new Map(); // name -> { name, ok, body } | { name, ok: false, error }
  const stats = new Map(names.map((n) => [n, { forwarded: 0, failed: 0, lastError: null, lastErrorAt: null }]));
  const startedAt = now();
  let refreshing = null;
  let refreshedAt = 0;
  let conflictsSeen = '';
  let timer = null;

  /** One request to one bridge. Never throws: { name, code, text, type } or { name, error, detail }. */
  async function ask(name, method, pathAndQuery, body, timeoutMs) {
    const headers = { 'x-api-key': shardKey };
    const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    try {
      const r = await fetchImpl(urlOf.get(name) + pathAndQuery, init);
      const text = await r.text();
      return { name, code: r.status, text, type: r.headers.get('content-type') || 'application/json; charset=utf-8' };
    } catch (e) {
      const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      return { name, error: timedOut ? 'shard_timeout' : 'shard_unreachable', detail: String(e?.cause?.code || e?.message || e).slice(0, 200) };
    }
  }

  function count(out) {
    const s = stats.get(out.name);
    if (!s) return;
    s.forwarded += 1;
    if (out.error) {
      s.failed += 1;
      s.lastError = out.error;
      s.lastErrorAt = now();
      // A bridge that refused a request: what was read of it a moment ago is no longer taken as fresh.
      if (out.error === 'shard_unreachable') refreshedAt = 0;
    }
  }

  /** Read every bridge's /health and learn who holds which number. Calls made together share one read. */
  function refresh({ maxAgeMs = 0 } = {}) {
    if (refreshing) return refreshing;
    if (maxAgeMs > 0 && refreshedAt && now() - refreshedAt < maxAgeMs) return Promise.resolve();
    refreshing = (async () => {
      await Promise.all(names.map(async (name) => {
        const out = await ask(name, 'GET', '/health', undefined, healthTimeoutMs);
        const body = out.error ? null : jsonOrNull(out.text);
        if (!out.error && out.code === 200 && body && Array.isArray(body.sessions)) {
          if (map.learn(name, body.sessions, now(), body.deaf)) log(30, 'router_shard_up', { shard: name, sessions: body.sessions.length });
          lastHealth.set(name, { name, ok: true, body });
        } else {
          const why = out.error || `http_${out.code}`;
          if (map.fail(name, why, now())) log(40, 'router_shard_down', { shard: name, why, detail: out.detail || null });
          lastHealth.set(name, { name, ok: false, error: why });
        }
      }));
      refreshedAt = now();
      const conflicts = map.conflicts();
      const key = JSON.stringify(conflicts);
      if (key !== conflictsSeen) {
        conflictsSeen = key;
        if (conflicts.length) log(50, 'router_number_on_two_shards', { conflicts });
      }
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  const healthResults = () => names.map((n) => lastHealth.get(n) || { name: n, ok: false, error: 'not_heard_yet' });
  const uptimeSec = () => Math.round((now() - startedAt) / 1000);

  function routerView() {
    return {
      build: ROUTER_BUILD,
      uptimeSec: uptimeSec(),
      numbers: map.size(),
      shards: map.view().map((v) => ({ ...v, ...stats.get(v.name) })),
      conflicts: map.conflicts(),
      max_per_shard: maxPerShard || null,
      new_on: newOn || null,
    };
  }

  // ---- HTTP ---------------------------------------------------------------
  function send(res, code, body) {
    const text = JSON.stringify(body);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  }

  /** A bridge's answer goes back as it came; a bridge that did not answer is a 502 (504 when it ran out of time). */
  function relay(res, out) {
    if (out.error) {
      log(40, 'router_forward_failed', { shard: out.name || null, error: out.error, detail: out.detail || null });
      return send(res, out.error === 'shard_timeout' ? 504 : 502, { ok: false, error: out.error, shard: out.name || null });
    }
    res.writeHead(out.code, { 'content-type': out.type, 'content-length': Buffer.byteLength(out.text) });
    res.end(out.text);
  }

  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let over = false;
      req.on('data', (c) => {
        size += c.length;
        if (size > bodyLimit) over = true;
        else chunks.push(c);
      });
      req.on('end', () => {
        if (over) return resolve({ tooLarge: true });
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text.trim()) return resolve({ body: {}, given: false });
        const parsed = jsonOrNull(text);
        if (parsed === null || typeof parsed !== 'object') return resolve({ bad: true });
        resolve({ body: parsed, given: true });
      });
      req.on('error', () => resolve({ bad: true }));
    });
  }

  const keyOf = (req) => req.headers['x-api-key'] || req.headers['x-api-token'] || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');

  async function handle(req, res) {
    const u = new URL(req.url, 'http://router.local');
    let path = u.pathname;
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
    const method = String(req.method || 'GET').toUpperCase();
    const target = path + u.search;

    // The router's own liveness: up whether or not a bridge is.
    if (method === 'GET' && path === '/router/health') {
      return send(res, 200, { ok: true, build: ROUTER_BUILD, uptimeSec: uptimeSec(), shards: map.view().map((v) => ({ name: v.name, ok: v.ok, sessions: v.sessions })) });
    }
    // The bridge's own rule: /health needs no key, everything else does.
    if (path !== '/health' && apiKey && keyOf(req) !== apiKey) return send(res, 401, { error: 'bad api key' });

    if (method === 'GET' && path === '/health') {
      await refresh({ maxAgeMs: 1_000 });
      const m = mergeHealth(healthResults(), uptimeSec());
      return send(res, m.code, m.body);
    }
    if (method === 'GET' && path === '/router/map') {
      await refresh({ maxAgeMs: 1_000 });
      return send(res, 200, { ok: true, ...routerView(), where: Object.fromEntries(names.map((n) => [n, map.phonesOf(n)])) });
    }
    if (method === 'GET' && path === '/diag') {
      const outs = await Promise.all(names.map((n) => ask(n, 'GET', '/diag', undefined, 20_000)));
      outs.forEach(count);
      const results = outs.map((o) => {
        const body = o.error ? null : jsonOrNull(o.text);
        return !o.error && o.code === 200 && body ? { name: o.name, ok: true, body } : { name: o.name, ok: false, error: o.error || `http_${o.code}` };
      });
      const m = mergeDiag(results, routerView());
      return send(res, m.code, m.body);
    }

    let body = {};
    let given = false;
    if (method !== 'GET' && method !== 'HEAD') {
      const b = await readBody(req);
      if (b.tooLarge) return send(res, 413, { error: 'body too large' });
      if (b.bad) return send(res, 400, { error: 'bad json' });
      body = b.body;
      given = b.given;
    }
    const sent = given ? body : undefined;

    if (method === 'GET' && path.startsWith('/status/') && path.split('/').length === 3) {
      const phone = digits(decodeURIComponent(path.split('/')[2] || ''));
      let at = map.shardOf(phone);
      if (!at) {
        // A number nobody lists: look once more, then let a bridge say "not_started" itself.
        await refresh({ maxAgeMs: 2_000 });
        at = map.shardOf(phone);
      }
      if (!at) {
        const e = elsewhere(map);
        if (e.reply) return send(res, e.reply.code, e.reply.body);
        at = e.to[0];
      }
      const out = await ask(at, 'GET', target, undefined, 20_000);
      count(out);
      return relay(res, out);
    }

    if (method === 'POST' && path === '/retry-mode') {
      const outs = await Promise.all(names.map((n) => ask(n, 'POST', target, body, 30_000)));
      outs.forEach(count);
      const results = outs.map((o) => {
        const parsed = o.error ? null : jsonOrNull(o.text);
        return !o.error && o.code === 200 && parsed ? { name: o.name, ok: true, body: parsed } : { name: o.name, ok: false, error: o.error || parsed?.error || `http_${o.code}` };
      });
      const m = mergeRetryMode(results);
      log(40, 'router_retry_mode', { shards: m.body.shards });
      return send(res, m.code, m.body);
    }

    // A test line straight to the webhook: any bridge can send it; the number's own when there is one.
    if (method === 'POST' && path === '/debug-forward-inbound') {
      const at = map.shardOf(digits(body?.station_phone || '')) || names[0];
      const out = await ask(at, 'POST', target, body, 30_000);
      count(out);
      return relay(res, out);
    }

    const hit = findRoute(method, path);
    if (!hit) return send(res, 404, { error: 'not_found' });
    const r = { body, query: Object.fromEntries(u.searchParams), params: hit.params };
    let p = plan(hit.route, r, map);
    if (p.unknown) {
      // The map is a few seconds old at most; before treating a number as new, read it again.
      await refresh({ maxAgeMs: 2_000 });
      p = plan(hit.route, r, map);
    }
    if (p.reply) return send(res, p.reply.code, p.reply.body);
    const wait = hit.route.timeoutMs + graceMs;

    if (p.all) {
      const outs = await Promise.all(p.to.map((n) => ask(n, method, target, sent, wait)));
      outs.forEach(count);
      map.forget(p.phone);
      return relay(res, pickLogoutAnswer(outs));
    }

    const at = p.to[0];
    if (p.hold) map.hold(p.phone, at);
    try {
      const out = await ask(at, method, target, sent, wait);
      count(out);
      const good = !out.error && out.code >= 200 && out.code < 300;
      if (p.learn && good) {
        map.add(p.phone, at, now());
        log(30, 'router_number_placed', { shard: at, sessions: map.load(at) });
      }
      if (p.forget && good) map.forget(p.phone);
      return relay(res, out);
    } finally {
      if (p.hold) map.release(p.phone);
    }
  }

  const handler = (req, res) => {
    handle(req, res).catch((e) => {
      log(50, 'router_request_failed', { err: e?.message || String(e) });
      if (!res.headersSent) send(res, 500, { ok: false, error: 'router_error' });
      else res.end();
    });
  };

  return {
    handler,
    refresh,
    map,
    view: routerView,
    start(pollMs = 15_000) {
      refresh().catch(() => {});
      timer = setInterval(() => { refresh().catch(() => {}); }, pollMs);
      timer.unref?.();
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

// ---- Started as a service ---------------------------------------------------
const isMain = !!process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  let shards;
  try {
    shards = parseShards(process.env.ROUTER_SHARDS);
  } catch (e) {
    defaultLog(60, 'router_bad_config', { err: e?.message || String(e) });
    process.exit(1);
  }
  const apiKey = process.env.API_KEY || '';
  const list = (v) => { const a = String(v || '').split(',').map((x) => x.trim()).filter(Boolean); return a.length ? a : null; };
  const router = createRouter({
    shards,
    apiKey,
    shardKey: process.env.ROUTER_SHARD_KEY || apiKey,
    maxPerShard: Math.max(0, Number(process.env.ROUTER_MAX_PER_SHARD) || 0),
    newOn: list(process.env.ROUTER_NEW_ON),
  });
  const port = Number(process.env.PORT) || 8080;
  const server = http.createServer(router.handler);
  // /groups may take three minutes on the bridge; the router never cuts a request the bridge is still answering.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  server.listen(port, () => {
    defaultLog(30, 'router_listening', { port, build: ROUTER_BUILD, shards: shards.map((s) => s.name), api_key_configured: !!apiKey });
    router.start(Math.max(2_000, Number(process.env.ROUTER_POLL_MS) || 15_000));
  });
  const end = () => { router.stop(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5_000).unref(); };
  process.on('SIGTERM', end);
  process.on('SIGINT', end);
}
