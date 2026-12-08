import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isOthersPrivateChat, makeOwnWatch, ownPhonePrivateReceipt } from '../retryMode.js';

// 2026-12-08, Michael «למה זה שוב קורה?»: the bot's private answers to a driver stood on
// the number's own phone as «בהמתנה להודעה זו» - only group posts were watched.

const me = { id: '972500000001:7@s.whatsapp.net', lid: '10000000000009:7@lid' };
const DRIVER = '972500000011@s.whatsapp.net';
const receipt = (attrs, content) => ({ tag: 'receipt', attrs: { id: 'M1', recipient: DRIVER, type: 'sender', from: '972500000001@s.whatsapp.net', ...attrs }, content });

test('a private chat is someone else\'s: not a group, a broadcast, a channel or ourselves', () => {
  assert.equal(isOthersPrivateChat(DRIVER, me), true);
  assert.equal(isOthersPrivateChat('10000000000001@lid', me), true);
  assert.equal(isOthersPrivateChat('120363000000000001@g.us', me), false);
  assert.equal(isOthersPrivateChat('status@broadcast', me), false);
  assert.equal(isOthersPrivateChat('120363000000000002@newsletter', me), false);
  assert.equal(isOthersPrivateChat('972500000001@s.whatsapp.net', me), false, 'our own chat');
  assert.equal(isOthersPrivateChat('10000000000009@lid', me), false, 'our own chat by LID');
  assert.equal(isOthersPrivateChat(undefined, me), false);
});

test('his phone\'s receipt for a private answer names its ids; his other devices, a retry and the driver\'s do not', () => {
  assert.deepEqual(ownPhonePrivateReceipt(receipt({}), me), ['M1']);
  assert.deepEqual(ownPhonePrivateReceipt(receipt({ from: '972500000001:0@s.whatsapp.net' }), me), ['M1'], 'device 0 written out');
  assert.deepEqual(ownPhonePrivateReceipt(receipt({ from: '10000000000009@lid', recipient: '10000000000001@lid' }), me), ['M1'], 'by LID');
  assert.deepEqual(ownPhonePrivateReceipt(receipt({ type: undefined }), me), ['M1'], 'a plain delivery');
  const listed = receipt({}, [{ tag: 'list', attrs: {}, content: [{ tag: 'item', attrs: { id: 'M2' } }, { tag: 'item', attrs: { id: 'M3' } }] }]);
  assert.deepEqual(ownPhonePrivateReceipt(listed, me), ['M1', 'M2', 'M3'], 'several at once');
  assert.deepEqual(ownPhonePrivateReceipt(receipt({ from: '972500000001:12@s.whatsapp.net' }), me), [], 'his computer');
  assert.deepEqual(ownPhonePrivateReceipt(receipt({ type: 'retry' }), me), [], 'could not read it');
  assert.deepEqual(ownPhonePrivateReceipt(receipt({ from: DRIVER, recipient: undefined }), me), [], 'the driver\'s own receipt');
  assert.deepEqual(ownPhonePrivateReceipt(receipt({ recipient: '120363000000000001@g.us' }), me), [], 'a group');
  assert.deepEqual(ownPhonePrivateReceipt({ tag: 'message', attrs: {} }, me), []);
  assert.deepEqual(ownPhonePrivateReceipt(null, me), []);
});

test('a private answer is watched like a post: once, copied after 20 s, and three misses ask for a fresh session', () => {
  let t = 0;
  const w = makeOwnWatch({ now: () => t });
  w.expect('P1', DRIVER);
  w.expect('P1', DRIVER); // remembered before and after the send
  w.expect('P2', DRIVER);
  w.expect('P3', DRIVER);
  assert.equal(w.stats().posts, 3);
  assert.equal(w.stats().private, 3);
  t = 21_000;
  assert.deepEqual(w.due(), [{ id: 'P1', group: DRIVER }, { id: 'P2', group: DRIVER }, { id: 'P3', group: DRIVER }]);
  t = 82_000;
  assert.equal(w.needsReset(), true, 'his phone took none of the copies');
  w.expect('P4', DRIVER);
  w.delivered('P4');
  assert.equal(w.stats().delivered, 1);
});

test('the bridge watches its private answers and hears his phone\'s raw receipts', () => {
  const src = readFileSync(new URL('../session.js', import.meta.url), 'utf8');
  assert.ok(src.includes("process.env.OWN_PRIVATE_WATCH"));
  assert.ok(/isOthersPrivateChat\(jid, s\.sock\?\.authState\?\.creds\?\.me\)\) \(s\.ownWatch = s\.ownWatch \|\| makeOwnWatch\(\)\)\.expect\(id, String\(jid\)\)/.test(src));
  assert.ok(src.includes('ownPhonePrivateReceipt(node, sock.authState?.creds?.me)'));
});
