import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  signalLineKind,
  makeSignalNoiseCounter,
  signalFilterOn,
  installSignalConsoleFilter,
} from '../signalNoise.js';

// 2026-12-02: on shard "b" libsignal printed hundreds of session records a minute — private
// keys included — and Railway's rate limit dropped the bridge's own lines.

const KEY = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
const sessionEntry = { indexInfo: { closed: -1 }, currentRatchet: { rootKey: KEY, ephemeralKeyPair: { privKey: KEY } } };

test('each libsignal line is named by its kind', () => {
  assert.equal(signalLineKind(['Closing session:', sessionEntry]), 'closing_session');
  assert.equal(signalLineKind(['Opening session:', sessionEntry]), 'opening_session');
  assert.equal(signalLineKind(['Removing old closed session:', sessionEntry]), 'removing_old_session');
  assert.equal(signalLineKind(['Session already closed', sessionEntry]), 'session_already_closed');
  assert.equal(signalLineKind(['Session already open']), 'session_already_open');
  assert.equal(signalLineKind(['Decrypted message with closed session.']), 'decrypted_with_closed_session');
  assert.equal(signalLineKind(['Closing open session in favor of incoming prekey bundle']), 'closing_open_session_for_prekey');
  assert.equal(signalLineKind(['Failed to decrypt message with any known session...']), 'decrypt_failed_all_sessions');
  assert.equal(signalLineKind(['Migrating session to:', 'v1']), 'migrating_session');
});

test('"Session error:" is named by its error', () => {
  const bad = new Error('Bad MAC');
  assert.equal(signalLineKind(['Session error:' + bad, bad.stack]), 'bad_mac');
  assert.equal(signalLineKind(['Session error:MessageCounterError: Key used already or never filled', 'stack']), 'key_used');
  assert.equal(signalLineKind(['Session error:Error: No session record', 'stack']), 'session_error');
});

test('every other line is not libsignal\'s', () => {
  assert.equal(signalLineKind(['worker.js: started without BRIDGE_WORKER_PHONE / IPC channel']), null);
  assert.equal(signalLineKind(['closing session: lower case is someone else']), null);
  assert.equal(signalLineKind([{ msg: 'Closing session:' }]), null);
  assert.equal(signalLineKind([]), null);
  assert.equal(signalLineKind(undefined), null);
});

test('every console line in libsignal\'s own source is recognized', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = path.join(here, '..', 'node_modules', 'libsignal', 'src');
  let names;
  try { names = readdirSync(src).filter((f) => f.endsWith('.js')); } catch (_) { return; /* not installed */ }
  const found = [];
  for (const f of names) {
    for (const line of readFileSync(path.join(src, f), 'utf8').split('\n')) {
      if (line.trim().startsWith('//')) continue;
      const m = /console\.\w+\(\s*(["'])(.*?)\1/.exec(line);
      if (m) found.push(m[2]);
    }
  }
  assert.ok(found.length >= 10, `found only ${found.length}`);
  for (const literal of found) assert.notEqual(signalLineKind([literal]), null, literal);
});

test('the counter hands over what it counted, once', () => {
  const c = makeSignalNoiseCounter();
  assert.equal(c.take(), null);
  c.add('bad_mac'); c.add('bad_mac'); c.add('closing_session');
  assert.deepEqual(c.take(), { total: 3, counts: { bad_mac: 2, closing_session: 1 } });
  assert.equal(c.take(), null);
});

test('SIGNAL_LOG_FILTER=off turns it off; anything else (or nothing) keeps it on', () => {
  assert.equal(signalFilterOn({}), true);
  assert.equal(signalFilterOn({ SIGNAL_LOG_FILTER: 'on' }), true);
  assert.equal(signalFilterOn({ SIGNAL_LOG_FILTER: 'OFF' }), false);
});

function fakeConsole() {
  const out = [];
  const c = {};
  for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace']) c[m] = (...a) => out.push([m, ...a]);
  return { c, out };
}

test('libsignal\'s lines are swallowed and summed up; every other line goes out as it was', () => {
  const { c, out } = fakeConsole();
  const summaries = [];
  let tick = null;
  let t = 0;
  const f = installSignalConsoleFilter({
    target: c,
    onSummary: (s) => summaries.push(s),
    now: () => t,
    setIntervalFn: (fn) => { tick = fn; return 1; },
    clearIntervalFn: () => {},
  });
  const bad = new Error('Bad MAC');
  c.info('Closing session:', sessionEntry);
  c.error('Session error:' + bad, bad.stack);
  c.error('Session error:' + bad, bad.stack);
  c.warn('Decrypted message with closed session.');
  c.log('hello', 1);
  c.error('something else broke');
  assert.deepEqual(out, [['log', 'hello', 1], ['error', 'something else broke']]);
  // Never a key in what went out, nor in the summary.
  assert.ok(!JSON.stringify(out).includes('privKey'));

  t = 60_000;
  tick();
  assert.deepEqual(summaries, [{ total: 4, counts: { closing_session: 1, bad_mac: 2, decrypted_with_closed_session: 1 }, periodSec: 60 }]);
  assert.ok(!JSON.stringify(summaries).includes('privKey'));
  t = 120_000;
  tick(); // nothing counted: no line
  assert.equal(summaries.length, 1);

  c.info('Opening session:', sessionEntry);
  t = 130_000;
  assert.deepEqual(f.flush(), { total: 1, counts: { opening_session: 1 }, periodSec: 10 });

  f.uninstall();
  c.info('Closing session:', 'now printed');
  assert.deepEqual(out.at(-1), ['info', 'Closing session:', 'now printed']);
});

test('a summary that throws never breaks the console', () => {
  const { c, out } = fakeConsole();
  const f = installSignalConsoleFilter({
    target: c,
    onSummary: () => { throw new Error('logger gone'); },
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  c.warn('Session already open');
  assert.doesNotThrow(() => f.flush());
  c.log('still here');
  assert.deepEqual(out, [['log', 'still here']]);
  f.uninstall();
});
