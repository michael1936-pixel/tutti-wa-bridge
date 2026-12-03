// npm test (node --test test/*.test.js)  — a message all the way: the number's REAL handlers
// (session.js, messages.upsert) on a socket of the test's own, into a server of the test's own.
// No WhatsApp, no network beyond 127.0.0.1.
//
// 2026-12-03: "msg is not defined" in the private line passed every test there was and stopped
// every private request for 8 minutes. The first test below fails on it.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';
import http from 'http';
import { EventEmitter } from 'events';

const PHONE = '972500000001';
const DRIVER = '972500000011';
const GROUP = '120363000000000001@g.us';

// ---- the server: answers what the test told it to, remembers what came ------
const got = [];                         // { path, body }
const plan = { private: [], group: [] };  // the next answers: a status, or 'drop' (the line cut)
const waiters = [];
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const kind = req.url.startsWith('/private') ? 'private' : 'group';
    const next = plan[kind].shift() ?? 200;
    got.push({ path: req.url, body: JSON.parse(raw || '{}'), answered: next });
    for (const w of waiters.splice(0)) w();
    if (next === 'drop') { req.socket.destroy(); return; }
    res.writeHead(next, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: next === 200 }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const until = async (cond, ms = 4_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => { waiters.push(r); setTimeout(r, 25); });
  }
};

// ---- the number: its real code, a socket that is only an event emitter ------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-e2e-'));
process.env.AUTH_DIR = dir;
process.env.LOG_LEVEL = 'silent';
process.env.WEBHOOK_URL = `${base}/private`;
process.env.GROUP_FEED_WEBHOOK_URL = `${base}/group`;
process.env.INBOX_JOURNAL = 'on';
fs.mkdirSync(path.join(dir, 'auth', PHONE), { recursive: true });
fs.writeFileSync(path.join(dir, 'auth', PHONE, 'creds.json'), JSON.stringify({ registered: true }));

let ev = null;
let ws = null;
const posted = [];                      // what the number sent to WhatsApp: { jid, text, edit }
globalThis.__bridgeInboxRules = {
  retainMs: 3_600_000, maxAgeMs: 3_600_000, lostAckMs: 15 * 60_000,
  privateRetryMs: [0], groupRetryMs: [0],        // no pause: the test calls the tick itself
};
globalThis.__bridgeTestSocket = () => {
  ev = new EventEmitter();
  ws = new EventEmitter();
  const real = {
    ev,
    ws,
    sendMessage: async (jid, content, opts) => {
      posted.push({ jid, text: content?.text, edit: content?.edit?.id || null });
      return { key: { remoteJid: jid, fromMe: true, id: opts?.messageId || `SENT${posted.length}` }, message: { conversation: content?.text } };
    },
    user: { id: `${PHONE}:1@s.whatsapp.net` },
    authState: { creds: { registered: true } },
    groupMetadata: async (jid) => ({ id: jid, subject: 'קבוצת בדיקה', participants: [] }),
    end: () => {},
  };
  // Anything else the number asks of its socket answers nothing.
  return new Proxy(real, {
    get: (t, p) => (p in t ? t[p] : p === 'then' ? undefined : async () => undefined),
  });
};

const session = await import('../session.js');
assert.equal(await session.restoreSession(PHONE), true);
ev.emit('connection.update', { connection: 'open' });

let n = 0;
const id = () => `E2E${String(++n).padStart(17, '0')}`;
const nowSec = () => Math.round(Date.now() / 1000);
const reply = (text) => ({ extendedTextMessage: { text, contextInfo: { stanzaId: '3EB0000000000000000001', quotedMessage: { conversation: '13:15 ים פת 220' } } } });
const privateMsg = (message) => ({ key: { remoteJid: `${DRIVER}@s.whatsapp.net`, id: id(), fromMe: false }, message, messageTimestamp: nowSec(), pushName: 'נהג' });
const groupMsg = (message) => ({ key: { remoteJid: GROUP, id: id(), fromMe: false, participant: `${DRIVER}@s.whatsapp.net` }, message, messageTimestamp: nowSec(), pushName: 'נהג' });
const upsert = (m, type = 'notify') => ev.emit('messages.upsert', { type, messages: [m] });
const inboxStats = () => session.snapshotOf(PHONE).inbox;
const settled = () => until(() => inboxStats().open === 0);

test('a private "ת" on a post reaches the server whole — words, driver, the post he answered', async () => {
  const m = privateMsg(reply('ת'));
  upsert(m);
  await until(() => got.some((g) => g.body.wa_message_id === m.key.id));
  const { path: p, body } = got.find((g) => g.body.wa_message_id === m.key.id);
  assert.equal(p, '/private');
  assert.equal(body.text, 'ת');
  assert.equal(body.station_phone, PHONE);
  assert.equal(body.driver_phone, DRIVER);
  assert.equal(body.direction, 'incoming');
  assert.equal(body.quoted_wa_message_id, '3EB0000000000000000001');
  assert.equal(body.quoted_text, '13:15 ים פת 220');
  await settled();
});

test('a "ת" in a group with disappearing messages reaches the server (the request of 12:48, 2026-12-03)', async () => {
  const m = groupMsg({ ephemeralMessage: { message: reply('ת') } });
  upsert(m);
  await until(() => got.some((g) => g.body.wa_message_id === m.key.id));
  const { path: p, body } = got.find((g) => g.body.wa_message_id === m.key.id);
  assert.equal(p, '/group');
  assert.equal(body.text, 'ת');
  assert.equal(body.wa_group_jid, GROUP);
  assert.equal(body.group_name, 'קבוצת בדיקה');
  assert.equal(body.quoted_wa_message_id, '3EB0000000000000000001');
  await settled();
});

test('a private request in a wrapper is read too, and one held by WhatsApp says so', async () => {
  const m = privateMsg({ ephemeralMessage: { message: { conversation: 'ת #4SAZ' } } });
  upsert(m, 'append');
  await until(() => got.some((g) => g.body.wa_message_id === m.key.id));
  const { body } = got.find((g) => g.body.wa_message_id === m.key.id);
  assert.equal(body.text, 'ת #4SAZ');
  assert.equal(body.held, true);
  await settled();
});

test('the server fails (500), then the line is cut: the request stays open and arrives on the third try', async () => {
  plan.private.push(500, 'drop');
  const m = privateMsg({ conversation: 'ת 5' });
  upsert(m);
  const tries = () => got.filter((g) => g.body.wa_message_id === m.key.id);
  await until(() => tries().length === 1);
  await until(() => inboxStats().waiting === 1);         // not closed: it waits to be tried again
  await session.inboxTick();
  await until(() => tries().length === 2);
  await until(() => inboxStats().waiting === 1);
  await session.inboxTick();
  await until(() => tries().length === 3);
  await settled();
  assert.deepEqual(tries().map((t) => t.answered), [500, 'drop', 200]);
  assert.equal(tries()[2].body.text, 'ת 5');
  assert.equal(tries()[2].body.driver_phone, DRIVER);
  // closed for good: nothing more leaves
  await session.inboxTick();
  assert.equal(tries().length, 3);
});

test('a group message the server fails twice is tried again by the journal', async () => {
  plan.group.push(500, 500);           // the group line's own two tries
  const m = groupMsg({ conversation: 'ת' });
  upsert(m);
  const tries = () => got.filter((g) => g.body.wa_message_id === m.key.id);
  await until(() => tries().length === 2, 8_000);
  await until(() => inboxStats().waiting === 1);
  await session.inboxTick();
  await until(() => tries().length === 3);
  await settled();
  assert.equal(tries()[2].answered, 200);
});

test('what has no words is closed and not sent; the count of what came equals what was answered for', async () => {
  const before = got.length;
  upsert(groupMsg({ reactionMessage: { text: '👍', key: { id: 'X' } } }));
  upsert(privateMsg({ reactionMessage: { text: '👍', key: { id: 'X' } } }));
  await new Promise((r) => setTimeout(r, 150));
  await settled();
  assert.equal(got.length, before);
  const st = inboxStats();
  assert.equal(st.mode, 'on');
  assert.equal(st.in, 7);
  assert.equal(st.sent, 5);
  assert.equal(st.skipped, 2);
  assert.equal(st.open, 0);
  assert.equal(st.in, st.sent + st.skipped + st.refused + st.expired + st.open);
});

// ---- a group the number cannot read (restricted.js, 2026-12-04) ------------
const RESTRICTED = '120363000000000077@g.us';
const emptyFrame = (i) => ws.emit('frame', {
  tag: 'message',
  attrs: { from: RESTRICTED, id: `DROP${i}`, type: 'text', participant: `1000000000000${i}@lid`, addressing_mode: 'lid' },
  content: [{ tag: 'unavailable', attrs: { type: 'sender_drop' } }, { tag: 'reporting', attrs: {} }],
});
const restrictedNow = () => session.snapshotOf(PHONE).restrictedGroups.map((g) => g.jid);

test('a group that hands over empty messages is mapped, and a post to it asks for an answer in private', async () => {
  const { RESTRICTED_NOTE_DEFAULT } = await import('../restricted.js');
  // before: a post goes out as it is
  let out = await session.runRoute('POST /send', { body: { session: PHONE, jid: RESTRICTED, text: '13:15 ים פת 220', noTyping: true } });
  assert.equal(out.code, 200);
  assert.equal(posted.at(-1).text, '13:15 ים פת 220');
  assert.deepEqual(restrictedNow(), []);

  emptyFrame(1); emptyFrame(2);
  assert.deepEqual(restrictedNow(), []);
  emptyFrame(3);
  assert.deepEqual(restrictedNow(), [RESTRICTED]);

  // the map is on the volume: the next process knows at once
  const file = JSON.parse(fs.readFileSync(path.join(dir, 'restricted', `${PHONE}.json`), 'utf8'));
  assert.deepEqual(Object.keys(file.groups), [RESTRICTED]);

  // its own route, and /groups' word on the group
  const map = await session.runRoute('GET /restricted-groups', { query: { session: PHONE } });
  assert.equal(map.code, 200);
  assert.equal(map.body.total, 1);
  assert.equal(map.body.groups[0].jid, RESTRICTED);
  assert.equal(map.body.groups[0].drops, 3);
  assert.equal(map.body.groups[0].senders, 3);

  // a post to it carries the line; one to another group, and a private message, do not
  out = await session.runRoute('POST /send', { body: { session: PHONE, jid: RESTRICTED, text: '14:00 בב ים 180', noTyping: true } });
  assert.equal(out.code, 200);
  assert.equal(out.body.restricted, true);
  assert.equal(posted.at(-1).text, `14:00 בב ים 180\n\n${RESTRICTED_NOTE_DEFAULT}`);
  out = await session.runRoute('POST /send', { body: { session: PHONE, jid: GROUP, text: '14:00 בב ים 180', noTyping: true } });
  assert.equal(out.body.restricted, undefined);
  assert.equal(posted.at(-1).text, '14:00 בב ים 180');

  // an edit of the post keeps the line, once
  out = await session.runRoute('POST /edit', { body: { session: PHONE, jid: RESTRICTED, id: 'SENT1', text: '14:00 בב ים 180 ✅' } });
  assert.equal(out.code, 200);
  assert.equal(posted.at(-1).edit, 'SENT1');
  assert.equal(posted.at(-1).text, `14:00 בב ים 180 ✅\n\n${RESTRICTED_NOTE_DEFAULT}`);
});

test('the admins turned the setting off: five readable messages, and the group is read and posted to as any other', async () => {
  for (let i = 0; i < 5; i++) {
    const m = groupMsg({ conversation: `הודעה ${i}` });
    m.key.remoteJid = RESTRICTED;
    upsert(m);
  }
  await until(() => restrictedNow().length === 0);
  const out = await session.runRoute('POST /send', { body: { session: PHONE, jid: RESTRICTED, text: '15:00 ים בב 200', noTyping: true } });
  assert.equal(out.body.restricted, undefined);
  assert.equal(posted.at(-1).text, '15:00 ים בב 200');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'restricted', `${PHONE}.json`), 'utf8')).groups, {});
  await settled();
});

test.after(async () => {
  await session.shutdownSessions().catch(() => {});
  server.close();
});
