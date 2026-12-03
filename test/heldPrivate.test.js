// npm test (node --test test/*.test.js)  — held private messages and statuses (2026-12-02); no WhatsApp.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-'));
process.env.AUTH_DIR = dir;
process.env.LOG_LEVEL = 'silent';
const session = await import('../session.js');

const MIN = 60_000;
const msg = (jid, ageMs, now, extra = {}) => ({
  key: { remoteJid: jid, id: 'X', fromMe: false, ...extra },
  messageTimestamp: Math.round((now - ageMs) / 1000),
});

test('held: the two requests of 17:12/17:13, held ~55 minutes, are passed on now', () => {
  const now = Date.UTC(2026, 11, 2, 18, 8);
  assert.equal(session.heldPrivateVerdict(msg('972500000011@s.whatsapp.net', 56 * MIN, now), now), 'pass');
  assert.equal(session.heldPrivateVerdict(msg('10000000000001@lid', 55 * MIN, now), now), 'pass');
  // within six hours, not beyond
  assert.equal(session.heldPrivateVerdict(msg('972500000011@s.whatsapp.net', 5.9 * 60 * MIN, now), now), 'pass');
  assert.equal(session.heldPrivateVerdict(msg('972500000011@s.whatsapp.net', 6.1 * 60 * MIN, now), now), 'too_old');
});

test('held: groups, statuses, our own and timeless messages are not private requests', () => {
  const now = Date.now();
  assert.equal(session.heldPrivateVerdict(msg('120363000000000001@g.us', MIN, now), now), 'not_private');
  assert.equal(session.heldPrivateVerdict(msg('status@broadcast', MIN, now), now), 'not_private');
  assert.equal(session.heldPrivateVerdict(msg('972500000011@s.whatsapp.net', MIN, now, { fromMe: true }), now), 'not_private');
  assert.equal(session.heldPrivateVerdict({ key: { remoteJid: '972500000011@s.whatsapp.net' } }, now), 'no_time');
  // a protobuf Long, as Baileys sometimes gives it
  const long = { key: { remoteJid: '972500000011@s.whatsapp.net' }, messageTimestamp: { toNumber: () => Math.round((now - MIN) / 1000) } };
  assert.equal(session.heldPrivateVerdict(long, now), 'pass');
});

test('status: only status@broadcast is a status, and the door acks it plainly', () => {
  assert.equal(session.isStatusJid('status@broadcast'), true);
  assert.equal(session.isStatusJid('972500000011@s.whatsapp.net'), false);
  assert.equal(session.isStatusJid('120363000000000001@g.us'), false);
  assert.equal(session.isStatusJid(undefined), false);
  assert.equal(globalThis.__bridgeStatus.plainAck('status@broadcast'), true);
  assert.equal(globalThis.__bridgeStatus.plainAck('120363000000000001@g.us'), false);
});

test('status stanza: a held <status> (tag status, not message) gets the ack WhatsApp waits for', () => {
  const node = { tag: 'status', attrs: { from: 'status@broadcast', id: 'AC1B93061E7604C94FEEE4D7CB103D5C', type: 'media', offline: '3', participant: '10000000000001@lid' }, content: [] };
  assert.deepEqual(session.statusAckOf(node), {
    tag: 'ack',
    attrs: { id: 'AC1B93061E7604C94FEEE4D7CB103D5C', to: 'status@broadcast', class: 'status', participant: '10000000000001@lid', type: 'media' },
  });
  assert.equal(session.statusAckOf({ tag: 'message', attrs: { from: 'status@broadcast', id: 'X' } }), null);
  assert.equal(session.statusAckOf({ tag: 'status', attrs: { from: 'status@broadcast' } }), null);
});

test('unknown stanza: a held one of a tag nobody answers gets an ack of its class; known tags and live ones do not', () => {
  const held = { tag: 'newthing', attrs: { from: 'status@broadcast', id: 'N1', type: 'x', offline: '2', participant: '10000000000001@lid' } };
  assert.deepEqual(session.unknownStanzaOf(held), {
    ack: { tag: 'ack', attrs: { id: 'N1', to: 'status@broadcast', class: 'newthing', participant: '10000000000001@lid', type: 'x' } },
  });
  assert.deepEqual(session.unknownStanzaOf({ tag: 'newthing', attrs: { from: 'a@s.whatsapp.net', id: 'N2' } }), { note: true });
  for (const tag of ['message', 'receipt', 'notification', 'call', 'status', 'iq', 'ack', 'ib', 'presence', 'chatstate']) {
    assert.equal(session.unknownStanzaOf({ tag, attrs: { from: 'a@s.whatsapp.net', id: 'K', offline: '1' } }), null, tag);
  }
  assert.equal(session.unknownStanzaOf({ tag: 'newthing', attrs: { offline: '1' } }), null);
});

test('words: a "ת" in a disappearing-messages group (ephemeralMessage) is read, as a bare one is (2026-12-03)', async () => {
  const { messageWords } = await import('../quoted.js');
  const reply = { extendedTextMessage: { text: 'ת', contextInfo: { stanzaId: '3EB0000000000000000001' } } };
  assert.equal(messageWords(reply), 'ת');
  assert.equal(messageWords({ ephemeralMessage: { message: reply } }), 'ת');
  assert.equal(messageWords({ deviceSentMessage: { message: { conversation: 'ת' } } }), 'ת');
  assert.equal(messageWords({ reactionMessage: { text: '👍' } }), '');
});

test('shape: the kinds of a message, through its wrappers, never its words', () => {
  const m = { messageContextInfo: {}, ephemeralMessage: { message: { extendedTextMessage: { text: 'secret words' } } } };
  assert.equal(session.messageShape(m), 'ephemeralMessage>extendedTextMessage');
  assert.equal(session.messageShape({ reactionMessage: { text: '👍' } }), 'reactionMessage');
  assert.ok(!session.messageShape(m).includes('secret'));
});

test('a message with nothing to decrypt: its <unavailable> type and its chat are told, never content', () => {
  const node = (content, attrs = {}) => ({ tag: 'message', attrs: { from: '120363000000000001@g.us', type: 'text', id: 'X', ...attrs }, content });
  assert.deepEqual(session.contentlessOf(node([{ tag: 'unavailable', attrs: { type: 'hosted_unavailable_fanout' } }], { addressing_mode: 'lid' })), {
    jid: '120363000000000001@g.us', kind: 'hosted_unavailable_fanout', tags: 'unavailable', type: 'text', addressing: 'lid',
  });
  assert.equal(session.contentlessOf(node([{ tag: 'unavailable', attrs: {} }])).kind, 'unavailable');
  assert.equal(session.contentlessOf(node([{ tag: 'reporting', attrs: {} }])).kind, 'no_unavailable');
  // a message with something to decrypt, and every other stanza: nothing to tell
  assert.equal(session.contentlessOf(node([{ tag: 'enc', attrs: { type: 'skmsg' } }])), null);
  assert.equal(session.contentlessOf(node([{ tag: 'plaintext', attrs: {} }])), null);
  assert.equal(session.contentlessOf({ tag: 'receipt', attrs: {}, content: [] }), null);
  assert.equal(session.contentlessOf(node(undefined)), null);
});
