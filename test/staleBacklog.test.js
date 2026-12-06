import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STALE_DEFAULT_MIN, makeBacklogTally, staleGroupMessage, staleSkipMs } from '../staleBacklog.js';
import { BACKLOG_EDITS, BACKLOG_MARK, EDITS, PATCH_MARK, STATUS_EDITS, STATUS_MARK, patchAll, patchSource } from '../baileysPatch.js';

const NOW = 1_796_550_000_000;
const sec = (agoMin) => String(Math.round(NOW / 1000 - agoMin * 60));
const GROUP = '120363000000000001@g.us';
const post = (over = {}, content = [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array(4) }]) => ({
  tag: 'message',
  attrs: { from: GROUP, participant: '10000000000001:3@lid', id: '3EB0AAAAAAAAAAAAAAAAAA', t: sec(120), offline: '1', type: 'text', ...over },
  content,
});
const opts = { now: NOW, maxAgeMs: 3 * 60_000 };

test('stale backlog: a held group post two hours old, with the post alone in it, is skipped', () => {
  assert.equal(staleGroupMessage(post(), opts), true);
  // a stanza may carry more than the post: <reporting>, <meta>
  assert.equal(staleGroupMessage(post({}, [{ tag: 'reporting', attrs: {} }, { tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array(1) }]), opts), true);
  // WhatsApp writes offline="0" too
  assert.equal(staleGroupMessage(post({ offline: '0' }), opts), true);
});

test('stale backlog: a live post, a fresh one, a private one and the number\'s own are read as always', () => {
  const live = post();
  delete live.attrs.offline;
  assert.equal(staleGroupMessage(live, opts), false, 'not held');
  assert.equal(staleGroupMessage(post({ t: sec(2) }), opts), false, 'two minutes old: a deploy restart');
  assert.equal(staleGroupMessage(post({ t: sec(3) }), opts), false, 'exactly at the line');
  assert.equal(staleGroupMessage(post({ t: sec(4) }), opts), true);
  assert.equal(staleGroupMessage(post({ from: '972500000011@s.whatsapp.net' }), opts), false, 'a private message');
  assert.equal(staleGroupMessage(post({ from: '10000000000001@lid' }), opts), false, 'a private message by LID');
  assert.equal(staleGroupMessage(post({ from: 'status@broadcast' }), opts), false);
  assert.equal(staleGroupMessage(post({ from: '120363000000000002@newsletter' }), opts), false);
  const isOwn = (p) => p === '10000000000001:3@lid';
  assert.equal(staleGroupMessage(post(), { ...opts, isOwn }), false, 'sent from another device of the number');
  assert.equal(staleGroupMessage(post({ participant: undefined }), opts), false, 'no author: left to Baileys');
});

test('stale backlog: a stanza that carries a key, or nothing to decrypt, is never skipped', () => {
  const key = { tag: 'enc', attrs: { type: 'pkmsg' }, content: new Uint8Array(4) };
  const sk = { tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array(4) };
  assert.equal(staleGroupMessage(post({}, [key, sk]), opts), false, 'the sender\'s key comes beside the post');
  assert.equal(staleGroupMessage(post({}, [sk, { tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array(4) }]), opts), false);
  assert.equal(staleGroupMessage(post({}, [{ tag: 'enc', attrs: { type: 'msmsg' }, content: new Uint8Array(4) }]), opts), false);
  assert.equal(staleGroupMessage(post({}, [{ tag: 'unavailable', attrs: { type: 'sender_drop' } }]), opts), false, 'restricted.js reads these');
  assert.equal(staleGroupMessage(post({}, [sk, { tag: 'unavailable', attrs: {} }]), opts), false);
  assert.equal(staleGroupMessage(post({}, []), opts), false, 'nothing in it');
  assert.equal(staleGroupMessage(post({}, null), opts), false);
});

test('stale backlog: switched off, a bad time or a wrong stanza - the stock way', () => {
  assert.equal(staleGroupMessage(post(), { now: NOW, maxAgeMs: 0 }), false, 'off');
  assert.equal(staleGroupMessage(post(), { now: NOW }), false, 'no limit given');
  assert.equal(staleGroupMessage(post({ t: undefined }), opts), false);
  assert.equal(staleGroupMessage(post({ t: 'x' }), opts), false);
  assert.equal(staleGroupMessage(post({ t: '0' }), opts), false);
  assert.equal(staleGroupMessage({ ...post(), tag: 'receipt' }, opts), false);
  assert.equal(staleGroupMessage(null, opts), false);
  assert.equal(staleGroupMessage({ tag: 'message' }, opts), false);
});

test('stale backlog: the limit is minutes from the environment, off by word or by zero', () => {
  assert.equal(staleSkipMs(undefined), STALE_DEFAULT_MIN * 60_000);
  assert.equal(staleSkipMs(''), STALE_DEFAULT_MIN * 60_000);
  assert.equal(staleSkipMs('10'), 10 * 60_000);
  assert.equal(staleSkipMs('0.5'), 30_000);
  assert.equal(staleSkipMs('off'), 0);
  assert.equal(staleSkipMs('OFF'), 0);
  assert.equal(staleSkipMs('0'), 0);
  assert.equal(staleSkipMs('-4'), STALE_DEFAULT_MIN * 60_000);
  assert.equal(staleSkipMs('soon'), STALE_DEFAULT_MIN * 60_000);
});

test('stale backlog: the tally says how many since its last line, how old and how fast', () => {
  let clock = 1000;
  const tally = makeBacklogTally({ now: () => clock });
  assert.equal(tally.take(), null);
  tally.note(14_000);
  clock += 400;
  tally.note(13_990);
  clock += 600;
  tally.note(200);
  assert.deepEqual(tally.take(), { skipped: 3, oldestAgeSec: 14_000, newestAgeSec: 200, tookMs: 1000, total: 3 });
  assert.equal(tally.take(), null, 'nothing new: no line');
  clock += 5000;
  tally.note(190);
  assert.deepEqual(tally.take(), { skipped: 1, oldestAgeSec: 190, newestAgeSec: 190, tookMs: 0, total: 4 });
  assert.equal(tally.total(), 4);
});

// ---- Baileys' door -------------------------------------------------------------------

const RECV = 'lib/Socket/messages-recv.js';
const installed = (file) => readFileSync(new URL(`../node_modules/baileys/${file}`, import.meta.url), 'utf8');
const stock = (file) => {
  const src = installed(file);
  assert.ok(!src.includes(PATCH_MARK) && !src.includes(BACKLOG_MARK), `${file} is already patched in node_modules — reinstall before testing`);
  return src;
};

test('stale backlog patch: finds its place once - in stock Baileys and after the other patches, in any order', () => {
  const plain = patchSource(stock(RECV), BACKLOG_EDITS[RECV], BACKLOG_MARK);
  assert.equal(plain.state, 'applied', JSON.stringify({ edit: plain.edit, hits: plain.hits }));
  assert.equal(patchSource(plain.out, BACKLOG_EDITS[RECV], BACKLOG_MARK).state, 'already');
  // after the retry patch and the statuses' (the order server.js applies them in)
  const retried = patchAll(stock).files[RECV];
  const withStatus = patchSource(retried, STATUS_EDITS[RECV], STATUS_MARK).out;
  assert.equal(patchSource(withStatus, BACKLOG_EDITS[RECV], BACKLOG_MARK).state, 'applied');
  // and the others still find their own places after it
  assert.equal(patchSource(plain.out, EDITS[RECV]).state, 'applied');
  assert.equal(patchSource(plain.out, STATUS_EDITS[RECV], STATUS_MARK).state, 'applied');
  // the door stands before anything is read from the stanza
  const at = plain.out.indexOf(BACKLOG_MARK);
  const head = plain.out.lastIndexOf('const handleMessage = async (node) => {', at);
  assert.ok(head > 0 && at - head < 120, 'right at the top of handleMessage');
  assert.ok(plain.out.indexOf("if (encNode?.attrs.type === 'msmsg')", at) > at);
});

test('stale backlog patch: a stanza the bridge calls stale gets a plain ack and nothing else', async () => {
  const put = BACKLOG_EDITS[RECV][0].put;
  const first = 'const handleMessage = async (node) => {';
  assert.ok(put.startsWith(first));
  // the door, and a mark where Baileys' own handling would begin
  const body = `${put.slice(first.length)}\n        handled.push(encNode ?? null);`;
  const door = new Function('node', 'authState', 'sendMessageAck', 'getBinaryNodeChild', 'handled', `return (async () => { ${body} })();`);
  const me = { id: '972500000001:7@s.whatsapp.net', lid: '10000000000009:7@lid' };
  const run = async (node) => {
    const acks = [];
    const handled = [];
    await door(node, { creds: { me } }, async (n, code) => { acks.push([n.attrs.id, code]); }, () => 'ENC', handled);
    return { acks, handled };
  };
  const prev = globalThis.__bridgeBacklog;
  try {
    const asked = [];
    globalThis.__bridgeBacklog = { skip: (node, who) => { asked.push([node.attrs.id, who]); return node.attrs.id === 'OLD'; } };
    assert.deepEqual(await run({ tag: 'message', attrs: { id: 'OLD' } }), { acks: [['OLD', undefined]], handled: [] });
    assert.deepEqual(await run({ tag: 'message', attrs: { id: 'NEW' } }), { acks: [], handled: ['ENC'] });
    assert.deepEqual(asked, [['OLD', me], ['NEW', me]]);
    // the bridge says nothing, or throws: Baileys' own way
    globalThis.__bridgeBacklog = undefined;
    assert.deepEqual(await run({ tag: 'message', attrs: { id: 'OLD' } }), { acks: [], handled: ['ENC'] });
    globalThis.__bridgeBacklog = { skip: () => { throw new Error('x'); } };
    assert.deepEqual(await run({ tag: 'message', attrs: { id: 'OLD' } }), { acks: [], handled: ['ENC'] });
  } finally {
    globalThis.__bridgeBacklog = prev;
  }
});

test('stale backlog: the bridge puts its door up, counts on the number it came to, and applies the patch at boot', () => {
  const session = readFileSync(new URL('../session.js', import.meta.url), 'utf8');
  assert.ok(session.includes('globalThis.__bridgeBacklog = {'));
  assert.ok(session.includes("staleSkipMs(process.env.STALE_GROUP_SKIP_MIN)"));
  assert.ok(session.includes("'stale_backlog_skipped'"));
  const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.ok(server.includes('BACKLOG_PATCH = applyBacklogPatch(__dirname);'));
  assert.ok(server.includes('baileys_stale_backlog: BACKLOG_PATCH.state'));
});
