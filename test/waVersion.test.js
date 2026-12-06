// npm test (node --test test/*.test.js)  — the version a number connects with (2026-12-06); no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';
import {
  chooseWaVersion, reconnectDelayMs, readVersionMemory, noteGoodVersion, noteRejectedVersion, FALLBACK_WA_VERSION, QUICK_RECONNECTS,
} from '../waVersion.js';

const OLD = [2, 3000, 1035194821];        // Baileys' built-in one — refused with 405 on 2026-12-06
const GOOD = [2, 3000, 1056491763];       // what the numbers were connected with until that night
const NEW = [2, 3000, 1057602794];        // what web.whatsapp.com said that morning
const stale = async () => ({ version: OLD, isLatest: false, error: new Error('Failed to fetch latest Baileys version: ') });
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-version-')), 'wa-version.json');

test('the night of 2026-12-06: Baileys\' file does not answer — its built-in version is NOT presented; WhatsApp\'s own answer is', async () => {
  const v = await chooseWaVersion({ fetchWaWeb: async () => ({ version: NEW, isLatest: true }), fetchBaileys: stale, memory: { good: GOOD, rejected: [] } });
  assert.deepEqual(v.version, NEW);
  assert.equal(v.source, 'waweb');
  assert.match(v.errors.baileys, /Failed to fetch/);
});

test('nobody answers: the version that last connected, not the built-in one', async () => {
  const dead = async () => { throw new Error('getaddrinfo ENOTFOUND'); };
  const v = await chooseWaVersion({ fetchWaWeb: dead, fetchBaileys: stale, memory: { good: GOOD, rejected: [] } });
  assert.deepEqual(v.version, NEW.slice(0, 2).concat(Math.max(GOOD[2], FALLBACK_WA_VERSION[2])));
  assert.notDeepEqual(v.version, OLD);
  // with an older constant in the code, it is the remembered one
  const w = await chooseWaVersion({ fetchWaWeb: dead, fetchBaileys: stale, memory: { good: GOOD, rejected: [] }, fallback: [2, 3000, 1033893291] });
  assert.deepEqual(w.version, GOOD);
  assert.equal(w.source, 'last-good');
  assert.match(w.errors.waweb, /ENOTFOUND/);
});

test('nobody answers and nothing is remembered: the newest of what is known, never below the constant', async () => {
  const v = await chooseWaVersion({ fetchWaWeb: stale, fetchBaileys: stale, memory: {} });
  assert.deepEqual(v.version, FALLBACK_WA_VERSION);
  assert.equal(v.source, 'fallback');
  assert.ok(FALLBACK_WA_VERSION[2] > OLD[2]);
});

test('two fresh answers: the newer; a version WhatsApp refused is not presented again', async () => {
  const web = async () => ({ version: NEW, isLatest: true });
  const bai = async () => ({ version: GOOD, isLatest: true });
  assert.deepEqual((await chooseWaVersion({ fetchWaWeb: web, fetchBaileys: bai })).version, NEW);
  const afterRefusal = await chooseWaVersion({ fetchWaWeb: web, fetchBaileys: bai, memory: { rejected: [NEW[2]] } });
  assert.deepEqual(afterRefusal.version, GOOD);
  assert.equal(afterRefusal.source, 'baileys');
  // everything was refused once: still a version, the newest
  const all = await chooseWaVersion({ fetchWaWeb: web, fetchBaileys: bai, memory: { rejected: [NEW[2], GOOD[2], FALLBACK_WA_VERSION[2]] } });
  assert.deepEqual(all.version, NEW);
});

test('an asker that hangs is not waited for longer than its time; a broken answer is ignored', async () => {
  const hang = () => new Promise(() => {});
  const t0 = Date.now();
  const v = await chooseWaVersion({ fetchWaWeb: hang, fetchBaileys: async () => ({ version: ['x'], isLatest: true }), memory: { good: GOOD }, fallback: OLD, timeoutMs: 50 });
  assert.ok(Date.now() - t0 < 1_000);
  assert.deepEqual(v.version, GOOD);
  assert.equal(v.errors.waweb, 'timeout');
});

test('memory: the version that connected is kept; a refused one is forgotten as good and not offered', () => {
  const file = tmpFile();
  assert.deepEqual(readVersionMemory(file), { good: null, goodAt: 0, rejected: [] });
  assert.equal(noteGoodVersion(file, GOOD, 1_000), true);
  assert.equal(noteGoodVersion(file, GOOD, 2_000), false);            // the same, the same day: no write
  assert.deepEqual(readVersionMemory(file).good, GOOD);
  assert.equal(noteRejectedVersion(file, GOOD), true);
  assert.equal(noteRejectedVersion(file, GOOD), false);
  assert.deepEqual(readVersionMemory(file), { good: null, goodAt: 0, rejected: [GOOD[2]] });
  // it connects with it after all (WhatsApp changed its mind): good again
  assert.equal(noteGoodVersion(file, GOOD, 3_000), true);
  assert.deepEqual(readVersionMemory(file), { good: GOOD, goodAt: 3_000, rejected: [] });
  assert.equal(noteGoodVersion(file, 'nonsense'), false);
  fs.writeFileSync(file, 'not json');
  assert.deepEqual(readVersionMemory(file), { good: null, goodAt: 0, rejected: [] });
});

test('reconnect: twenty quick tries as before, and after them the number is not left for dead', () => {
  assert.equal(reconnectDelayMs(1, true), 300);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 20].map((n) => reconnectDelayMs(n)), [2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
  assert.equal(reconnectDelayMs(QUICK_RECONNECTS + 1), 120_000);
  assert.equal(reconnectDelayMs(QUICK_RECONNECTS + 10), 120_000);
  assert.equal(reconnectDelayMs(QUICK_RECONNECTS + 11), 600_000);
  assert.equal(reconnectDelayMs(500), 600_000);
});

test('wiring: the bridge asks through chooseWaVersion, remembers what connected and what was refused, and keeps trying', () => {
  const src = fs.readFileSync(new URL('../session.js', import.meta.url), 'utf8');
  assert.match(src, /await chooseWaVersion\(\{/);
  assert.match(src, /fetchLatestWaWebVersion\(\{\}\)/);
  assert.match(src, /noteGoodVersion\(WA_VERSION_FILE, version\)/);
  assert.match(src, /code === 405\) \{\s+try \{\s+if \(noteRejectedVersion\(WA_VERSION_FILE, version\)\)/);
  assert.match(src, /const delay = reconnectDelayMs\(attempts, wasStable\);/);
  // the old end of the road: "attempts > 20 … return" with the counter reset
  assert.doesNotMatch(src, /if \(attempts > 20\)/);
  assert.doesNotMatch(src, /result\.isLatest === false \? 'remote-stale'/);
});
