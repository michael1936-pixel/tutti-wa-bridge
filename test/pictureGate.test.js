import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PICTURE, makePictureGate, readPicture, silentTry } from '../pictureGate.js';
import { countsAsStuck, kindOfQuery, makeQueryTrace } from '../queryTrace.js';

// 2026-11-29, Michael «כן, תבנה תיקון»: every restart of 053-375-3887 and 058-711-5623 for
// "query_timeouts" since the trace went up was ten unanswered PICTURE reads in a minute, on a
// number that heard its groups all along.

const WA = 's.whatsapp.net';
const picture = (target, token = false) => ({
  tag: 'iq', attrs: { target, to: WA, type: 'get', xmlns: 'w:profile:picture' },
  content: [{ tag: 'picture', attrs: { type: 'image', query: 'url' } }, ...(token ? [{ tag: 'tctoken', attrs: {}, content: new Uint8Array([1, 2]) }] : [])],
});
// What Baileys throws: a timeout of the whole query, and WhatsApp's own "no".
const timedOut = () => Object.assign(new Error('Timed Out'), { output: { statusCode: 408 }, data: { stack: 'x' } });
const saidNo = (code) => Object.assign(new Error('not-authorized'), { output: { statusCode: 500 }, data: code });
const closed = () => Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } });

// ---- the name of a picture question, and that it does not count ----------------------------

test('a picture question says whose it is by and whether it carried his token', () => {
  assert.equal(kindOfQuery(picture('972501234567@s.whatsapp.net')), 'w:profile:picture:get:picture/pn');
  assert.equal(kindOfQuery(picture('1234567890@lid')), 'w:profile:picture:get:picture/lid');
  assert.equal(kindOfQuery(picture('972501234567@s.whatsapp.net', true)), 'w:profile:picture:get:picture+token/pn');
  assert.equal(kindOfQuery(picture('1234567890@lid', true)), 'w:profile:picture:get:picture+token/lid');
  assert.equal(kindOfQuery(picture('1203630000@g.us')), 'w:profile:picture:get:picture/group');
});

test('an unanswered picture read does not count towards a stuck socket; every other question does', () => {
  assert.equal(countsAsStuck('w:profile:picture:get:picture'), false); // the name on the live bridge today
  assert.equal(countsAsStuck('w:profile:picture:get:picture+token/lid'), false);
  assert.equal(countsAsStuck(kindOfQuery(picture('972501234567@s.whatsapp.net'))), false);
  for (const k of ['w:g2:get:query:group', 'w:p:get:ping', 'encrypt:get:key', 'usync:get:usync/message/query[devices+lid]x21+', 'unknown', '', undefined]) {
    assert.equal(countsAsStuck(k), true, String(k));
  }
});

test('the trace: the kind of an open question is read before it is closed; ten spared pictures leave the restart nothing to carry', () => {
  let t = 0;
  const tr = makeQueryTrace({ now: () => t });
  for (let i = 0; i < 10; i++) tr.sent(`p${i}`, picture(`97250000000${i}@s.whatsapp.net`));
  tr.sent('g1', { tag: 'iq', attrs: { to: '1203@g.us', type: 'get', xmlns: 'w:g2' }, content: [{ tag: 'query', attrs: {} }] });
  assert.equal(tr.kindOf('p3'), 'w:profile:picture:get:picture/pn');
  assert.equal(tr.kindOf('nope'), 'unknown');
  assert.equal(tr.kindOf(undefined), 'unknown');
  t = 4_000;
  for (let i = 0; i < 10; i++) {
    const kind = tr.kindOf(`p${i}`);
    tr.timedOut(`p${i}`, { spared: !countsAsStuck(kind) });
  }
  t = 15_000;
  tr.timedOut('g1', { spared: !countsAsStuck(tr.kindOf('g1')) });
  assert.deepEqual(tr.recentKinds(60_000), { 'w:g2:get:query:group': 1 });
  const s = tr.stats();
  assert.equal(s.timed_out, 11);
  assert.equal(s.spared, 10);
  assert.equal(s.timeouts['w:profile:picture:get:picture/pn'], 10); // still counted and shown
});

// ---- what is silence -----------------------------------------------------------------------

test('silence is a timeout with no code from WhatsApp, or nothing after the whole wait', () => {
  assert.equal(silentTry({ url: null, error: timedOut(), waitedMs: 4_000, timeoutMs: 4_000 }), true);
  assert.equal(silentTry({ url: null, error: null, waitedMs: 4_001, timeoutMs: 4_000 }), true);
  assert.equal(silentTry({ url: null, error: null, waitedMs: 600, timeoutMs: 4_000 }), false); // answered: no picture
  assert.equal(silentTry({ url: null, error: saidNo(401), waitedMs: 300, timeoutMs: 4_000 }), false);
  assert.equal(silentTry({ url: null, error: saidNo(404), waitedMs: 300, timeoutMs: 4_000 }), false);
  assert.equal(silentTry({ url: null, error: closed(), waitedMs: 300, timeoutMs: 4_000 }), false);
  assert.equal(silentTry({ url: 'https://x', error: null, waitedMs: 9_999, timeoutMs: 4_000 }), false);
});

// ---- the rest ------------------------------------------------------------------------------

test('a number that got silence four times in a minute rests from pictures two minutes, then asks again', () => {
  let t = 1_000_000;
  const g = makePictureGate({ now: () => t });
  for (let i = 0; i < 3; i++) { assert.equal(g.admit().ok, true); g.note('silent'); t += 5_000; }
  assert.equal(g.admit().ok, true); // three are not enough
  g.note('silent');
  const no = g.admit();
  assert.equal(no.ok, false);
  assert.equal(no.retryInMs, PICTURE.pauseMs);
  t += 60_000;
  assert.equal(g.admit().ok, false);
  assert.equal(g.stats().resting, true);
  assert.equal(g.stats().restLeftSec, 60);
  t += 60_000;
  assert.equal(g.admit().ok, true);
  assert.deepEqual(g.stats(), { asked: 5, url: 0, none: 0, silent: 4, notAsked: 2, rests: 1, resting: false, restLeftSec: 0 });
});

test('silences far apart, and answers between them, never rest the number', () => {
  let t = 0;
  const g = makePictureGate({ now: () => t });
  for (let i = 0; i < 50; i++) {
    assert.equal(g.admit().ok, true, `round ${i}`);
    g.note(i % 3 === 0 ? 'silent' : i % 3 === 1 ? 'url' : 'none');
    t += 7_000; // a silence every 21 s: three in a minute at most
  }
  assert.equal(g.stats().rests, 0);
  assert.equal(g.stats().silent, 17);
});

test('a burst of silence costs four questions, not forty-five', () => {
  let t = 0;
  const g = makePictureGate({ now: () => t });
  let asked = 0;
  for (let i = 0; i < 45; i++) { // the burst of 23:18:56-23:19:22, one read every 0.6 s
    if (g.admit().ok) { asked += 1; g.note('silent'); }
    t += 600;
  }
  assert.equal(asked, 4);
  assert.equal(g.stats().notAsked, 41);
});

// ---- one read ------------------------------------------------------------------------------

const reader = (answers, { lid = null, gate = makePictureGate(), clock = null } = {}) => {
  const asked = [];
  let lidAsked = 0;
  const run = () => readPicture({
    digits: '972501234567',
    gate,
    now: clock ? clock.now : Date.now,
    ask: async (jid) => {
      asked.push(jid);
      const a = answers[asked.length - 1];
      if (clock && a?.takesMs) clock.t += a.takesMs;
      if (a?.error) throw a.error;
      return a?.url;
    },
    findLid: async () => { lidAsked += 1; return lid ? { lid } : { lid: null, attempt: { onWhatsApp: { exists: true, jid: '972501234567@s.whatsapp.net', lid: null } } }; },
  });
  return { run, asked, lidAsked: () => lidAsked, gate };
};

test('a picture that answers: one question, the address, as before', async () => {
  const r = reader([{ url: 'https://pps.whatsapp.net/a.jpg' }]);
  assert.deepEqual(await r.run(), { code: 200, body: { ok: true, url: 'https://pps.whatsapp.net/a.jpg', attempts: [{ jid: '972501234567@s.whatsapp.net', type: 'image', got: 'url' }] } });
  assert.equal(r.lidAsked(), 0);
  assert.equal(r.gate.stats().url, 1);
});

test('a photo he hides is asked again by his LID, and "no photo" is an answer (ok true), as before', async () => {
  const hit = reader([{ error: saidNo(401) }, { url: 'https://pps.whatsapp.net/b.jpg' }], { lid: '77@lid' });
  const a = await hit.run();
  assert.equal(a.body.ok, true);
  assert.equal(a.body.url, 'https://pps.whatsapp.net/b.jpg');
  assert.deepEqual(hit.asked, ['972501234567@s.whatsapp.net', '77@lid']);
  assert.deepEqual(a.body.attempts[0], { jid: '972501234567@s.whatsapp.net', type: 'image', err: 401 });

  const none = reader([{ error: saidNo(404) }, { error: saidNo(404) }], { lid: '77@lid' });
  assert.deepEqual((await none.run()).body, { ok: true, url: null, attempts: [{ jid: '972501234567@s.whatsapp.net', type: 'image', err: 404 }, { jid: '77@lid', type: 'image', err: 404 }] });

  const noLid = reader([{ error: saidNo(404) }]);
  const b = await noLid.run();
  assert.equal(b.body.ok, true);
  assert.equal(b.body.url, null);
  assert.deepEqual(b.body.attempts[1], { onWhatsApp: { exists: true, jid: '972501234567@s.whatsapp.net', lid: null } });
});

test('silence: not asked again by his LID, and it is "not answered" — never kept as "no photo"', async () => {
  const r = reader([{ error: timedOut() }, { url: 'never asked' }], { lid: '77@lid' });
  const a = await r.run();
  assert.deepEqual(a, { code: 200, body: { ok: false, url: null, error: 'no_answer', attempts: [{ jid: '972501234567@s.whatsapp.net', type: 'image', got: 'no_answer' }] } });
  assert.deepEqual(r.asked, ['972501234567@s.whatsapp.net']);
  assert.equal(r.lidAsked(), 0);
  assert.equal(r.gate.stats().silent, 1);
});

test('silence that comes back as nothing after the whole wait (Baileys with no outer timeout) is the same silence', async () => {
  const clock = { t: 0, now: () => clock.t };
  const r = reader([{ takesMs: 4_000 }], { lid: '77@lid', clock });
  const a = await r.run();
  assert.equal(a.body.ok, false);
  assert.equal(a.body.error, 'no_answer');
  assert.equal(r.asked.length, 1);
});

test('silence on the LID question after a real "no" by phone is still "not answered"', async () => {
  const r = reader([{ error: saidNo(401) }, { error: timedOut() }], { lid: '77@lid' });
  const a = await r.run();
  assert.equal(a.body.ok, false);
  assert.equal(a.body.error, 'no_answer');
  assert.equal(a.body.attempts.length, 2);
});

test('a read that broke (the socket closed under it) is "failed", not "no photo", and is not a silence', async () => {
  const r = reader([{ error: closed() }], { lid: '77@lid' });
  const a = await r.run();
  assert.deepEqual(a.body, { ok: false, url: null, error: 'failed', attempts: [{ jid: '972501234567@s.whatsapp.net', type: 'image', err: 428 }] });
  assert.equal(r.asked.length, 1);
  assert.equal(r.gate.stats().silent, 0);
});

test('a resting number answers 429 at once and asks WhatsApp nothing', async () => {
  let t = 0;
  const gate = makePictureGate({ now: () => t });
  for (let i = 0; i < 4; i++) { gate.admit(); gate.note('silent'); }
  const r = reader([{ url: 'https://x' }], { gate });
  const a = await r.run();
  assert.equal(a.code, 429);
  assert.equal(a.body.ok, false);
  assert.equal(a.body.error, 'pictures_resting');
  assert.equal(a.body.retryInMs, PICTURE.pauseMs);
  assert.equal(r.asked.length, 0);
  t = PICTURE.pauseMs;
  assert.equal((await r.run()).body.url, 'https://x');
});

test('four silent reads in a row through the route rest the number', async () => {
  const gate = makePictureGate();
  for (let i = 0; i < 4; i++) {
    const r = reader([{ error: timedOut() }], { gate });
    assert.equal((await r.run()).body.error, 'no_answer');
  }
  assert.equal((await reader([{ url: 'https://x' }], { gate }).run()).code, 429);
});

// ---- the wiring ----------------------------------------------------------------------------

test('the wiring: a picture timeout is spared, the read waits 4 s, /diag shows the picture counts', () => {
  const session = readFileSync(new URL('../session.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(session.includes('const pictureOnly = QUERY_TIMEOUT.test(msg) && !countsAsStuck(queryTraceOf(s).kindOf(timedOutId));'));
  assert.ok(session.includes('const spared = lidOnly || pictureOnly;'));
  assert.ok(session.includes('if (QUERY_TIMEOUT.test(msg)) queryTraceOf(s).timedOut(timedOutId, { spared });'));
  assert.ok(session.includes('if (QUERY_TIMEOUT.test(msg) && s.health && !spared) {'));
  // The kind is read BEFORE the trace closes the question.
  assert.ok(session.indexOf('queryTraceOf(s).kindOf(timedOutId)') < session.indexOf('queryTraceOf(s).timedOut(timedOutId, { spared })'));
  assert.ok(session.includes("ask: (jid) => s.sock.profilePictureUrl(jid, 'image', PICTURE.timeoutMs),"));
  assert.ok(session.includes('gate: pictureGateOf(s),'));
  assert.ok(session.includes('pictures: s.pictureGate ? s.pictureGate.stats() : null,'));
  assert.equal(PICTURE.timeoutMs, 4_000);
  // The restart rule for every other question is as it was.
  assert.ok(session.includes('const STUCK_SOCKET = { windowMs: 60_000, timeouts: 2, minGapMs: 5 * 60_000, quietMs: 45_000, floodTimeouts: 10 };'));
});
