// npm test (node --test test/*.test.js)  — a number's pairing is given up only when a new one has begun (2026-12-06).
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';
import {
  keepPairing, restorePairing, hasKept, dropKept, sweepKept, isPaired, KEEP_MS, logoutKeepingPairing, pairKeepingPairing,
} from '../keptPairing.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kept-pairing-'));
process.env.AUTH_DIR = dir;
process.env.LOG_LEVEL = 'silent';
const session = await import('../session.js');

const newRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kept-pairing-'));
const live = (root, phone, ...more) => path.join(root, 'auth', phone, ...more);
const kept = (root, phone, ...more) => path.join(root, 'auth-kept', phone, ...more);
/** A number's folder as Baileys leaves it: its creds and a key of a chat. */
function pairedNumber(root, phone, { registered = true, mark = 'old' } = {}) {
  fs.mkdirSync(live(root, phone), { recursive: true });
  fs.writeFileSync(live(root, phone, 'creds.json'), JSON.stringify({ registered, mark }));
  fs.writeFileSync(live(root, phone, 'session-1.json'), JSON.stringify({ mark }));
}
const markOf = (root, phone) => JSON.parse(fs.readFileSync(live(root, phone, 'creds.json'), 'utf8')).mark;
const PHONE = '972500000021';
const T0 = 1_800_000_000_000;

test('the morning of 2026-12-06: logout, a pairing that cannot begin — and the number has its pairing back, whole', () => {
  const root = newRoot();
  pairedNumber(root, PHONE);
  // the logout: the keys aside, nothing left in their place
  assert.equal(keepPairing(root, PHONE, T0), true);
  assert.equal(fs.existsSync(live(root, PHONE)), false);
  assert.equal(isPaired(root, PHONE), false);
  assert.equal(hasKept(root, PHONE, T0 + 1_000), true);
  // the pairing that follows starts a number with no keys: new, unregistered creds
  pairedNumber(root, PHONE, { registered: false, mark: 'unfinished' });
  // …and fails: the keys are put back over what it left
  assert.equal(restorePairing(root, PHONE, T0 + 20_000), true);
  assert.equal(isPaired(root, PHONE), true);
  assert.equal(markOf(root, PHONE), 'old');
  assert.equal(fs.existsSync(live(root, PHONE, 'session-1.json')), true);
  assert.equal(fs.existsSync(live(root, PHONE, 'kept-at.txt')), false);
  assert.equal(fs.existsSync(kept(root, PHONE)), false);
  assert.equal(hasKept(root, PHONE, T0 + 21_000), false);
  // pressed again: the same, every time
  assert.equal(keepPairing(root, PHONE, T0 + 60_000), true);
  assert.equal(restorePairing(root, PHONE, T0 + 80_000), true);
  assert.equal(markOf(root, PHONE), 'old');
});

test('a pairing that did begin: the kept keys are deleted, and are not put back later', () => {
  const root = newRoot();
  pairedNumber(root, PHONE);
  keepPairing(root, PHONE, T0);
  dropKept(root, PHONE);
  assert.equal(hasKept(root, PHONE, T0 + 1_000), false);
  assert.equal(restorePairing(root, PHONE, T0 + 1_000), false);
  assert.equal(fs.existsSync(kept(root, PHONE)), false);
});

test('only a pairing is kept: an unfinished one is left to be deleted, and does not push out what was kept', () => {
  const root = newRoot();
  assert.equal(keepPairing(root, PHONE, T0), false);                    // no folder at all
  pairedNumber(root, PHONE);
  keepPairing(root, PHONE, T0);
  pairedNumber(root, PHONE, { registered: false, mark: 'unfinished' });
  // a second logout while the pairing is under way
  assert.equal(keepPairing(root, PHONE, T0 + 5_000), false);
  assert.equal(fs.existsSync(live(root, PHONE)), true);                 // the caller deletes it
  assert.equal(hasKept(root, PHONE, T0 + 6_000), true);
  fs.rmSync(live(root, PHONE), { recursive: true, force: true });
  assert.equal(restorePairing(root, PHONE, T0 + 7_000), true);
  assert.equal(markOf(root, PHONE), 'old');
  // broken creds are not a pairing
  fs.writeFileSync(live(root, PHONE, 'creds.json'), '{"registered": tr');
  assert.equal(keepPairing(root, PHONE, T0 + 8_000), false);
  assert.equal(keepPairing(root, '', T0), false);
});

test('a new pairing that finished meanwhile is the number\'s pairing: the kept one never replaces it', () => {
  const root = newRoot();
  pairedNumber(root, PHONE);
  keepPairing(root, PHONE, T0);
  pairedNumber(root, PHONE, { mark: 'new' });
  assert.equal(restorePairing(root, PHONE, T0 + 10_000), false);
  assert.equal(markOf(root, PHONE), 'new');
  assert.equal(fs.existsSync(kept(root, PHONE)), false);
});

test('a disconnect is a disconnect: with no pairing asked for, the kept keys are deleted after five minutes and never put back', () => {
  const root = newRoot();
  const OTHER = '972500000022';
  pairedNumber(root, PHONE);
  pairedNumber(root, OTHER);
  keepPairing(root, PHONE, T0);
  keepPairing(root, OTHER, T0 + 4 * 60_000);
  assert.deepEqual(sweepKept(root, T0 + KEEP_MS), []);
  assert.equal(hasKept(root, PHONE, T0 + KEEP_MS), true);
  // too late to put back, even before the sweep came
  assert.equal(hasKept(root, PHONE, T0 + KEEP_MS + 1), false);
  assert.deepEqual(sweepKept(root, T0 + KEEP_MS + 1), [PHONE]);
  assert.equal(fs.existsSync(kept(root, PHONE)), false);
  assert.equal(hasKept(root, OTHER, T0 + KEEP_MS + 1), true);
  // a late pairing that fails puts nothing back, and deletes what was left
  pairedNumber(root, PHONE);
  keepPairing(root, PHONE, T0);
  assert.equal(restorePairing(root, PHONE, T0 + KEEP_MS + 1), false);
  assert.equal(fs.existsSync(kept(root, PHONE)), false);
  assert.equal(fs.existsSync(live(root, PHONE)), false);
  // a kept folder without its mark (a move cut in the middle) is swept
  fs.mkdirSync(kept(root, '972500000023'), { recursive: true });
  assert.deepEqual(sweepKept(root, T0), ['972500000023']);
  assert.deepEqual(sweepKept(newRoot(), T0), []);
});

// ---- the number's own /logout (session.js), with no socket: the number is down ----
test('/logout of a number that is down: WhatsApp was not told, so its pairing is put aside — not deleted', async () => {
  const phone = '972500000031';
  pairedNumber(dir, phone);
  const out = await session.runRoute('POST /logout', { body: { phone, session: phone, sessionId: phone } });
  assert.deepEqual(out, { code: 200, body: { ok: true, phone, told: false, kept: true } });
  assert.equal(fs.existsSync(live(dir, phone)), false);
  assert.equal(hasKept(dir, phone), true);
  assert.equal(restorePairing(dir, phone), true);
  assert.equal(markOf(dir, phone), 'old');
});

test('/logout of a number that was never paired deletes what there is, as before', async () => {
  const phone = '972500000032';
  pairedNumber(dir, phone, { registered: false });
  const out = await session.runRoute('POST /logout', { body: { session: phone } });
  assert.deepEqual(out, { code: 200, body: { ok: true, phone, told: false, kept: false } });
  assert.equal(fs.existsSync(live(dir, phone)), false);
  assert.equal(fs.existsSync(kept(dir, phone)), false);
});

// ---- the two steps as server.js runs them, with a number's process played here ----
/** A number's process: what it did is written down, in order. */
function processOf(root, phone, { connected = false } = {}) {
  const did = [];
  let up = true;
  return {
    did,
    logout: async () => {
      did.push('logout');
      if (!up) return null;
      // the number's own /logout (session.js): told only when connected
      if (connected) { fs.rmSync(live(root, phone), { recursive: true, force: true }); return { code: 200, body: { ok: true, phone, told: true, kept: false } }; }
      return { code: 200, body: { ok: true, phone, told: false, kept: keepPairing(root, phone, T0) } };
    },
    stop: async () => { did.push('stop'); up = false; },
    start: () => { did.push(`start:${isPaired(root, phone) ? 'paired' : 'unpaired'}`); up = true; },
    // a /pair starts the process: with no keys, it makes new unregistered creds
    pair: (answer) => async () => {
      did.push('pair');
      up = true;
      if (!isPaired(root, phone)) pairedNumber(root, phone, { registered: false, mark: 'unfinished' });
      return answer;
    },
  };
}
const FAILED = { code: 500, body: { ok: false, error: 'socket never became pairing-ready', stage: 'pair' } };
const CODE = { code: 200, body: { ok: true, phone: PHONE, pairingCode: 'ABCD1234', status: 'pairing_code_ready' } };

test('«חבר» while the bridge cannot reach WhatsApp: the pairing fails and the number is started again WITH its pairing', async () => {
  const root = newRoot();
  pairedNumber(root, PHONE);
  const p = processOf(root, PHONE);
  for (let press = 1; press <= 3; press++) {
    p.did.length = 0;
    const lo = await logoutKeepingPairing({ root, phone: PHONE, logout: p.logout, stop: p.stop, now: () => T0 });
    assert.equal(lo.told, false);
    assert.equal(lo.kept, true);
    fs.rmSync(live(root, PHONE), { recursive: true, force: true });       // "whatever is left is gone"
    const out = await pairKeepingPairing({ root, phone: PHONE, pair: p.pair(FAILED), stop: p.stop, start: p.start, now: () => T0 + 15_000 });
    assert.deepEqual(out, { code: 500, body: { ...FAILED.body, restored: true } });
    // the process is stopped BEFORE the keys are moved, and started after — with them
    assert.deepEqual(p.did, ['logout', 'stop', 'pair', 'stop', 'start:paired']);
    assert.equal(markOf(root, PHONE), 'old');
    assert.equal(fs.existsSync(kept(root, PHONE)), false);
  }
});

test('a pairing that gives a code: the old pairing is given up, as the logout would have done', async () => {
  const root = newRoot();
  pairedNumber(root, PHONE);
  const p = processOf(root, PHONE);
  await logoutKeepingPairing({ root, phone: PHONE, logout: p.logout, stop: p.stop, now: () => T0 });
  const out = await pairKeepingPairing({ root, phone: PHONE, pair: p.pair(CODE), stop: p.stop, start: p.start, now: () => T0 + 5_000 });
  assert.deepEqual(out, CODE);
  assert.deepEqual(p.did, ['logout', 'stop', 'pair']);                    // not stopped, not restarted
  assert.equal(fs.existsSync(kept(root, PHONE)), false);
  assert.equal(markOf(root, PHONE), 'unfinished');
  // the code is never typed and a later pairing fails: nothing comes back
  const later = await pairKeepingPairing({ root, phone: PHONE, pair: p.pair(FAILED), stop: p.stop, start: p.start, now: () => T0 + 60_000 });
  assert.deepEqual(later, FAILED);
  assert.equal(isPaired(root, PHONE), false);
});

test('a connected number: WhatsApp is told, its keys are deleted, and a failed pairing puts nothing back', async () => {
  const root = newRoot();
  pairedNumber(root, PHONE);
  const p = processOf(root, PHONE, { connected: true });
  const lo = await logoutKeepingPairing({ root, phone: PHONE, logout: p.logout, stop: p.stop, now: () => T0 });
  assert.deepEqual([lo.told, lo.kept], [true, false]);
  assert.equal(fs.existsSync(kept(root, PHONE)), false);
  const out = await pairKeepingPairing({ root, phone: PHONE, pair: p.pair(FAILED), stop: p.stop, start: p.start, now: () => T0 + 5_000 });
  assert.deepEqual(out, FAILED);
  assert.deepEqual(p.did, ['logout', 'stop', 'pair']);
  assert.equal(isPaired(root, PHONE), false);
});

test('the number\'s process is not up, or does not answer its logout: the supervisor puts the pairing aside itself', async () => {
  const root = newRoot();
  pairedNumber(root, PHONE);
  const lo = await logoutKeepingPairing({ root, phone: PHONE, logout: async () => null, stop: async () => {}, now: () => T0 });
  assert.deepEqual([lo.out, lo.told, lo.kept], [null, false, true]);
  assert.equal(hasKept(root, PHONE, T0 + 1), true);
  // a disconnect with no pairing after it: five minutes, and the keys are gone
  assert.deepEqual(sweepKept(root, T0 + KEEP_MS + 1), [PHONE]);
  const p = processOf(root, PHONE);
  const out = await pairKeepingPairing({ root, phone: PHONE, pair: p.pair(FAILED), stop: p.stop, start: p.start, now: () => T0 + KEEP_MS + 2 });
  assert.deepEqual(out, FAILED);
  assert.deepEqual(p.did, ['pair']);
});

test('wiring: server.js runs these two steps, one /logout or /pair of a number at a time; the number\'s own logout says what it did', () => {
  const server = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /if \(route\.spawn\) return pairingTurn\(phone, \(\) => pairViaWorker\(route, phone, payload\)\);/);
  assert.match(server, /if \(route\.logout\) return pairingTurn\(phone, \(\) => logoutViaWorker\(route, phone, payload\)\);/);
  const pair = server.slice(server.indexOf('async function pairViaWorker'), server.indexOf('async function logoutViaWorker'));
  assert.match(pair, /return pairKeepingPairing\(\{\s+root: AUTH_ROOT,\s+phone,/);
  assert.match(pair, /stop: stopIt,\s+start: \(\) => \{ void startWorker\(phone\)/);
  assert.match(pair, /if \(w\) await stopWorker\(w, \{ remove: true \}\);/);
  // the logout: put aside first, and only then "whatever is left is gone"
  const logout = server.slice(server.indexOf('async function logoutViaWorker'));
  assert.ok(logout.indexOf('await logoutKeepingPairing({') > 0);
  assert.ok(logout.indexOf('await logoutKeepingPairing({') < logout.indexOf("fs.promises.rm(path.join(AUTH_ROOT, 'auth', phone)"));
  assert.match(server, /setInterval\(sweepKeptPairings, 60_000\)/);

  const src = fs.readFileSync(new URL('../session.js', import.meta.url), 'utf8');
  assert.match(src, /if \(!keepPairing\(AUTH_ROOT, phone\)\) await wipeAuth\(phone\);/);   // forceReset
  assert.match(src, /try \{ await s\.sock\?\.logout\?\.\(\); told = wasConnected; \}/);
  assert.match(src, /res\.json\(\{ ok: true, phone, told, kept \}\);/);
  // a number that was never paired is not tried for ever
  assert.match(src, /if \(code === 403 \|\| !sock\.authState\?\.creds\?\.registered\) \{ s\.reconnectAttempts = 0; return; \}/);
});
