// ---- The router's rules (2026-11-28) ------------------------------------------
// Stage 2 of the 500-numbers plan. One bridge holds every number today: a
// process per number, 90 MB quiet and 300-500 MB busy, on one machine and one
// volume. 500 numbers do not fit in one, so the numbers are spread over several
// bridges ("shards": this same bridge, each with its own volume), and a router
// stands at the address the app already calls and hands each request to the
// bridge that holds its number.
//
// Which bridge holds a number is not written anywhere: every bridge already
// lists its numbers in GET /health, and the router learns the map from that.
// The rules are here as pure functions (test/router.test.js); the HTTP side is
// routerServer.js. Nothing in server.js, worker.js or session.js changes.

import { ROUTES, routeDecision } from './watchdog.js';

export const ROUTER_BUILD = 'router-2026-11-28';

export const digits = (v) => String(v ?? '').replace(/\D/g, '');

/**
 * ROUTER_SHARDS: "a=https://one.example,b=http://two.internal:8080".
 * A bare list of addresses is named s1, s2, ... in the order given.
 */
export function parseShards(spec) {
  const parts = String(spec ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error('ROUTER_SHARDS is empty');
  const out = [];
  parts.forEach((part, i) => {
    const eq = part.indexOf('=');
    const named = eq > 0 && !/^https?:/i.test(part.slice(0, eq + 1));
    const name = named ? part.slice(0, eq).trim() : `s${i + 1}`;
    const raw = (named ? part.slice(eq + 1) : part).trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) throw new Error(`bad shard name: ${name}`);
    let url;
    try { url = new URL(raw); } catch (_) { throw new Error(`bad shard address for ${name}`); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`bad shard address for ${name}`);
    if (out.some((s) => s.name === name)) throw new Error(`shard named twice: ${name}`);
    const clean = (url.origin + url.pathname).replace(/\/+$/, '');
    if (out.some((s) => s.url === clean)) throw new Error(`shard address given twice: ${name}`);
    out.push({ name, url: clean });
  });
  return out;
}

/**
 * Which bridge holds which number. Filled from each bridge's own /health list;
 * a number just paired through the router is added at once (and kept for a
 * minute even if a health answer taken a moment earlier does not list it yet).
 * A bridge that stops answering keeps its last list: its numbers are still
 * its numbers, they are only unreachable.
 */
export function makeShardMap({ shards, maxPerShard = 0, newOn = null, keepNewMs = 60_000 } = {}) {
  const names = shards.map((s) => s.name);
  const st = new Map(names.map((n) => [n, { phones: new Set(), deaf: new Set(), ok: null, heardAt: 0, error: null }]));
  const where = new Map(); // number -> bridge it is routed to
  const added = new Map(); // number -> { name, at }: paired through the router just now
  const held = new Map(); // number -> bridge: a first pairing in flight

  // A number stays where it is routed for as long as that bridge lists it.
  function place(phone) {
    const cur = where.get(phone);
    if (cur && st.get(cur).phones.has(phone)) return;
    const first = names.find((n) => st.get(n).phones.has(phone));
    if (first) where.set(phone, first);
    else where.delete(phone);
  }

  /** A bridge's /health answered. Returns true when it was not answering before. */
  function learn(name, phones, at, deaf = []) {
    const s = st.get(name);
    if (!s) return false;
    const next = new Set((Array.isArray(phones) ? phones : []).map(digits).filter(Boolean));
    for (const [p, a] of added) {
      if (a.name !== name) continue;
      if (next.has(p) || at - a.at > keepNewMs) added.delete(p);
      else next.add(p);
    }
    const touched = new Set([...s.phones, ...next]);
    s.phones = next;
    s.deaf = new Set((Array.isArray(deaf) ? deaf : []).map(digits).filter(Boolean));
    const back = s.ok !== true;
    s.ok = true;
    s.heardAt = at;
    s.error = null;
    for (const p of touched) place(p);
    return back;
  }

  /** A bridge's /health did not answer. Returns true when this is news. */
  function fail(name, error, at) {
    const s = st.get(name);
    if (!s) return false;
    const news = s.ok !== false || s.error !== error;
    s.ok = false;
    s.error = error;
    s.failedAt = at;
    return news;
  }

  function add(phone, name, at) {
    const s = st.get(name);
    if (!s || !phone) return;
    s.phones.add(phone);
    added.set(phone, { name, at });
    place(phone);
  }

  function forget(phone) {
    for (const s of st.values()) { s.phones.delete(phone); s.deaf.delete(phone); }
    where.delete(phone);
    added.delete(phone);
    held.delete(phone);
  }

  const shardOf = (phone) => where.get(phone) || held.get(phone) || null;
  const unheard = () => names.filter((n) => st.get(n).ok !== true);

  function load(name) {
    let n = st.get(name).phones.size;
    for (const h of held.values()) if (h === name) n += 1;
    return n;
  }

  /** The bridge a number never seen before is paired on: the emptiest that answers. */
  function pickForNew() {
    const room = (n) => !(maxPerShard > 0 && load(n) >= maxPerShard);
    if (names.length === 1) return room(names[0]) ? names[0] : null;
    let best = null;
    for (const n of names) {
      if (st.get(n).ok !== true) continue;
      if (newOn && !newOn.includes(n)) continue;
      if (!room(n)) continue;
      const l = load(n);
      if (!best || l < best.l) best = { n, l };
    }
    return best ? best.n : null;
  }

  /** A number two bridges both list: two sessions of one WhatsApp number. */
  function conflicts() {
    const seen = new Map();
    for (const n of names) {
      for (const p of st.get(n).phones) {
        if (!seen.has(p)) seen.set(p, []);
        seen.get(p).push(n);
      }
    }
    return [...seen].filter(([, on]) => on.length > 1).map(([phone, on]) => ({ phone, on, routedTo: where.get(phone) || null }));
  }

  function view() {
    return names.map((n) => {
      const s = st.get(n);
      return { name: n, ok: s.ok === true, heard: s.ok !== null, sessions: s.phones.size, deaf: s.deaf.size, error: s.error, heardAt: s.heardAt || null };
    });
  }

  return {
    names: () => names.slice(),
    learn, fail, add, forget, shardOf, unheard, pickForNew, conflicts, view, load,
    hold: (phone, name) => { held.set(phone, name); },
    release: (phone) => { held.delete(phone); },
    phonesOf: (name) => [...(st.get(name)?.phones || [])],
    size: () => where.size,
  };
}

// ---- Which route a request is ---------------------------------------------
export function matchPath(pattern, path) {
  const a = pattern.split('/');
  const b = path.split('/');
  if (a.length !== b.length) return null;
  const params = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(':')) {
      if (!b[i]) return null;
      try { params[a[i].slice(1)] = decodeURIComponent(b[i]); } catch (_) { return null; }
    } else if (a[i] !== b[i]) return null;
  }
  return params;
}

/** The bridge's own route table (watchdog.js ROUTES): the router adds none. */
export function findRoute(method, path) {
  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const params = matchPath(route.path, path);
    if (params) return { route, params };
  }
  return null;
}

/**
 * Where a number nobody lists goes. With one bridge, or when every bridge
 * answers: to the first one, which says "no such session" itself, exactly as
 * it always did - the router invents no answer. When a bridge is not answering
 * the number may be one of its own, so nothing is guessed.
 */
export function elsewhere(map) {
  const names = map.names();
  const down = map.unheard();
  if (down.length && names.length > 1) {
    return { reply: { code: 503, body: { ok: false, error: 'shard_unreachable', shards: down } } };
  }
  return { to: [names[0]] };
}

/**
 * What the router does with one of the bridge's routes:
 *   { reply }            - answered here (the route's own 400, or a 503);
 *   { phone, to: [one] } - handed to that bridge;
 *   { phone, to, all }   - a logout of a number nobody lists: every bridge.
 * `unknown` says the map did not know the number - the caller refreshes the
 * map once and asks again before acting on it.
 */
export function plan(route, req, map) {
  // The 400 is the route's own, made before any lookup - the same code the bridge runs.
  const d = routeDecision(route, req, () => true);
  if (d.reply) return { reply: d.reply };
  const phone = d.phone;
  const at = map.shardOf(phone);
  if (at) return { phone, to: [at], ...(route.logout ? { forget: true } : {}) };
  // Removing a number that is nowhere removes its files wherever they are.
  if (route.logout) return { phone, to: map.names(), all: true, forget: true, unknown: true };
  if (route.spawn) {
    // A new number is never paired while a bridge is silent: it may already live there.
    const down = map.unheard();
    if (down.length && map.names().length > 1) {
      return { unknown: true, reply: { code: 503, body: { ok: false, error: 'shard_unreachable', shards: down } } };
    }
    const pick = map.pickForNew();
    if (!pick) return { unknown: true, reply: { code: 503, body: { ok: false, error: 'no_capacity' } } };
    return { phone, to: [pick], learn: true, hold: true, unknown: true };
  }
  const e = elsewhere(map);
  return e.reply ? { unknown: true, reply: e.reply } : { phone, to: e.to, unknown: true };
}

// ---- Answers put together from several bridges ------------------------------
// `results`: [{ name, ok, body }] or [{ name, ok: false, error }], in the bridges' order.

/**
 * GET /health. The app reads `sessions` and `deaf` as the whole list
 * (whatsapp-number-health), so a partial list is never served as a good one:
 * with a bridge silent the answer is 503, as it is today when the bridge is down.
 */
export function mergeHealth(results, routerUptimeSec = 0) {
  const good = results.filter((r) => r.ok);
  const down = results.filter((r) => !r.ok).map((r) => r.name);
  const sessions = [];
  const deaf = [];
  for (const r of good) {
    for (const p of r.body.sessions || []) sessions.push(String(p));
    for (const p of r.body.deaf || []) deaf.push(String(p));
  }
  const ups = good.map((r) => Number(r.body.uptimeSec)).filter((n) => Number.isFinite(n));
  const body = {
    ok: down.length === 0,
    sessions,
    deaf,
    // The youngest bridge: "something restarted a minute ago" stays visible.
    uptimeSec: ups.length ? Math.min(...ups) : 0,
    router: { build: ROUTER_BUILD, uptimeSec: routerUptimeSec },
    shards: results.map((r) => (r.ok
      ? { name: r.name, ok: true, sessions: (r.body.sessions || []).length, deaf: (r.body.deaf || []).length, uptimeSec: r.body.uptimeSec ?? null }
      : { name: r.name, ok: false, error: r.error || 'no_answer' })),
  };
  if (down.length) body.shards_down = down;
  return { code: down.length ? 503 : 200, body };
}

/** GET /diag: the first bridge's report as it is, every bridge's numbers and processes in one list. */
export function mergeDiag(results, routerView = {}) {
  const good = results.filter((r) => r.ok && r.body && typeof r.body === 'object');
  if (good.length === 0) {
    return { code: 502, body: { ok: false, error: 'shard_unreachable', shards: results.map((r) => ({ name: r.name, error: r.error || 'no_answer' })), router: routerView } };
  }
  const tag = (name, list) => (Array.isArray(list) ? list.map((x) => ({ ...x, shard: name })) : []);
  const body = { ...good[0].body };
  body.ok = good.length === results.length;
  body.sessions = good.flatMap((r) => tag(r.name, r.body.sessions));
  body.workers = good.flatMap((r) => tag(r.name, r.body.workers));
  body.shards = Object.fromEntries(results.map((r) => {
    if (!r.ok) return [r.name, { ok: false, error: r.error || 'no_answer' }];
    const { sessions, workers, ...rest } = r.body;
    return [r.name, { ...rest, sessions: Array.isArray(sessions) ? sessions.length : 0, workers: Array.isArray(workers) ? workers.length : 0 }];
  }));
  body.router = routerView;
  return { code: 200, body };
}

/** POST /retry-mode goes to every bridge; `told` is everybody who was told. */
export function mergeRetryMode(results) {
  const good = results.filter((r) => r.ok && r.body && r.body.ok !== false);
  const base = good[0]?.body || {};
  const body = {
    ...base,
    ok: good.length === results.length,
    told: good.flatMap((r) => (Array.isArray(r.body.told) ? r.body.told : [])),
    shards: Object.fromEntries(results.map((r) => [r.name, r.ok
      ? { ok: r.body?.ok !== false, told: Array.isArray(r.body?.told) ? r.body.told.length : 0, ...(r.body?.error ? { error: r.body.error } : {}) }
      : { ok: false, error: r.error || 'no_answer' }])),
  };
  return { code: good.length === results.length ? 200 : 502, body };
}

/** A logout sent to every bridge: one good answer is the answer. `answers`: [{ name, code?, error? }]. */
export function pickLogoutAnswer(answers) {
  return answers.find((a) => a.code === 200)
    || answers.find((a) => typeof a.code === 'number')
    || answers[0]
    || { error: 'shard_unreachable' };
}
