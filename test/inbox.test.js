// npm test (node --test test/*.test.js)  — the inbox journal (2026-12-03); no WhatsApp.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { makeInbox, inboxKind, inboxKey, inboxMode, INBOX_DEFAULTS } from '../inbox.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 3, 20, 24, 0);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-test-'));
const priv = (id, text = 'ת') => ({
  key: { remoteJid: '972500000011@s.whatsapp.net', id, fromMe: false },
  message: { extendedTextMessage: { text, contextInfo: { stanzaId: '3EB0000000000000000001' } } },
  messageTimestamp: Math.round(T0 / 1000),
  pushName: 'נהג',
});
const group = (id, text = 'ת') => ({
  key: { remoteJid: '120363000000000001@g.us', id, fromMe: false, participant: '10000000000001@lid' },
  message: { ephemeralMessage: { message: { conversation: text } } },
  messageTimestamp: Math.round(T0 / 1000),
});
const clock = (start = T0) => { let t = start; const now = () => t; now.add = (ms) => { t += ms; }; return now; };

test('inbox: what is kept — a private message and a group one; not our own, a status, or one that did not decrypt', () => {
  assert.equal(inboxKind(priv('A')), 'p');
  assert.equal(inboxKind(group('B')), 'g');
  assert.equal(inboxKind({ ...priv('A'), key: { ...priv('A').key, fromMe: true } }), null);
  assert.equal(inboxKind({ ...priv('A'), key: { ...priv('A').key, remoteJid: 'status@broadcast' } }), null);
  assert.equal(inboxKind({ key: priv('A').key }), null);
  assert.equal(inboxKey(priv('A')), '972500000011@s.whatsapp.net|A');
  assert.equal(inboxMode({}), 'off');
  assert.equal(inboxMode({ INBOX_JOURNAL: 'ON' }), 'on');
  assert.equal(inboxMode({ INBOX_JOURNAL: 'record' }), 'record');
  assert.equal(inboxMode({ INBOX_JOURNAL: 'yes' }), 'off');
});

test('inbox: a message the server answered for is closed, and nothing is sent again', () => {
  const now = clock();
  const inbox = makeInbox({ dir: tmp(), now });
  inbox.load();
  const k = inbox.note(priv('A'), T0);
  assert.ok(k);
  assert.equal(inbox.stats().open, 1);
  assert.equal(inbox.done(k, 'sent:200'), true);
  now.add(HOUR);
  assert.deepEqual(inbox.due(), []);
  assert.deepEqual({ in: inbox.stats().in, sent: inbox.stats().sent, open: inbox.stats().open }, { in: 1, sent: 1, open: 0 });
});

test('inbox: the 8 minutes of 2026-12-03 — a fault in the code leaves the request open, and it is read back whole', () => {
  const now = clock();
  const inbox = makeInbox({ dir: tmp(), now });
  inbox.load();
  const k = inbox.note(priv('A', 'ת #4SAZ'), T0);
  inbox.failed(k);                              // "msg is not defined"
  assert.deepEqual(inbox.due(), []);            // its pause first: 5 seconds
  now.add(5_000);
  const again = inbox.due();
  assert.equal(again.length, 1);
  assert.equal(again[0].kind, 'p');
  assert.equal(again[0].m.message.extendedTextMessage.text, 'ת #4SAZ');
  assert.equal(again[0].m.message.extendedTextMessage.contextInfo.stanzaId, '3EB0000000000000000001');
  assert.equal(again[0].m.messageTimestamp, Math.round(T0 / 1000));
  assert.equal(again[0].m.pushName, 'נהג');
  // on its way: not handed out twice
  assert.deepEqual(inbox.due(), []);
  // failed again: the pause grows (20 s), then it goes and is closed
  inbox.failed(k);
  now.add(19_000);
  assert.deepEqual(inbox.due(), []);
  now.add(1_000);
  assert.equal(inbox.due().length, 1);
  inbox.done(k, 'sent:200');
  assert.equal(inbox.stats().open, 0);
  assert.equal(inbox.stats().replayed, 2);
});

test('inbox: a deploy in the middle — the next process finds what was open, and only that', () => {
  const dir = tmp();
  const now = clock();
  const before = makeInbox({ dir, now });
  before.load();
  const a = before.note(priv('A'), T0);
  before.note(priv('B', 'ת 5'), T0);            // in the middle of its way when the process died
  before.note(group('G', 'ת'), T0);
  before.done(a, 'sent:200');
  now.add(40_000);
  const after = makeInbox({ dir, now });
  assert.equal(after.load(), 2);
  const again = after.due();
  assert.deepEqual(again.map((e) => e.kind).sort(), ['g', 'p']);
  assert.ok(again.every((e) => e.old));
  assert.equal(again.find((e) => e.kind === 'p').m.message.extendedTextMessage.text, 'ת 5');
  assert.equal(again.find((e) => e.kind === 'g').m.message.ephemeralMessage.message.conversation, 'ת');
  for (const e of again) after.done(e.k, 'sent:200');
  // and the one after that finds nothing
  const third = makeInbox({ dir, now });
  assert.equal(third.load(), 0);
});

test('inbox: a line cut by a crash does not hide the lines around it', () => {
  const dir = tmp();
  const now = clock();
  const before = makeInbox({ dir, now });
  before.load();
  before.note(priv('A'), T0);
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  fs.appendFileSync(file, '{"t":"in","k":"x|TORN","kind":"p","at":1');     // no newline, no end
  const after = makeInbox({ dir, now });
  assert.equal(after.load(), 1);
  const k = after.note(priv('C'), T0);          // written on a line of its own
  after.failed(k);
  now.add(5_000);
  assert.equal(after.due().length, 2);
});

test('inbox: handed on and never answered for — tried again after 15 minutes, not before', () => {
  const now = clock();
  const inbox = makeInbox({ dir: tmp(), now });
  inbox.load();
  inbox.note(group('G'), T0);                   // sent to the supervisor; no word came back
  now.add(14 * MIN);
  assert.deepEqual(inbox.due(), []);
  now.add(MIN);
  assert.equal(inbox.due().length, 1);
  assert.equal(inbox.stats().lost, 1);
});

test('inbox: a request that came more than an hour ago is closed, not sent', () => {
  const now = clock();
  const inbox = makeInbox({ dir: tmp(), now });
  inbox.load();
  const k = inbox.note(priv('A'), T0);
  inbox.failed(k);
  now.add(INBOX_DEFAULTS.maxAgeMs + MIN);
  assert.deepEqual(inbox.due(), []);
  assert.equal(inbox.stats().open, 0);
  assert.equal(inbox.stats().expired, 1);
});

test('inbox: the same message given again while it is open is written once', () => {
  const dir = tmp();
  const now = clock();
  const inbox = makeInbox({ dir, now });
  inbox.load();
  const k1 = inbox.note(priv('A'), T0);
  const k2 = inbox.note(priv('A'), T0);
  assert.equal(k1, k2);
  assert.equal(inbox.stats().in, 1);
  const lines = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
});

test('inbox: picture previews are not written, bytes are written short', () => {
  const dir = tmp();
  const inbox = makeInbox({ dir, now: clock() });
  inbox.load();
  const m = group('P');
  m.message = { imageMessage: { caption: 'ת', jpegThumbnail: Buffer.alloc(20_000, 7), mediaKey: Buffer.from([1, 2, 3]) } };
  inbox.note(m, T0);
  const text = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8');
  assert.ok(text.length < 1_000, String(text.length));
  assert.ok(!text.includes('jpegThumbnail'));
  assert.equal(JSON.parse(text).m.message.imageMessage.mediaKey, 'AQID');
});

test('inbox: a file is deleted an hour after its last line, with what was open in it (Michael: «תקצר לשעה»)', () => {
  const dir = tmp();
  const now = clock();                          // 20:24 — the file of 20:20–20:30
  const inbox = makeInbox({ dir, now });
  inbox.load();
  inbox.note(priv('A'), T0);
  assert.deepEqual(fs.readdirSync(dir), ['202612032020.jsonl']);
  now.add(65 * MIN);                            // 21:29: its last line may be of 20:30 — not an hour yet
  assert.equal(inbox.sweep(), 0);
  now.add(2 * MIN);                             // 21:31
  assert.equal(inbox.sweep(), 1);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(inbox.stats().open, 0);
  assert.equal(INBOX_DEFAULTS.retainMs, HOUR);
  assert.equal(INBOX_DEFAULTS.maxAgeMs, HOUR);
});

test('inbox: the first night\'s files (a file per hour) are read and deleted by the same rule', () => {
  const dir = tmp();
  const now = clock();
  fs.writeFileSync(path.join(dir, '2026120320.jsonl'), JSON.stringify({ t: 'in', k: 'a@s.whatsapp.net|OLD', kind: 'p', at: T0, ts: T0, m: priv('OLD') }) + '\n');
  const inbox = makeInbox({ dir, now });
  assert.equal(inbox.load(), 1);
  assert.equal(inbox.due().length, 1);
  now.add(97 * MIN);                            // 22:01: an hour after 21:00
  assert.equal(inbox.sweep(), 1);
  // and a process that starts later does not read such a file at all
  fs.writeFileSync(path.join(dir, '2026120320.jsonl'), 'x\n');
  assert.equal(makeInbox({ dir, now }).load(), 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('inbox: a message WhatsApp held for hours still gets its hour of tries from when it came', () => {
  const now = clock();
  const inbox = makeInbox({ dir: tmp(), now });
  inbox.load();
  const k = inbox.note(priv('A'), T0 - 5 * HOUR);     // sent five hours ago, handed over now
  inbox.failed(k);
  now.add(5_000);
  assert.equal(inbox.due().length, 1);
});

test('inbox: before load() nothing is written — the message is handled the old way', () => {
  const dir = tmp();
  const inbox = makeInbox({ dir, now: clock() });
  assert.equal(inbox.note(priv('A'), T0), null);
  assert.deepEqual(fs.readdirSync(dir), []);
});
